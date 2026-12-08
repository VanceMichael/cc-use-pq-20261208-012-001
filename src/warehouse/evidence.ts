import { createHash } from 'node:crypto';
import { array, identifier, object, quantity, WireError } from '../wire/fields.js';
import { MAX_BIN_GRAMS, MAX_BIN_ITEMS, type Grade, type SortPacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';

/**
 * 复称岗独立记录（复称证明）。
 *
 * 分选机整包尾部损坏时，交接台不以损坏字节记账；复称岗提交的独立记录只证明
 * 其实际称量到的筐份额。被证明的筐以 provenance='reweigh' 的临时筐入账，
 * 可先用于紧急装箱；原机完整整包到达后再按编号/批次/检查范围核对并归并，
 * 已发生的扣减不会被整包的申报总数补回。
 */
export const MAX_REWEIGH_ITEMS = 128;
export const MIN_FRUIT_GRAMS = 45;
export const MAX_FRUIT_GRAMS = 550;

export type EvidenceStage = 'reweigh' | 'sort_reconcile';

export type ReweighItem = {
  ordinal: number;
  binId: string;
  orchard: string | null;
  grade: Grade | null;
  count: number;
  grams: number;
};

export type ParsedReweigh = {
  id: string;
  station: string;
  operator: string | null;
  at: number;
  packetId: string | null;
  batch: string | null;
  scopeKind: 'prefix' | 'list';
  scopeSize: number | null;
  items: ReweighItem[];
  digest: string;
};

export type RejectionInput = {
  shipment: string;
  record?: string | null;
  packet?: string | null;
  stage: EvidenceStage;
  code: string;
  reason: string;
  context: Record<string, string | number>;
  createdAt: number;
};

/**
 * 证明与整包不吻合时抛出。调用方必须在主事务回滚后把拒绝原因独立留存，
 * 使拒绝原因在台账中持续可见。
 */
export class EvidenceMismatch extends WarehouseError {
  readonly recordId: string | undefined;
  readonly packetId: string | undefined;

  constructor(
    readonly stage: EvidenceStage,
    code: string,
    message: string,
    evidence: { recordId?: string | null; packetId?: string | null },
    context: Record<string, string | number> = {},
  ) {
    super(code, message, context, 422);
    this.name = 'EvidenceMismatch';
    this.recordId = evidence.recordId ?? undefined;
    this.packetId = evidence.packetId ?? undefined;
  }
}

function optionalIdentifier(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return identifier(value, field);
}

/** 解析并严格校验复称记录；规范化后计算摘要用于同号重投与内容冲突判定。 */
export function parseReweigh(input: unknown): ParsedReweigh {
  const body = object(input, 'reweigh');
  const id = identifier(body.id ?? body.recordId ?? body.reweighId, 'id');
  const station = identifier(body.station ?? body.post ?? body.stationId, 'station');
  const operator = optionalIdentifier(body.operator ?? body.operatorId ?? body.clerk, 'operator');
  const at = quantity(body.at ?? body.measuredAt ?? body.timestamp ?? body.recordedAt, 'at', 1, 253402300799999);
  const packetId = optionalIdentifier(body.packetId ?? body.packet ?? body.sortPacketId, 'packetId');
  const batch = optionalIdentifier(body.batch ?? body.batchId, 'batch');

  let scopeKind: 'prefix' | 'list' = 'list';
  let scopeSize: number | null = null;
  const scopeInput = body.scope ?? body.scopeDescriptor;
  if (scopeInput !== undefined && scopeInput !== null) {
    const scope = object(scopeInput, 'scope');
    const type = scope.type ?? scope.kind;
    if (type === 'prefix' || type === 'list') {
      scopeKind = type;
    } else {
      throw new WireError('FIELD', '检查范围类型须为 prefix（前 N 筐）或 list（指定筐清单）', { field: 'scope.type' });
    }
    if (scopeKind === 'prefix') {
      const sizeValue = scope.size ?? scope.count ?? scope.first;
      scopeSize = sizeValue === undefined ? null : quantity(sizeValue, 'scope.size', 1, MAX_REWEIGH_ITEMS);
    }
  }

  const rawItems = array(body.items ?? body.bins ?? body.measurements, 'items', 1, MAX_REWEIGH_ITEMS);
  const items: ReweighItem[] = rawItems.map((raw, index) => {
    const item = object(raw, 'reweighItem');
    const binId = identifier(item.binId ?? item.bin ?? item.id, 'binId');
    const ordinal = item.ordinal === undefined && item.position === undefined
      ? index + 1
      : quantity(item.ordinal ?? item.position, 'ordinal', 1, MAX_REWEIGH_ITEMS);
    const count = quantity(item.count ?? item.fruitCount ?? item.number, 'count', 1, MAX_BIN_ITEMS);
    const grams = quantity(item.grams ?? item.weightGrams ?? item.weight, 'grams', 1, MAX_BIN_GRAMS);
    if (grams < count * MIN_FRUIT_GRAMS || grams > count * MAX_FRUIT_GRAMS) {
      throw new WarehouseError('FRUIT_MASS', '复称果重和果数的组合超出分选实物范围', { binId }, 422);
    }
    const orchard = optionalIdentifier(item.orchard ?? item.orchardId, 'orchard');
    let grade: Grade | null = null;
    const gradeValue = item.grade ?? item.gradeCode;
    if (gradeValue !== undefined && gradeValue !== null) {
      if (gradeValue === 'A' || gradeValue === 'B' || gradeValue === 'C') {
        grade = gradeValue;
      } else {
        throw new WireError('FIELD', '复称等级须为 A、B 或 C', { field: 'grade' });
      }
    }
    return { ordinal, binId, orchard, grade, count, grams };
  });

  const ordinals = new Set<number>();
  const binIds = new Set<string>();
  for (const item of items) {
    if (ordinals.has(item.ordinal)) {
      throw new WireError('FIELD', '复称条目序号重复', { field: 'ordinal' });
    }
    ordinals.add(item.ordinal);
    if (binIds.has(item.binId)) {
      throw new WireError('FIELD', '同一条复称记录中筐编号重复', { field: 'binId' });
    }
    binIds.add(item.binId);
  }
  const ordered = [...items].sort((a, b) => a.ordinal - b.ordinal);
  if (scopeKind === 'prefix') {
    if (scopeSize === null) {
      scopeSize = ordered.length;
    }
    if (scopeSize !== ordered.length) {
      throw new WireError('FIELD', 'prefix 检查范围大小须与复称条目数一致', { field: 'scope.size' });
    }
    ordered.forEach((item, index) => {
      if (item.ordinal !== index + 1) {
        throw new WireError('FIELD', 'prefix 范围的筐序号须从 1 连续递增', { field: 'ordinal' });
      }
    });
  }

  const normalized = { id, station, operator, at, packetId, batch, scopeKind, scopeSize, items: ordered };
  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return { ...normalized, digest };
}

/** 从台账读回复称证明（用于整包归并时的核对）。 */
export function loadReweighProof(db: WarehouseDatabase, shipment: string, recordId: string): ParsedReweigh | undefined {
  const row = db.one<{
    id: string; station: string; operator: string | null; at: number;
    packet: string | null; batch: string | null;
    scope_kind: 'prefix' | 'list'; scope_size: number | null; digest: string;
  }>(`
    SELECT id, station, operator, at, packet, batch, scope_kind, scope_size, digest
    FROM reweigh_records WHERE shipment = ? AND id = ?
  `, shipment, recordId);
  if (!row) {
    return undefined;
  }
  const itemRows = db.all<{
    ordinal: number; bin: string; orchard: string | null; grade: Grade | null;
    count: number; grams: number;
  }>(`
    SELECT ordinal, bin, orchard, grade, count, grams
    FROM reweigh_items WHERE shipment = ? AND record = ? ORDER BY ordinal
  `, shipment, recordId);
  const items: ReweighItem[] = itemRows.map((item) => ({
    ordinal: item.ordinal,
    binId: item.bin,
    orchard: item.orchard,
    grade: item.grade,
    count: item.count,
    grams: item.grams,
  }));
  return {
    id: row.id,
    station: row.station,
    operator: row.operator,
    at: row.at,
    packetId: row.packet,
    batch: row.batch,
    scopeKind: row.scope_kind,
    scopeSize: row.scope_size,
    items,
    digest: row.digest,
  };
}

/** 独立留存一条拒绝原因；在业务主事务之外提交，确保失败事务回滚后原因仍可见。 */
export function retainEvidenceRejection(db: WarehouseDatabase, input: RejectionInput): number {
  const info = db.sql.prepare(`
    INSERT INTO evidence_rejections (shipment, record, packet, stage, code, reason, context, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.shipment,
    input.record ?? null,
    input.packet ?? null,
    input.stage,
    input.code,
    input.reason,
    JSON.stringify(input.context),
    input.createdAt,
  );
  return Number(info.lastInsertRowid);
}

function mismatch(
  stage: EvidenceStage,
  code: string,
  message: string,
  proof: Pick<ParsedReweigh, 'id'>,
  packet: Pick<SortPacket, 'packetId'> | null,
  context: Record<string, string | number>,
): EvidenceMismatch {
  return new EvidenceMismatch(stage, code, message, {
    recordId: proof.id,
    packetId: packet?.packetId ?? null,
  }, context);
}

/**
 * 核对复称证明与原机整包在批次、编号和检查范围上是否吻合。
 * 仅做只读判断；不吻合时抛出 EvidenceMismatch（由调用方留存拒绝原因）。
 */
export function evaluateProofAgainstPacket(
  proof: ParsedReweigh,
  packet: SortPacket,
): void {
  if (proof.batch !== null && proof.batch !== packet.shipmentId) {
    throw mismatch('sort_reconcile', 'EVIDENCE_BATCH_MISMATCH',
      '复称证明所载批次与整包出口批次不吻合，拒绝归并', proof, packet, {
        declaredBatch: proof.batch,
        packetBatch: packet.shipmentId,
      });
  }

  const packetBins = new Map(packet.bins.map((bin, index) => [bin.id, { bin, index }]));
  const missing = proof.items.filter((item) => !packetBins.has(item.binId)).map((item) => item.binId);
  if (missing.length > 0) {
    throw mismatch('sort_reconcile', 'EVIDENCE_ID_MISMATCH',
      '复称证明中的筐编号在原机整包编号内不存在，拒绝归并', proof, packet, {
        missingBins: missing.join(','),
        proofBins: proof.items.map((item) => item.binId).join(','),
        packetBins: packet.bins.map((bin) => bin.id).join(','),
      });
  }

  for (const item of proof.items) {
    if (item.grade !== null) {
      const canonical = packetBins.get(item.binId)?.bin;
      if (canonical && canonical.grade !== item.grade) {
        throw mismatch('sort_reconcile', 'EVIDENCE_GRADE_MISMATCH',
          '复称证明的筐等级与整包分选等级不吻合，拒绝归并', proof, packet, {
            binId: item.binId,
            proofGrade: item.grade,
            packetGrade: canonical.grade,
          });
      }
    }
  }

  if (proof.scopeKind === 'prefix') {
    const size = proof.scopeSize ?? proof.items.length;
    if (packet.bins.length < size) {
      throw mismatch('sort_reconcile', 'EVIDENCE_SCOPE_MISMATCH',
        '复称证明声明的前序检查范围超出整包记录数，拒绝归并', proof, packet, {
          scopeSize: size,
          packetRows: packet.bins.length,
        });
    }
    const ordered = [...proof.items].sort((a, b) => a.ordinal - b.ordinal);
    for (let position = 0; position < size; position += 1) {
      const proofBin = ordered[position];
      const packetBin = packet.bins[position];
      if (!proofBin || !packetBin || proofBin.binId !== packetBin.id) {
        throw mismatch('sort_reconcile', 'EVIDENCE_SCOPE_MISMATCH',
          '复称证明的检查范围（前 N 筐的编号与顺序）与整包开头记录不吻合，拒绝归并', proof, packet, {
            position: position + 1,
            proofBin: proofBin?.binId ?? '',
            expectedBin: packetBin?.id ?? '',
            scopeSize: size,
          });
      }
    }
  }
}

/**
 * 复称提交时若对应的完整整包已在台账（旧设备完整包先走原流程），
 * 立即做同一套吻合性核对。返回应抛出的拒绝错误；null 表示可以入账。
 */
export function evaluateProofAgainstStoredPacket(
  db: WarehouseDatabase,
  shipment: string,
  proof: ParsedReweigh,
): EvidenceMismatch | null {
  if (!proof.packetId) {
    return null;
  }
  const packetRow = db.one<{ id: string }>(
    `SELECT id FROM packets WHERE shipment = ? AND id = ? AND kind = 'sort'`,
    shipment,
    proof.packetId,
  );
  if (!packetRow) {
    return null;
  }
  const binRows = db.all<{
    id: string; orchard: string; grade: Grade; count: number; grams: number; defects: number; seq: number;
    rowid: number;
  }>(`
    SELECT id, orchard, grade, count, grams, defects, seq, rowid
    FROM bins WHERE shipment = ? AND packet = ?
    ORDER BY CASE WHEN seq > 0 THEN seq ELSE 2147483647 END, rowid
  `, shipment, proof.packetId);
  const packet: SortPacket = {
    kind: 'sort',
    shipmentId: shipment,
    packetId: proof.packetId,
    deviceId: '',
    issuedAt: proof.at,
    bins: binRows.map((row) => ({
      id: row.id, orchard: row.orchard, grade: row.grade,
      count: row.count, grams: row.grams, defects: row.defects,
    })),
  };
  try {
    evaluateProofAgainstPacket(proof, packet);
    return null;
  } catch (error) {
    if (error instanceof EvidenceMismatch) {
      // 提交阶段的拒绝统一标记为 reweigh 阶段。
      return new EvidenceMismatch('reweigh', error.code, error.message, {
        recordId: proof.id,
        packetId: proof.packetId,
      }, error.context);
    }
    throw error;
  }
}
