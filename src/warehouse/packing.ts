import type { Grade, PackPacket, SortPacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { evaluateProofAgainstPacket, loadReweighProof } from './evidence.js';

const SCALE_TOLERANCE_GRAMS = 75;
const MIN_FRUIT_GRAMS = 45;
const MAX_FRUIT_GRAMS = 550;

type BinBalance = {
  grade: Grade | 'U';
  provenance: 'machine' | 'reweigh';
  remaining_count: number;
  remaining_grams: number;
  issued_at: number;
};

function gradeFor(defects: number, count: number): Grade {
  if (defects * 100 <= count * 2) {
    return 'A';
  }
  return defects * 100 <= count * 8 ? 'B' : 'C';
}

function fruitMass(count: number, grams: number, context: Record<string, string | number>): void {
  if (grams < count * MIN_FRUIT_GRAMS || grams > count * MAX_FRUIT_GRAMS) {
    throw new WarehouseError('FRUIT_MASS', '果重和果数的组合超出分选或分装范围', context, 422);
  }
}

export function recordSort(db: WarehouseDatabase, packet: SortPacket): void {
  const { shipmentId, packetId } = packet;
  const existing = db.sql.prepare('SELECT provenance, evidence_record FROM bins WHERE shipment = ? AND id = ?');
  const insert = db.sql.prepare(`
    INSERT INTO bins (
      shipment, id, packet, orchard, grade, count, grams, defects,
      remaining_count, remaining_grams, seq, provenance
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'machine')
  `);
  const reconcileBin = db.sql.prepare(`
    UPDATE bins
    SET packet = ?, orchard = ?, grade = ?, defects = ?, count = ?, grams = ?,
        remaining_count = ?, remaining_grams = ?, seq = ?
    WHERE shipment = ? AND id = ?
  `);
  const usedSum = db.sql.prepare(`
    SELECT COALESCE(SUM(count), 0) AS used_count, COALESCE(SUM(grams), 0) AS used_grams
    FROM portions WHERE shipment = ? AND bin = ?
  `);
  const reconciledRecords = new Set<string>();

  for (const [index, bin] of packet.bins.entries()) {
    const context = { binId: bin.id };
    const occupant = existing.get(shipmentId, bin.id) as
      | { provenance: 'machine' | 'reweigh'; evidence_record: string | null }
      | undefined;
    if (occupant && occupant.provenance === 'machine') {
      throw new WarehouseError('BIN_EXISTS', '同批次的分选筐编号已存在', context);
    }
    if (bin.defects > bin.count) {
      throw new WarehouseError('DEFECT_COUNT', '瑕疵果数超出筐内总果数', context, 422);
    }
    const expected = gradeFor(bin.defects, bin.count);
    if (bin.grade !== expected) {
      throw new WarehouseError('BIN_GRADE', '分选等级与瑕疵比例不符', { ...context, expected }, 422);
    }
    fruitMass(bin.count, bin.grams, context);

    if (occupant && occupant.provenance === 'reweigh' && occupant.evidence_record) {
      // 复称证明先行入账的临时筐：整包到达后以整机申报为权威属性归并，
      // 但已被紧急装箱扣减的果数必须保留，绝不能按整包总数补回。
      const used = usedSum.get(shipmentId, bin.id) as { used_count: number; used_grams: number };
      const remainingCount = bin.count - used.used_count;
      const remainingGrams = bin.grams - used.used_grams;
      if (remainingCount < 0 || remainingGrams < 0 || (remainingCount === 0) !== (remainingGrams === 0)) {
        throw new WarehouseError('EVIDENCE_BALANCE',
          '整包申报数量与复称份额已扣减数量冲突，已使用的果数不能被补回', {
            ...context,
            declaredCount: bin.count,
            declaredGrams: bin.grams,
            usedCount: used.used_count,
            usedGrams: used.used_grams,
          }, 422);
      }
      reconcileBin.run(
        packetId, bin.orchard, bin.grade, bin.defects, bin.count, bin.grams,
        remainingCount, remainingGrams, index + 1, shipmentId, bin.id,
      );
      reconciledRecords.add(occupant.evidence_record);
    } else {
      insert.run(shipmentId, bin.id, packetId, bin.orchard, bin.grade, bin.count,
        bin.grams, bin.defects, bin.count, bin.grams, index + 1);
    }
  }

  // 找出与本整包关联的全部复称证明（按包号登记或按归并到的临时筐关联），
  // 逐一核对编号、批次与检查范围；不吻合时抛出 EvidenceMismatch，
  // 由 ingest 在事务回滚后独立留存可见拒绝原因。
  const recordIds = new Set<string>(reconciledRecords);
  for (const row of db.all<{ id: string }>(
    `SELECT id FROM reweigh_records WHERE shipment = ? AND packet = ? AND status = 'accepted'`,
    shipmentId, packetId,
  )) {
    recordIds.add(row.id);
  }
  for (const recordId of recordIds) {
    const proof = loadReweighProof(db, shipmentId, recordId);
    if (proof) {
      evaluateProofAgainstPacket(proof, packet);
    }
  }
  for (const recordId of recordIds) {
    db.sql.prepare(`
      UPDATE reweigh_records SET status = 'reconciled', reconciled_at = ?
      WHERE shipment = ? AND id = ? AND status = 'accepted'
    `).run(packet.issuedAt, shipmentId, recordId);
  }
}

export function recordCartons(db: WarehouseDatabase, packet: PackPacket): void {
  const { shipmentId, packetId } = packet;
  const existing = db.sql.prepare('SELECT 1 FROM cartons WHERE shipment = ? AND id = ?');
  const selectBin = db.sql.prepare(`
    SELECT b.grade, b.provenance, b.remaining_count, b.remaining_grams,
           COALESCE(p.issued_at, r.at) AS issued_at
    FROM bins b
    LEFT JOIN packets p ON p.shipment = b.shipment AND p.id = b.packet
    LEFT JOIN reweigh_records r ON r.shipment = b.shipment AND r.id = b.evidence_record
    WHERE b.shipment = ? AND b.id = ?
  `);
  const insertCarton = db.sql.prepare(
    'INSERT INTO cartons (shipment, id, packet, grade, grams) VALUES (?, ?, ?, ?, ?)',
  );
  const debit = db.sql.prepare(
    'UPDATE bins SET remaining_count = ?, remaining_grams = ? WHERE shipment = ? AND id = ?',
  );
  const insertPortion = db.sql.prepare(
    'INSERT INTO portions (shipment, carton, bin, count, grams) VALUES (?, ?, ?, ?, ?)',
  );
  for (const carton of packet.cartons) {
    if (existing.get(shipmentId, carton.id)) {
      throw new WarehouseError('CARTON_EXISTS', '同批次的装箱编号已存在', { cartonId: carton.id });
    }
    const suppliedGrams = carton.portions.reduce((sum, item) => sum + item.grams, 0);
    if (Math.abs(suppliedGrams - carton.grams) > SCALE_TOLERANCE_GRAMS) {
      throw new WarehouseError('CARTON_SCALE', '装箱净重与来源份额的重量差超过秤差允许值', {
        cartonId: carton.id,
        suppliedGrams,
        measuredGrams: carton.grams,
      }, 422);
    }
    insertCarton.run(shipmentId, carton.id, packetId, carton.grade, carton.grams);
    const seen = new Set<string>();
    for (const portion of carton.portions) {
      const context = { cartonId: carton.id, binId: portion.binId };
      if (seen.has(portion.binId)) {
        throw new WarehouseError('PORTION_DUPLICATE', '同一箱应合并来自同一筐的份额', context, 422);
      }
      seen.add(portion.binId);
      const bin = selectBin.get(shipmentId, portion.binId) as BinBalance | undefined;
      if (!bin) {
        throw new WarehouseError('BIN_PENDING', '装箱所需的分选筐尚未入账，可以补交后重投', context);
      }
      if (bin.issued_at > packet.issuedAt) {
        throw new WarehouseError('SOURCE_TIME', '筐的分选（复称）时间晚于装箱时间', context, 422);
      }
      // 复称证明只确认实物数量时等级可能尚未核定（'U'）；装箱等级由装箱包申报负责，
      // 待整包归并时再与整机等级核对。
      if (bin.grade !== 'U' && bin.grade !== carton.grade) {
        throw new WarehouseError('CARTON_GRADE', '同箱来源筐的等级须与标称等级相同', context, 422);
      }
      const count = bin.remaining_count - portion.count;
      const grams = bin.remaining_grams - portion.grams;
      if (count < 0 || grams < 0 || (count === 0) !== (grams === 0)) {
        throw new WarehouseError('BIN_BALANCE', '装箱扣减将超出可用份额或留下无果数的重量', {
          ...context,
          availableCount: bin.remaining_count,
          availableGrams: bin.remaining_grams,
        });
      }
      fruitMass(portion.count, portion.grams, context);
      fruitMass(count, grams, context);
      debit.run(count, grams, shipmentId, portion.binId);
      insertPortion.run(shipmentId, carton.id, portion.binId, portion.count, portion.grams);
    }
  }
}
