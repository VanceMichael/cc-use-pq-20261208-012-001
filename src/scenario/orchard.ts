import { type LoadPacket, type PackPacket, type SortPacket } from '../wire/packets.js';

export const WINDOW_START = 1796682000000;
export const SHIPMENT = 'YD-EXPORT-08';

export function registration() {
  return {
    id: SHIPMENT,
    destination: 'MANILA',
    allowedGrades: ['A', 'B'],
    minCartons: 2,
    maxGrams: 50000,
    opensAt: WINDOW_START,
    closesAt: WINDOW_START + 10000,
    devices: [
      { id: 'SORT-1', role: 'sort' },
      { id: 'PACK-1', role: 'pack' },
      { id: 'LOAD-1', role: 'load' },
    ],
  };
}

export function sorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: SHIPMENT, packetId: 'SP-1',
    deviceId: 'SORT-1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-B', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000, defects: 5 },
    ],
  };
}

export function packing(): PackPacket {
  return {
    kind: 'pack', shipmentId: SHIPMENT, packetId: 'PP-1',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 200,
    cartons: [
      { id: 'BOX-A', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-A', count: 20, grams: 3600 }] },
      { id: 'BOX-B', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-B', count: 20, grams: 3600 }] },
    ],
  };
}

export function loading(): LoadPacket {
  return {
    kind: 'load', shipmentId: SHIPMENT, packetId: 'LP-1',
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 300,
    containerId: 'CONT-1', seal: 'SEAL-1', grams: 7200,
    slots: [
      { cartonId: 'BOX-A', position: 1, grams: 3600 },
      { cartonId: 'BOX-B', position: 2, grams: 3600 },
    ],
  };
}

// ── 尾部损坏分选包 + 复称岗独立证明 + 紧急装箱场景 ──────────────────────────

export const EMERGENCY_SORT_PACKET = 'SP-EM';
export const EMERGENCY_REWEIGH = 'RW-EM-01';
export const EMERGENCY_PACK_PACKET = 'PP-EM';
export const EMERGENCY_LOAD_PACKET = 'LP-EM';

/**
 * 复称岗独立记录：只证明整包开头两筐的实物数量。
 * 对应的分选整包 SP-EM 尾部（第三筐）当时损坏，尚未重传。
 */
export function emergencyReweigh() {
  return {
    id: EMERGENCY_REWEIGH,
    station: 'REWEIGH-1',
    operator: 'RW-OP-1',
    at: WINDOW_START + 150,
    packetId: EMERGENCY_SORT_PACKET,
    batch: SHIPMENT,
    scope: { type: 'prefix', size: 2 },
    items: [
      { ordinal: 1, binId: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000 },
      { ordinal: 2, binId: 'BIN-B', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000 },
    ],
  };
}

/** 原机随后补交的完整分选包：前两筐与复称证明吻合，尾部第三筐 BIN-C 新入账。 */
export function emergencySorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: SHIPMENT, packetId: EMERGENCY_SORT_PACKET,
    deviceId: 'SORT-1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-B', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000, defects: 5 },
      { id: 'BIN-C', orchard: 'ORCHARD-3', grade: 'B', count: 80, grams: 14400, defects: 6 },
    ],
  };
}

/** 紧急装箱：先占用已被证明的 BIN-A 一筐，分两箱共扣 40 果 / 7200 克。 */
export function emergencyPacking(): PackPacket {
  return {
    kind: 'pack', shipmentId: SHIPMENT, packetId: EMERGENCY_PACK_PACKET,
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 250,
    cartons: [
      { id: 'BOX-EM-1', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-A', count: 20, grams: 3600 }] },
      { id: 'BOX-EM-2', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-A', count: 20, grams: 3600 }] },
    ],
  };
}

export function emergencyLoading(): LoadPacket {
  return {
    kind: 'load', shipmentId: SHIPMENT, packetId: EMERGENCY_LOAD_PACKET,
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 350,
    containerId: 'CONT-EM', seal: 'SEAL-EM', grams: 7200,
    slots: [
      { cartonId: 'BOX-EM-1', position: 1, grams: 3600 },
      { cartonId: 'BOX-EM-2', position: 2, grams: 3600 },
    ],
  };
}

/** 与完整整包检查范围不吻合的复称证明：声称前两筐是 BIN-C、BIN-A。 */
export function mismatchedReweigh(packetId = 'SP-BAD') {
  return {
    id: 'RW-BAD-01',
    station: 'REWEIGH-1',
    operator: 'RW-OP-1',
    at: WINDOW_START + 150,
    packetId,
    batch: SHIPMENT,
    scope: { type: 'prefix', size: 2 },
    items: [
      { ordinal: 1, binId: 'BIN-C', orchard: 'ORCHARD-3', grade: 'B', count: 80, grams: 14400 },
      { ordinal: 2, binId: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000 },
    ],
  };
}

/** 用于不吻合核对的完整整包：开头两筐实际是 BIN-A、BIN-B。 */
export function mismatchedSorting(packetId = 'SP-BAD'): SortPacket {
  return {
    ...emergencySorting(),
    packetId,
    issuedAt: WINDOW_START + 100,
  };
}

