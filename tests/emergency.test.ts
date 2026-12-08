import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { getReweigh, listEvidenceRejections, listReweighs, submitReweigh } from '../src/warehouse/reweigh.js';
import { cartonDetail, listShipment, shipmentSummary } from '../src/warehouse/query.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import { createQuayServer } from '../src/service/http.js';
import {
  SHIPMENT, WINDOW_START, registration,
  emergencyReweigh, emergencySorting, emergencyPacking, emergencyLoading,
  mismatchedReweigh, mismatchedSorting,
} from '../src/scenario/orchard.js';
import type { PackPacket } from '../src/wire/packets.js';

function checkCode(code: string) {
  return (error: unknown) => error instanceof WarehouseError && error.code === code;
}

function fresh<T>(work: (db: WarehouseDatabase) => T): T {
  const db = new WarehouseDatabase(':memory:');
  try {
    registerShipment(db, registration());
    return work(db);
  } finally {
    db.close();
  }
}

function balances(db: WarehouseDatabase) {
  return db.all<{ id: string; count: number; grams: number; provenance: string; packet: string | null }>(
    `SELECT id, remaining_count AS count, remaining_grams AS grams, provenance, packet
     FROM bins WHERE shipment=? ORDER BY id`, SHIPMENT,
  ).map((row) => ({ ...row }));
}

function probePack(binId: string): PackPacket {
  return {
    kind: 'pack', shipmentId: SHIPMENT, packetId: 'PP-PROBE', deviceId: 'PACK-1',
    issuedAt: WINDOW_START + 260,
    cartons: [{
      id: 'BOX-PROBE', grade: 'B', grams: 1800,
      portions: [{ binId, count: 10, grams: 1800 }],
    }],
  };
}

