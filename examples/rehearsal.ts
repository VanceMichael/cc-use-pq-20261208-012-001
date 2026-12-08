import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { getReweigh, listEvidenceRejections, submitReweigh } from '../src/warehouse/reweigh.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import {
  SHIPMENT, WINDOW_START, registration, sorting, packing, loading,
  emergencyReweigh, emergencySorting, emergencyPacking, emergencyLoading,
  mismatchedReweigh, mismatchedSorting,
} from '../src/scenario/orchard.js';

function expectCode(code: string, work: () => unknown): void {
  assert.throws(work, (error: unknown) => error instanceof WarehouseError && error.code === code);
}

/** 既有流程：损坏的装箱包隔离，合规重传后扣账、签放、重启核验。 */
function runOriginal(file: string): void {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, registration());
    const sort = encodePacket(sorting());
    assert.equal(ingest(db, sort).outcome, 'accepted');
    const pack = encodePacket(packing());
    assert.throws(() => ingest(db, pack.subarray(0, -3)));
    assert.equal(db.one<{ packed: number }>('SELECT count(*) AS packed FROM cartons WHERE shipment = ?', SHIPMENT)?.packed, 0);
    assert.equal(ingest(db, pack).outcome, 'accepted');
    const load = ingest(db, encodePacket(loading()));
    assert.equal(load.records, 2);
    assert.equal(confirmRelease(db, SHIPMENT, 'LP-1', {
      digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 400,
    }).outcome, 'released');
  } finally {
    db.close();
  }
  const reopened = new WarehouseDatabase(file);
  try {
    const { receipt } = decodeReceipt(issuedReceipt(reopened, SHIPMENT, 'LP-1'));
    assert.deepEqual(receipt.cartons.map(item => item.cartonId), ['BOX-A', 'BOX-B']);
    assert.equal(receipt.grams, 7200);
    console.log('1) 损坏装箱包已隔离，合规重传完成扣账，两箱签放回执可在重启后核验');
  } finally {
    reopened.close();
  }
}

