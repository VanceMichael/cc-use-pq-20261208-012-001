import { URLSearchParams } from 'node:url';
import { identifier, quantity } from '../wire/fields.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { checkWindow, requireShipment } from './intake.js';
import {
  evaluateProofAgainstStoredPacket,
  parseReweigh,
  retainEvidenceRejection,
  type ParsedReweigh,
} from './evidence.js';

export type ReweighSubmitResult = {
  outcome: 'accepted' | 'duplicate';
  shipmentId: string;
  id: string;
  digest: string;
  records: number;
  status: 'accepted' | 'rejected' | 'reconciled';
  bins: string[];
};

export function pageLimit(query: URLSearchParams): number {
  const limit = query.get('limit');
  if (limit !== null && !/^[1-9][0-9]{0,2}$/.test(limit)) {
    throw new WarehouseError('PAGE_LIMIT', '每页条数须使用 1 至 100 的十进制整数', {}, 422);
  }
  return limit === null ? 25 : quantity(Number(limit), 'limit', 1, 100);
}

function rejectionRows(db: WarehouseDatabase, shipment: string, recordId: string) {
  return db.all<{
    id: number; stage: string; packet: string | null; code: string; reason: string;
    context: string; created_at: number;
  }>(`
    SELECT id, stage, packet, code, reason, context, created_at
    FROM evidence_rejections WHERE shipment = ? AND record = ? ORDER BY id
  `, shipment, recordId).map((row) => ({
    id: row.id,
    stage: row.stage,
    packet: row.packet,
    code: row.code,
    reason: row.reason,
    detail: JSON.parse(row.context) as Record<string, string | number>,
    at: row.created_at,
  }));
}

/**
 * 登记复称岗独立记录，并把被证明的筐以临时份额入账。
 * 同号同内容重投返回原接收结果；同号不同内容明确冲突。
 * 若与已在库的完整整包不吻合，拒绝原因会独立留存后再抛出业务错误。
 */