test('复称证明先行支撑紧急装箱；重开台账后未证明份额仍不可查询或扣减；整包归并不补回已用果数', () => {
  const directory = mkdtempSync(join(tmpdir(), 'citrus-emergency-'));
  const file = join(directory, 'warehouse.sqlite3');
  let sortDigestAfterReconcile = '';
  try {
    const db = new WarehouseDatabase(file);
    try {
      registerShipment(db, registration());

      // 损坏的分选整包尾部：运输层即失败，台账不留任何收件或筐。
      const damaged = encodePacket(emergencySorting());
      assert.throws(() => ingest(db, damaged.subarray(0, -37)), /字节不足|摘要|校验/);
      assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM packets')?.n, 0);
      assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM bins')?.n, 0);

      // 复称岗独立记录确认开头两筐。
      const proof = submitReweigh(db, SHIPMENT, emergencyReweigh());
      assert.equal(proof.outcome, 'accepted');
      assert.deepEqual(proof.bins, ['BIN-A', 'BIN-B']);
      assert.equal(submitReweigh(db, SHIPMENT, emergencyReweigh()).outcome, 'duplicate');

      const summary = shipmentSummary(db, SHIPMENT);
      assert.equal(summary.bins?.recorded, 2);
      assert.equal(summary.bins?.available_fruit, 200);
      assert.equal(summary.bins?.evidence_bins, 2);
      assert.equal(summary.bins?.evidence_available_fruit, 200);
      const binList = listShipment(db, SHIPMENT, 'bins', new URLSearchParams()).items as Array<Record<string, unknown>>;
      assert.deepEqual(binList.map((row) => [row.id, row.provenance, row.grade, row.remaining_count]), [
        ['BIN-A', 'reweigh', 'A', 100],
        ['BIN-B', 'reweigh', 'B', 100],
      ]);

      // 紧急装箱先占用已证明的 BIN-A（两箱共扣 40 果 / 7200 克）。
      const pack = ingest(db, encodePacket(emergencyPacking()));
      assert.equal(pack.outcome, 'accepted');
      assert.deepEqual(balances(db).map((row) => [row.id, row.count, row.grams]), [
        ['BIN-A', 60, 10800],
        ['BIN-B', 100, 18000],
      ]);
      const detail = cartonDetail(db, SHIPMENT, 'BOX-EM-1');
      assert.equal(detail.portions.length, 1);
      assert.equal(detail.portions[0]?.bin, 'BIN-A');
      assert.equal(detail.portions[0]?.digest, proof.digest);

      // 紧急装柜并签放，回执可离线核验。
      const load = ingest(db, encodePacket(emergencyLoading()));
      assert.equal(load.records, 2);
      const released = confirmRelease(db, SHIPMENT, 'LP-EM', {
        digest: load.digest, seal: 'SEAL-EM', operator: 'GUARD-1', at: WINDOW_START + 600,
      });
      assert.equal(released.outcome, 'released');
      const receipt = decodeReceipt(issuedReceipt(db, SHIPMENT, 'LP-EM'));
      assert.deepEqual(receipt.receipt.cartons.map((carton) => carton.cartonId), ['BOX-EM-1', 'BOX-EM-2']);
      assert.equal(receipt.receipt.grams, 7200);

      // 整包尾部的 BIN-C 未经独立证明：此时查询不到，扣减报 BIN_PENDING。
      assert.throws(() => ingest(db, encodePacket(probePack('BIN-C'))), checkCode('BIN_PENDING'));
      assert.equal(db.one<{ n: number }>("SELECT count(*) AS n FROM cartons WHERE id='BOX-PROBE'")?.n, 0);
    } finally {
      db.close();
    }

    // 重新打开台账：证明份额与紧急扣减持久存在，未证明份额依然不可用。
    const reopened = new WarehouseDatabase(file);
    try {
      assert.deepEqual(balances(reopened).map((row) => [row.id, row.count, row.grams, row.provenance, row.packet]), [
        ['BIN-A', 60, 10800, 'reweigh', null],
        ['BIN-B', 100, 18000, 'reweigh', null],
      ]);
      assert.equal(shipmentSummary(reopened, SHIPMENT).bins?.available_fruit, 160);
      assert.throws(() => ingest(reopened, encodePacket(probePack('BIN-C'))), checkCode('BIN_PENDING'));
      const receiptBytes = issuedReceipt(reopened, SHIPMENT, 'LP-EM');
      assert.equal(decodeReceipt(receiptBytes).receipt.operator, 'GUARD-1');

      // 原机补交完整整包：归并前两筐、补入尾部 BIN-C；已用果数不得补回。
      const complete = ingest(reopened, encodePacket(emergencySorting()));
      assert.equal(complete.outcome, 'accepted');
      sortDigestAfterReconcile = complete.digest;
      const reconciledRows = reopened.all<{
        id: string; count: number; grams: number; remaining_count: number; remaining_grams: number;
        packet: string | null; provenance: string;
      }>(
        `SELECT id, count, grams, remaining_count, remaining_grams, packet, provenance
         FROM bins WHERE shipment=? ORDER BY id`, SHIPMENT,
      );
      assert.deepEqual(reconciledRows.map((row) => [
        row.id, row.count, row.grams, row.remaining_count, row.remaining_grams, row.packet, row.provenance,
      ]), [
        // 申报总数以整包为准；remaining 必须保留紧急扣减后的余额（BIN-A 已用 40 果 / 7200 克）。
        ['BIN-A', 100, 18000, 60, 10800, 'SP-EM', 'reweigh'],
        ['BIN-B', 100, 18000, 100, 18000, 'SP-EM', 'reweigh'],
        ['BIN-C', 80, 14400, 80, 14400, 'SP-EM', 'machine'],
      ]);
      const binARow = reconciledRows.find((row) => row.id === 'BIN-A');
      assert.equal(binARow?.remaining_count, 60);
      assert.equal(binARow?.remaining_grams, 10800);

      const proofAfter = getReweigh(reopened, SHIPMENT, 'RW-EM-01');
      assert.equal(proofAfter.record.status, 'reconciled');
      assert.equal(proofAfter.items.length, 2);
      assert.deepEqual(proofAfter.rejections, []);
      assert.equal(cartonDetail(reopened, SHIPMENT, 'BOX-EM-1').portions[0]?.digest, sortDigestAfterReconcile);

      // 整包同字节重投仍是原接收；外键完整。
      assert.equal(ingest(reopened, encodePacket(emergencySorting())).outcome, 'duplicate');
      assert.equal(reopened.all('PRAGMA foreign_key_check').length, 0);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('证明与整包检查范围不吻合：整包回滚不入账，可见拒绝原因独立留存且可查询', () => fresh(db => {
  const proof = submitReweigh(db, SHIPMENT, mismatchedReweigh('SP-BAD'));
  assert.equal(proof.outcome, 'accepted');
  assert.throws(
    () => ingest(db, encodePacket(mismatchedSorting('SP-BAD'))),
    (error: unknown) => error instanceof WarehouseError
      && error.code === 'EVIDENCE_SCOPE_MISMATCH'
      && error.context.position === 1
      && error.context.proofBin === 'BIN-C'
      && error.context.expectedBin === 'BIN-A',
  );

  const rejections = listEvidenceRejections(db, SHIPMENT, new URLSearchParams());
  assert.equal(rejections.items.length, 1);
  const rejection = rejections.items[0] as { code: string; reason: string; stage: string; record: string; packet: string };
  assert.equal(rejection.code, 'EVIDENCE_SCOPE_MISMATCH');
  assert.equal(rejection.stage, 'sort_reconcile');
  assert.equal(rejection.record, 'RW-BAD-01');
  assert.equal(rejection.packet, 'SP-BAD');
  assert.ok(rejection.reason.length > 0);

  const detail = getReweigh(db, SHIPMENT, 'RW-BAD-01');
  assert.equal(detail.rejections.length, 1);
  assert.equal(detail.rejections[0]?.code, 'EVIDENCE_SCOPE_MISMATCH');

  // 失败整包与它的 packets 行随事务回滚；证明临时筐仍停留在未归并状态。
  assert.equal(db.one<{ n: number }>("SELECT count(*) AS n FROM packets WHERE id='SP-BAD'")?.n, 0);
  const rows = balances(db);
  assert.deepEqual(rows.map((row) => [row.id, row.packet, row.count]), [
    ['BIN-A', null, 100],
    ['BIN-C', null, 80],
  ]);
  assert.equal(listReweighs(db, SHIPMENT, new URLSearchParams()).items.length, 1);
}));

test('编号缺失与批次不符分别给出可留存的拒绝代码', () => fresh(db => {
  const idProof = {
    id: 'RW-ID-1', station: 'REWEIGH-1', at: WINDOW_START + 150, packetId: 'SP-ID',
    scope: { type: 'list' },
    items: [{ ordinal: 1, binId: 'BIN-NOPE', count: 10, grams: 1800 }],
  };
  submitReweigh(db, SHIPMENT, idProof);
  const idPacket = { ...emergencySorting(), packetId: 'SP-ID' };
  assert.throws(() => ingest(db, encodePacket(idPacket)), checkCode('EVIDENCE_ID_MISMATCH'));
  assert.equal(listEvidenceRejections(db, SHIPMENT, new URLSearchParams()).items[0]?.code, 'EVIDENCE_ID_MISMATCH');

  const batchProof = {
    id: 'RW-BATCH-1', station: 'REWEIGH-1', at: WINDOW_START + 150, packetId: 'SP-BATCH',
    batch: 'YD-OTHER', scope: { type: 'list' },
    items: [{ ordinal: 1, binId: 'BIN-A', count: 100, grams: 18000 }],
  };
  submitReweigh(db, SHIPMENT, batchProof);
  assert.throws(
    () => ingest(db, encodePacket({ ...emergencySorting(), packetId: 'SP-BATCH' })),
    checkCode('EVIDENCE_BATCH_MISMATCH'),
  );
  const codes = listEvidenceRejections(db, SHIPMENT, new URLSearchParams()).items.map((row) => (row as { code: string }).code);
  assert.deepEqual(codes, ['EVIDENCE_ID_MISMATCH', 'EVIDENCE_BATCH_MISMATCH']);
}));

test('复称提交时发现整包已在库且不吻合：记录标记 rejected，拒绝原因同样可见', () => fresh(db => {
  // 旧设备完整包仍按原流程直接办理。
  const legacy = ingest(db, encodePacket(emergencySorting()));
  assert.equal(legacy.outcome, 'accepted');
  assert.equal(db.one<{ provenance: string }>('SELECT provenance FROM bins WHERE id=?', 'BIN-A')?.provenance, 'machine');

  assert.throws(() => submitReweigh(db, SHIPMENT, mismatchedReweigh('SP-EM')), checkCode('EVIDENCE_SCOPE_MISMATCH'));
  const detail = getReweigh(db, SHIPMENT, 'RW-BAD-01');
  assert.equal(detail.record.status, 'rejected');
  assert.equal(detail.record.reject_code, 'EVIDENCE_SCOPE_MISMATCH');
  assert.ok(String(detail.record.reject_reason).includes('范围'));
  assert.equal(detail.rejections[0]?.stage, 'reweigh');
  const rejections = listEvidenceRejections(db, SHIPMENT, new URLSearchParams());
  assert.equal(rejections.items.length, 1);
  // 被拒证明没有建立任何临时筐。
  assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM bins WHERE evidence_record=?', 'RW-BAD-01')?.n, 0);
}));

test('复称记录同号异内容冲突，分页按编号稳定返回', () => fresh(db => {
  const proof = emergencyReweigh();
  submitReweigh(db, SHIPMENT, proof);
  const changed = { ...proof, items: proof.items.map((item, index) => index === 0 ? { ...item, count: 99 } : item) };
  assert.throws(() => submitReweigh(db, SHIPMENT, changed), checkCode('REWEIGH_ID_CONFLICT'));
  const page = listReweighs(db, SHIPMENT, new URLSearchParams('limit=1'));
  assert.equal(page.items.length, 1);
  assert.equal(page.next, null);
  assert.throws(() => getReweigh(db, SHIPMENT, 'RW-MISSING'), checkCode('REWEIGH_UNKNOWN'));
}));

test('拒绝原因在台账重开后仍然可见，失败整包始终未入账', () => {
  const directory = mkdtempSync(join(tmpdir(), 'citrus-reject-'));
  const file = join(directory, 'rejections.sqlite3');
  try {
    const db = new WarehouseDatabase(file);
    try {
      registerShipment(db, registration());
      submitReweigh(db, SHIPMENT, mismatchedReweigh('SP-BAD'));
      assert.throws(() => ingest(db, encodePacket(mismatchedSorting('SP-BAD'))), checkCode('EVIDENCE_SCOPE_MISMATCH'));
    } finally {
      db.close();
    }
    const reopened = new WarehouseDatabase(file);
    try {
      const rejections = listEvidenceRejections(reopened, SHIPMENT, new URLSearchParams());
      assert.equal(rejections.items.length, 1);
      assert.equal((rejections.items[0] as { code: string }).code, 'EVIDENCE_SCOPE_MISMATCH');
      assert.equal(getReweigh(reopened, SHIPMENT, 'RW-BAD-01').rejections.length, 1);
      assert.equal(reopened.one<{ n: number }>("SELECT count(*) AS n FROM packets WHERE id='SP-BAD'")?.n, 0);
      assert.equal(reopened.all('PRAGMA foreign_key_check').length, 0);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('新台账版本可从初始快照 v1 迁移，旧筐余额与新证据路径共存', () => {
  const directory = mkdtempSync(join(tmpdir(), 'citrus-migrate-'));
  const file = join(directory, 'legacy.sqlite3');
  try {
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE shipments (id TEXT PRIMARY KEY, destination TEXT NOT NULL, grades TEXT NOT NULL,
        min_cartons INTEGER NOT NULL, max_grams INTEGER NOT NULL, opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL) STRICT;
      CREATE TABLE devices (shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('sort','pack','load')), PRIMARY KEY (shipment, id)) STRICT;
      CREATE TABLE packets (shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL, device TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('sort','pack','load')), digest TEXT NOT NULL, issued_at INTEGER NOT NULL, rows INTEGER NOT NULL,
        PRIMARY KEY (shipment, id), FOREIGN KEY (shipment, device) REFERENCES devices(shipment, id)) STRICT;
      CREATE TABLE bins (shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT NOT NULL,
        orchard TEXT NOT NULL, grade TEXT NOT NULL CHECK (grade IN ('A','B','C')),
        count INTEGER NOT NULL, grams INTEGER NOT NULL, defects INTEGER NOT NULL,
        remaining_count INTEGER NOT NULL CHECK (remaining_count >= 0 AND remaining_count <= count),
        remaining_grams INTEGER NOT NULL CHECK (remaining_grams >= 0 AND remaining_grams <= grams),
        CHECK ((remaining_count = 0) = (remaining_grams = 0)),
        PRIMARY KEY (shipment, id), FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)) STRICT;
      INSERT INTO shipments VALUES ('YD-EXPORT-08','MANILA','AB',2,50000,1796682000000,1796682010000);
      INSERT INTO devices VALUES ('YD-EXPORT-08','SORT-1','sort'),('YD-EXPORT-08','PACK-1','pack'),('YD-EXPORT-08','LOAD-1','load');
      INSERT INTO packets VALUES ('YD-EXPORT-08','SP-OLD','SORT-1','sort','${'a'.repeat(64)}',1796682000100,1);
      INSERT INTO bins VALUES ('YD-EXPORT-08','BIN-OLD','SP-OLD','ORCHARD-1','A',100,18000,1,80,14400);
      PRAGMA user_version = 1;
    `);
    legacy.close();

    const db = new WarehouseDatabase(file);
    try {
      assert.equal(db.one<{ user_version: number }>('PRAGMA user_version')?.user_version, 2);
      const oldBin = db.one<{ remaining_count: number; provenance: string; packet: string }>(
        'SELECT remaining_count, provenance, packet FROM bins WHERE id=?', 'BIN-OLD',
      );
      assert.equal(oldBin?.remaining_count, 80);
      assert.equal(oldBin?.provenance, 'machine');
      assert.equal(oldBin?.packet, 'SP-OLD');
      const result = submitReweigh(db, SHIPMENT, {
        id: 'RW-NEW', station: 'REWEIGH-1', at: WINDOW_START + 150,
        items: [{ ordinal: 1, binId: 'BIN-NEW', count: 50, grams: 9000 }],
      });
      assert.equal(result.outcome, 'accepted');
      assert.equal(db.one<{ grade: string }>('SELECT grade FROM bins WHERE id=?', 'BIN-NEW')?.grade, 'U');
      assert.equal(db.all('PRAGMA foreign_key_check').length, 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function withEmergencyServer(work: (base: string) => Promise<void>): Promise<void> {
  const db = new WarehouseDatabase(':memory:');
  const server = createQuayServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await work('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    db.close();
  }
}

function jsonPost(base: string, path: string, value: unknown): Promise<{ status: number; body: any }> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

function binaryPost(base: string, path: string, bytes: Buffer): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
}

test('HTTP 端到端：复称证据→紧急装箱签放→整包归并→拒绝清单可见', () => withEmergencyServer(async base => {
  assert.equal((await jsonPost(base, '/shipments', registration())).status, 201);

  const damaged = await binaryPost(base, '/packets', encodePacket(emergencySorting()).subarray(0, -37));
  assert.equal(damaged.status, 422);
  assert.equal((await damaged.json()).code, 'TRUNCATED_PACKET');

  const created = await jsonPost(base, `/shipments/${SHIPMENT}/reweighs`, emergencyReweigh());
  assert.equal(created.status, 201);
  assert.equal(created.body.outcome, 'accepted');
  const resent = await jsonPost(base, `/shipments/${SHIPMENT}/reweighs`, emergencyReweigh());
  assert.equal(resent.status, 200);
  assert.equal(resent.body.outcome, 'duplicate');

  const list = await fetch(base + `/shipments/${SHIPMENT}/reweighs`).then((r) => r.json());
  assert.equal(list.items[0].id, 'RW-EM-01');
  assert.equal(list.items[0].status, 'accepted');
  const detail = await fetch(base + `/shipments/${SHIPMENT}/reweighs/RW-EM-01`).then((r) => r.json());
  assert.equal(detail.items.length, 2);

  // 别名入口同样可用。
  const aliasList = await fetch(base + `/shipments/${SHIPMENT}/evidence`).then((r) => r.json());
  assert.equal(aliasList.items.length, 1);
  const aliasRecords = await fetch(base + `/shipments/${SHIPMENT}/reweigh-records`).then((r) => r.json());
  assert.equal(aliasRecords.items[0].id, 'RW-EM-01');
  const aliasDetail = await fetch(base + `/shipments/${SHIPMENT}/reweigh/RW-EM-01`).then((r) => r.json());
  assert.equal(aliasDetail.items.length, 2);

  const packResponse = await binaryPost(base, '/packets', encodePacket(emergencyPacking()));
  assert.equal(packResponse.status, 201);
  const binsAfterPack = await fetch(base + `/shipments/${SHIPMENT}/bins`).then((r) => r.json());
  const binA = binsAfterPack.items.find((row: { id: string }) => row.id === 'BIN-A');
  assert.equal(binA.remaining_count, 60);
  assert.equal(binA.provenance, 'reweigh');

  const loadResponse = await binaryPost(base, '/packets', encodePacket(emergencyLoading()));
  assert.equal(loadResponse.status, 201);
  const loadBody = await loadResponse.json();
  const release = await jsonPost(base, `/shipments/${SHIPMENT}/loads/LP-EM/release`, {
    digest: loadBody.digest, seal: 'SEAL-EM', operator: 'GUARD-1', at: WINDOW_START + 600,
  });
  assert.equal(release.status, 201);
  const receiptResponse = await fetch(base + `/shipments/${SHIPMENT}/loads/LP-EM/receipt`);
  assert.equal(receiptResponse.status, 200);
  const verified = await binaryPost(base, '/receipts/verify', Buffer.from(await receiptResponse.arrayBuffer()));
  assert.equal(verified.status, 200);

  const complete = await binaryPost(base, '/packets', encodePacket(emergencySorting()));
  assert.equal(complete.status, 201);
  const reconciled = await fetch(base + `/shipments/${SHIPMENT}/reweighs/RW-EM-01`).then((r) => r.json());
  assert.equal(reconciled.record.status, 'reconciled');
  const rejections = await fetch(base + `/shipments/${SHIPMENT}/evidence-rejections`).then((r) => r.json());
  assert.equal(rejections.items.length, 0);
  const binsAfterReconcile = await fetch(base + `/shipments/${SHIPMENT}/bins`).then((r) => r.json());
  const reconciledBinA = binsAfterReconcile.items.find((row: { id: string }) => row.id === 'BIN-A');
  assert.equal(reconciledBinA.remaining_count, 60);
  const binC = binsAfterReconcile.items.find((row: { id: string }) => row.id === 'BIN-C');
  assert.equal(binC.remaining_count, 80);
}));

test('HTTP 不吻合序列返回 422 且拒绝原因经拒绝清单与记录详情可见', () => withEmergencyServer(async base => {
  assert.equal((await jsonPost(base, '/shipments', registration())).status, 201);
  const proof = await jsonPost(base, `/shipments/${SHIPMENT}/reweighs`, mismatchedReweigh('SP-BAD'));
  assert.equal(proof.status, 201);

  const rejectedPacket = await binaryPost(base, '/packets', encodePacket(mismatchedSorting('SP-BAD')));
  assert.equal(rejectedPacket.status, 422);
  const errorBody = await rejectedPacket.json();
  assert.equal(errorBody.code, 'EVIDENCE_SCOPE_MISMATCH');
  assert.equal(errorBody.detail.position, 1);

  const rejections = await fetch(base + `/shipments/${SHIPMENT}/rejections`).then((r) => r.json());
  assert.equal(rejections.items.length, 1);
  assert.equal(rejections.items[0].code, 'EVIDENCE_SCOPE_MISMATCH');
  assert.ok(rejections.items[0].reason);
  const aliasRejections = await fetch(base + `/shipments/${SHIPMENT}/reweigh-rejections`).then((r) => r.json());
  assert.equal(aliasRejections.items[0].code, 'EVIDENCE_SCOPE_MISMATCH');

  const detail = await fetch(base + `/shipments/${SHIPMENT}/reweighs/RW-BAD-01`).then((r) => r.json());
  assert.equal(detail.rejections.length, 1);
  assert.equal(detail.rejections[0].stage, 'sort_reconcile');

  // 不支持的方法仍按入口契约返回 405。
  const wrongMethod = await fetch(base + `/shipments/${SHIPMENT}/reweighs/RW-BAD-01`, { method: 'DELETE' });
  assert.equal(wrongMethod.status, 405);
}));