/** 新流程：复称证明先行紧急装箱，重开后未证明份额不可用，整包归并不补回已用果数。 */
function runEmergency(file: string): void {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, registration());

    const damagedSort = encodePacket(emergencySorting());
    assert.throws(() => ingest(db, damagedSort.subarray(0, -37)));
    assert.equal(db.one<{ n: number }>('SELECT count(*) AS n FROM packets')?.n, 0);

    const proof = submitReweigh(db, SHIPMENT, emergencyReweigh());
    assert.equal(proof.outcome, 'accepted');
    assert.equal(submitReweigh(db, SHIPMENT, emergencyReweigh()).outcome, 'duplicate');
    console.log('2) 分选整包尾部损坏未入账；复称岗记录 RW-EM-01 证明前两筐（BIN-A/BIN-B）实物数量');

    const pack = ingest(db, encodePacket(emergencyPacking()));
    assert.equal(pack.outcome, 'accepted');
    const binA = db.one<{ remaining_count: number; remaining_grams: number }>(
      'SELECT remaining_count, remaining_grams FROM bins WHERE shipment=? AND id=?', SHIPMENT, 'BIN-A',
    );
    assert.deepEqual([binA?.remaining_count, binA?.remaining_grams], [60, 10800]);
    console.log('   紧急装箱先占用已证明的 BIN-A：两箱共扣 40 果/7200 克，BIN-A 余 60 果/10800 克');

    const load = ingest(db, encodePacket(emergencyLoading()));
    assert.equal(confirmRelease(db, SHIPMENT, 'LP-EM', {
      digest: load.digest, seal: 'SEAL-EM', operator: 'GUARD-1', at: WINDOW_START + 600,
    }).outcome, 'released');

    // 尾部第三筐 BIN-C 没有独立证明：无论当次还是重开台账后都不能扣减。
    const probe = {
      kind: 'pack' as const, shipmentId: SHIPMENT, packetId: 'PP-PROBE', deviceId: 'PACK-1',
      issuedAt: WINDOW_START + 260,
      cartons: [{ id: 'BOX-PROBE', grade: 'B' as const, grams: 1800,
        portions: [{ binId: 'BIN-C', count: 10, grams: 1800 }] }],
    };
    expectCode('BIN_PENDING', () => ingest(db, encodePacket(probe)));
  } finally {
    db.close();
  }

  const reopened = new WarehouseDatabase(file);
  try {
    assert.equal(reopened.one<{ remaining_count: number }>(
      'SELECT remaining_count AS remaining_count FROM bins WHERE shipment=? AND id=?', SHIPMENT, 'BIN-A',
    )?.remaining_count, 60);
    expectCode('BIN_PENDING', () => ingest(reopened, encodePacket({
      kind: 'pack', shipmentId: SHIPMENT, packetId: 'PP-PROBE', deviceId: 'PACK-1',
      issuedAt: WINDOW_START + 260,
      cartons: [{ id: 'BOX-PROBE', grade: 'B', grams: 1800,
        portions: [{ binId: 'BIN-C', count: 10, grams: 1800 }] }],
    })));
    decodeReceipt(issuedReceipt(reopened, SHIPMENT, 'LP-EM'));
    console.log('3) 台账重开后紧急扣减与签放回执仍在；未被证明的尾部 BIN-C 在查询和扣减中均不可用');

    const complete = ingest(reopened, encodePacket(emergencySorting()));
    assert.equal(complete.outcome, 'accepted');
    const row = reopened.one<{ count: number; remaining_count: number; remaining_grams: number }>(
      'SELECT count, remaining_count, remaining_grams FROM bins WHERE shipment=? AND id=?', SHIPMENT, 'BIN-A',
    );
    assert.deepEqual([row?.count, row?.remaining_count, row?.remaining_grams], [100, 60, 10800]);
    assert.equal(getReweigh(reopened, SHIPMENT, 'RW-EM-01').record.status, 'reconciled');
    assert.equal(reopened.all('PRAGMA foreign_key_check').length, 0);
    console.log('4) 原机补交完整 SP-EM：BIN-C 尾部份额入账；BIN-A 申报 100 果但已用 40 果保留扣减，没有被补回');
  } finally {
    reopened.close();
  }
}

/** 不吻合场景：拒绝原因独立留存、可见，失败整包不记账。 */
function runMismatch(file: string): void {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, registration());
    assert.equal(submitReweigh(db, SHIPMENT, mismatchedReweigh('SP-BAD')).outcome, 'accepted');
    expectCode('EVIDENCE_SCOPE_MISMATCH', () => ingest(db, encodePacket(mismatchedSorting('SP-BAD'))));
    const rejections = listEvidenceRejections(db, SHIPMENT, new URLSearchParams());
    assert.equal(rejections.items.length, 1);
    const reason = (rejections.items[0] as { reason: string }).reason;
    assert.ok(reason.length > 0);
    const detail = getReweigh(db, SHIPMENT, 'RW-BAD-01');
    assert.equal(detail.rejections.length, 1);
    assert.equal(db.one<{ n: number }>("SELECT count(*) AS n FROM packets WHERE id='SP-BAD'")?.n, 0);
    console.log(`5) 复称证明与整包检查范围不吻合（前两筐编号/顺序不一致）：整包回滚，拒绝原因已留存可见——「${reason}」`);
  } finally {
    db.close();
  }
}

const directory = mkdtempSync(join(tmpdir(), 'citrus-quay-rehearsal-'));
try {
  runOriginal(join(directory, 'original.sqlite3'));
  runEmergency(join(directory, 'emergency.sqlite3'));
  runMismatch(join(directory, 'mismatch.sqlite3'));
  console.log('柑橘交接演练完成：原流程不变，复称证据紧急通道、归并不补回与拒绝留痕均按规则办理');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