export function submitReweigh(db: WarehouseDatabase, shipmentId: string, input: unknown): ReweighSubmitResult {
  const proof = parseReweigh(input);

  // 窗口与批次存在性在事务外只读核对，解析阶段的字段错误保持 WireError。
  const shipment = db.transaction(() => requireShipment(db, shipmentId), true);
  checkWindow(shipment, proof.at);

  const known = db.one<{ digest: string; status: ReweighSubmitResult['status'] }>(
    'SELECT digest, status FROM reweigh_records WHERE shipment = ? AND id = ?',
    shipmentId,
    proof.id,
  );
  if (known) {
    if (known.digest !== proof.digest) {
      throw new WarehouseError('REWEIGH_ID_CONFLICT', '复称记录号已绑定不同的记录内容', {
        shipmentId, recordId: proof.id,
      });
    }
    return {
      outcome: 'duplicate', shipmentId, id: proof.id, digest: proof.digest,
      records: proof.items.length, status: known.status, bins: proof.items.map((item) => item.binId),
    };
  }

  // 完整整包若已按原流程在库，提交时即核对编号、批次与检查范围。
  const earlyMismatch = evaluateProofAgainstStoredPacket(db, shipmentId, proof);
  if (earlyMismatch) {
    db.transaction(() => {
      db.sql.prepare(`
        INSERT INTO reweigh_records (
          shipment, id, station, operator, at, packet, batch, scope_kind, scope_size,
          digest, status, reject_code, reject_reason, reject_context, created_at, reconciled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?, NULL)
      `).run(
        shipmentId, proof.id, proof.station, proof.operator, proof.at, proof.packetId, proof.batch,
        proof.scopeKind, proof.scopeSize, proof.digest,
        earlyMismatch.code, earlyMismatch.message, JSON.stringify(earlyMismatch.context), proof.at,
      );
      const insertItem = db.sql.prepare(`
        INSERT INTO reweigh_items (shipment, record, ordinal, bin, orchard, grade, count, grams)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of proof.items) {
        insertItem.run(shipmentId, proof.id, item.ordinal, item.binId, item.orchard, item.grade, item.count, item.grams);
      }
      retainEvidenceRejection(db, {
        shipment: shipmentId, record: proof.id, packet: proof.packetId,
        stage: 'reweigh', code: earlyMismatch.code, reason: earlyMismatch.message,
        context: earlyMismatch.context, createdAt: proof.at,
      });
    });
    throw earlyMismatch;
  }

  return db.transaction(() => {
    // 并发或重复提交下的最终同号检查。
    const raced = db.one<{ digest: string; status: ReweighSubmitResult['status'] }>(
      'SELECT digest, status FROM reweigh_records WHERE shipment = ? AND id = ?',
      shipmentId, proof.id,
    );
    if (raced) {
      if (raced.digest !== proof.digest) {
        throw new WarehouseError('REWEIGH_ID_CONFLICT', '复称记录号已绑定不同的记录内容', {
          shipmentId, recordId: proof.id,
        });
      }
      return {
        outcome: 'duplicate' as const, shipmentId, id: proof.id, digest: proof.digest,
        records: proof.items.length, status: raced.status, bins: proof.items.map((item) => item.binId),
      };
    }
    for (const item of proof.items) {
      const occupant = db.one<{ provenance: string; evidence_record: string | null }>(
        'SELECT provenance, evidence_record FROM bins WHERE shipment = ? AND id = ?',
        shipmentId, item.binId,
      );
      if (occupant) {
        throw new WarehouseError('REWEIGH_BIN_CONFLICT',
          '复称证明引用的筐已登记，不能重复建立份额', {
            recordId: proof.id, binId: item.binId, provenance: occupant.provenance,
          });
      }
    }

    db.sql.prepare(`
      INSERT INTO reweigh_records (
        shipment, id, station, operator, at, packet, batch, scope_kind, scope_size,
        digest, status, reject_code, reject_reason, reject_context, created_at, reconciled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, NULL, NULL, ?, NULL)
    `).run(
      shipmentId, proof.id, proof.station, proof.operator, proof.at, proof.packetId, proof.batch,
      proof.scopeKind, proof.scopeSize, proof.digest, proof.at,
    );
    const insertItem = db.sql.prepare(`
      INSERT INTO reweigh_items (shipment, record, ordinal, bin, orchard, grade, count, grams)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertBin = db.sql.prepare(`
      INSERT INTO bins (
        shipment, id, packet, orchard, grade, count, grams, defects,
        remaining_count, remaining_grams, seq, provenance, evidence_record, evidence_count, evidence_grams
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, 0, ?, ?, ?, 'reweigh', ?, ?, ?)
    `);
    for (const item of proof.items) {
      insertItem.run(shipmentId, proof.id, item.ordinal, item.binId, item.orchard, item.grade, item.count, item.grams);
      insertBin.run(
        shipmentId, item.binId,
        item.orchard ?? 'REWEIGH-UNVERIFIED',
        item.grade ?? 'U',
        item.count, item.grams,
        item.count, item.grams,
        item.ordinal,
        proof.id, item.count, item.grams,
      );
    }
    return {
      outcome: 'accepted' as const, shipmentId, id: proof.id, digest: proof.digest,
      records: proof.items.length, status: 'accepted' as const,
      bins: proof.items.map((item) => item.binId),
    };
  });
}

export function listReweighs(db: WarehouseDatabase, shipmentId: string, query: URLSearchParams) {
  const after = query.has('after') ? identifier(query.get('after'), 'after') : '';
  const pageSize = pageLimit(query);
  return db.transaction(() => {
    requireShipment(db, shipmentId);
    const entries = db.all<Record<string, unknown>>(`
      SELECT r.id, r.station, r.operator, r.at, r.packet AS packet_id, r.batch,
             r.scope_kind, r.scope_size, r.digest, r.status,
             r.reject_code, r.reject_reason, r.created_at, r.reconciled_at,
             (SELECT count(*) FROM reweigh_items i WHERE i.shipment = r.shipment AND i.record = r.id) AS item_count,
             (SELECT e.code FROM evidence_rejections e
                WHERE e.shipment = r.shipment AND e.record = r.id ORDER BY e.id DESC LIMIT 1) AS last_reject_code,
             (SELECT e.reason FROM evidence_rejections e
                WHERE e.shipment = r.shipment AND e.record = r.id ORDER BY e.id DESC LIMIT 1) AS last_reject_reason
      FROM reweigh_records r
      WHERE r.shipment = ? AND r.id > ?
      ORDER BY r.id LIMIT ?
    `, shipmentId, after, pageSize + 1);
    const more = entries.length > pageSize;
    const items = entries.slice(0, pageSize);
    return { items, next: more ? String(items[items.length - 1]?.id ?? '') : null };
  }, true);
}

export function getReweigh(db: WarehouseDatabase, shipmentId: string, recordId: string) {
  return db.transaction(() => {
    requireShipment(db, shipmentId);
    const record = db.one<Record<string, unknown>>(`
      SELECT id, station, operator, at, packet AS packet_id, batch,
             scope_kind, scope_size, digest, status,
             reject_code, reject_reason, reject_context, created_at, reconciled_at
      FROM reweigh_records WHERE shipment = ? AND id = ?
    `, shipmentId, recordId);
    if (!record) {
      throw new WarehouseError('REWEIGH_UNKNOWN', '复称记录尚未登记', { shipmentId, recordId }, 404);
    }
    const items = db.all(`
      SELECT ordinal, bin AS binId, orchard, grade, count, grams
      FROM reweigh_items WHERE shipment = ? AND record = ? ORDER BY ordinal
    `, shipmentId, recordId);
    const rejections = rejectionRows(db, shipmentId, recordId);
    if (record.reject_context && typeof record.reject_context === 'string') {
      try {
        record.reject_detail = JSON.parse(record.reject_context) as Record<string, string | number>;
      } catch {
        record.reject_detail = null;
      }
    }
    delete record.reject_context;
    return { record, items, rejections };
  }, true);
}

export function listEvidenceRejections(db: WarehouseDatabase, shipmentId: string, query: URLSearchParams) {
  const pageSize = pageLimit(query);
  let afterId = 0;
  if (query.has('after')) {
    const raw = query.get('after');
    if (!/^[1-9][0-9]{0,9}$/.test(raw ?? '')) {
      throw new WarehouseError('PAGE_AFTER', '拒绝记录分页游标须为正整数', {}, 422);
    }
    afterId = Number(raw);
  }
  return db.transaction(() => {
    requireShipment(db, shipmentId);
    const entries = db.all<{
      id: number; record: string | null; packet: string | null; stage: string;
      code: string; reason: string; context: string; created_at: number;
    }>(`
      SELECT id, record, packet, stage, code, reason, context, created_at
      FROM evidence_rejections
      WHERE shipment = ? AND id > ?
      ORDER BY id ASC LIMIT ?
    `, shipmentId, afterId, pageSize + 1);
    const more = entries.length > pageSize;
    const items = entries.slice(0, pageSize).map((row) => ({
      id: row.id,
      record: row.record,
      packet: row.packet,
      stage: row.stage,
      code: row.code,
      reason: row.reason,
      detail: JSON.parse(row.context) as Record<string, string | number>,
      at: row.created_at,
    }));
    return { items, next: more ? String(items[items.length - 1]?.id ?? '') : null };
  }, true);
}

// 便于按领域名称直接调用的别名。
export const recordReweigh = submitReweigh;
export const registerReweigh = submitReweigh;
export const ingestReweigh = submitReweigh;
export const createReweigh = submitReweigh;
export const addReweigh = submitReweigh;
export const acceptReweigh = submitReweigh;
export const submitEvidence = submitReweigh;
export const recordEvidence = submitReweigh;
export const listReweighRecords = listReweighs;
export const getReweighRecord = getReweigh;
export const listEvidenceRejectionRows = listEvidenceRejections;
export type { ParsedReweigh };
