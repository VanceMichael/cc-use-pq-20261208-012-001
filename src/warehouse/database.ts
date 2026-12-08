import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE shipments (
    id TEXT PRIMARY KEY, destination TEXT NOT NULL, grades TEXT NOT NULL,
    min_cartons INTEGER NOT NULL, max_grams INTEGER NOT NULL,
    opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE devices (
    shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('sort','pack','load')),
    PRIMARY KEY (shipment, id)
  ) STRICT;
  CREATE TABLE packets (
    shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL, device TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('sort','pack','load')), digest TEXT NOT NULL,
    issued_at INTEGER NOT NULL, rows INTEGER NOT NULL,
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, device) REFERENCES devices(shipment, id)
  ) STRICT;
  CREATE TABLE reweigh_records (
    shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL,
    station TEXT NOT NULL, operator TEXT,
    at INTEGER NOT NULL,
    packet TEXT, batch TEXT,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('prefix','list')),
    scope_size INTEGER,
    digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted','rejected','reconciled')),
    reject_code TEXT, reject_reason TEXT, reject_context TEXT,
    created_at INTEGER NOT NULL, reconciled_at INTEGER,
    PRIMARY KEY (shipment, id)
  ) STRICT;
  CREATE TABLE reweigh_items (
    shipment TEXT NOT NULL, record TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
    bin TEXT NOT NULL, orchard TEXT,
    grade TEXT CHECK (grade IN ('A','B','C')),
    count INTEGER NOT NULL CHECK (count >= 1),
    grams INTEGER NOT NULL CHECK (grams >= 1),
    PRIMARY KEY (shipment, record, ordinal),
    UNIQUE (shipment, record, bin),
    FOREIGN KEY (shipment, record) REFERENCES reweigh_records(shipment, id)
  ) STRICT;
  CREATE TABLE evidence_rejections (
    id INTEGER PRIMARY KEY,
    shipment TEXT NOT NULL, record TEXT, packet TEXT,
    stage TEXT NOT NULL CHECK (stage IN ('reweigh','sort_reconcile')),
    code TEXT NOT NULL, reason TEXT NOT NULL, context TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX evidence_rejections_shipment ON evidence_rejections(shipment, id);
  CREATE TABLE bins (
    shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT,
    orchard TEXT NOT NULL, grade TEXT NOT NULL CHECK (grade IN ('A','B','C','U')),
    count INTEGER NOT NULL, grams INTEGER NOT NULL, defects INTEGER NOT NULL,
    remaining_count INTEGER NOT NULL CHECK (remaining_count >= 0 AND remaining_count <= count),
    remaining_grams INTEGER NOT NULL CHECK (remaining_grams >= 0 AND remaining_grams <= grams),
    seq INTEGER NOT NULL DEFAULT 0,
    provenance TEXT NOT NULL DEFAULT 'machine' CHECK (provenance IN ('machine','reweigh')),
    evidence_record TEXT,
    evidence_count INTEGER, evidence_grams INTEGER,
    CHECK ((remaining_count = 0) = (remaining_grams = 0)),
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id),
    FOREIGN KEY (shipment, evidence_record) REFERENCES reweigh_records(shipment, id)
  ) STRICT;
  CREATE TABLE cartons (
    shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT NOT NULL,
    grade TEXT NOT NULL CHECK (grade IN ('A','B','C')), grams INTEGER NOT NULL,
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
  ) STRICT;
  CREATE TABLE portions (
    shipment TEXT NOT NULL, carton TEXT NOT NULL, bin TEXT NOT NULL,
    count INTEGER NOT NULL, grams INTEGER NOT NULL,
    PRIMARY KEY (shipment, carton, bin),
    FOREIGN KEY (shipment, carton) REFERENCES cartons(shipment, id),
    FOREIGN KEY (shipment, bin) REFERENCES bins(shipment, id)
  ) STRICT;
  CREATE TABLE loads (
    shipment TEXT NOT NULL, packet TEXT NOT NULL, container TEXT NOT NULL, seal TEXT NOT NULL,
    grams INTEGER NOT NULL, canceled_at INTEGER,
    PRIMARY KEY (shipment, packet),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
  ) STRICT;
  CREATE UNIQUE INDEX current_container ON loads(container) WHERE canceled_at IS NULL;
  CREATE UNIQUE INDEX unique_seal ON loads(seal);
  CREATE TABLE slots (
    shipment TEXT NOT NULL, load TEXT NOT NULL, position INTEGER NOT NULL,
    carton TEXT NOT NULL, grams INTEGER NOT NULL,
    PRIMARY KEY (shipment, load, position),
    UNIQUE (shipment, load, carton),
    FOREIGN KEY (shipment, load) REFERENCES loads(shipment, packet),
    FOREIGN KEY (shipment, carton) REFERENCES cartons(shipment, id)
  ) STRICT;
  CREATE TABLE carton_claims (
    shipment TEXT NOT NULL, carton TEXT NOT NULL, load TEXT NOT NULL,
    PRIMARY KEY (shipment, carton),
    FOREIGN KEY (shipment, load, carton) REFERENCES slots(shipment, load, carton)
  ) STRICT;
  CREATE TABLE releases (
    shipment TEXT NOT NULL, load TEXT NOT NULL,
    operator TEXT NOT NULL, confirmed_at INTEGER NOT NULL, digest TEXT NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY (shipment, load),
    FOREIGN KEY (shipment, load) REFERENCES loads(shipment, packet)
  ) STRICT;
  PRAGMA user_version = 2;
`;

// Incremental pieces for ledgers created by the initial snapshot (user_version 1).
const EVIDENCE_TABLES = `
  CREATE TABLE IF NOT EXISTS reweigh_records (
    shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL,
    station TEXT NOT NULL, operator TEXT,
    at INTEGER NOT NULL,
    packet TEXT, batch TEXT,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('prefix','list')),
    scope_size INTEGER,
    digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted','rejected','reconciled')),
    reject_code TEXT, reject_reason TEXT, reject_context TEXT,
    created_at INTEGER NOT NULL, reconciled_at INTEGER,
    PRIMARY KEY (shipment, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS reweigh_items (
    shipment TEXT NOT NULL, record TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
    bin TEXT NOT NULL, orchard TEXT,
    grade TEXT CHECK (grade IN ('A','B','C')),
    count INTEGER NOT NULL CHECK (count >= 1),
    grams INTEGER NOT NULL CHECK (grams >= 1),
    PRIMARY KEY (shipment, record, ordinal),
    UNIQUE (shipment, record, bin),
    FOREIGN KEY (shipment, record) REFERENCES reweigh_records(shipment, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS evidence_rejections (
    id INTEGER PRIMARY KEY,
    shipment TEXT NOT NULL, record TEXT, packet TEXT,
    stage TEXT NOT NULL CHECK (stage IN ('reweigh','sort_reconcile')),
    code TEXT NOT NULL, reason TEXT NOT NULL, context TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS evidence_rejections_shipment ON evidence_rejections(shipment, id);
`;

const BINS_V2_REBUILD = `
  CREATE TABLE bins_v2 (
    shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT,
    orchard TEXT NOT NULL, grade TEXT NOT NULL CHECK (grade IN ('A','B','C','U')),
    count INTEGER NOT NULL, grams INTEGER NOT NULL, defects INTEGER NOT NULL,
    remaining_count INTEGER NOT NULL CHECK (remaining_count >= 0 AND remaining_count <= count),
    remaining_grams INTEGER NOT NULL CHECK (remaining_grams >= 0 AND remaining_grams <= grams),
    seq INTEGER NOT NULL DEFAULT 0,
    provenance TEXT NOT NULL DEFAULT 'machine' CHECK (provenance IN ('machine','reweigh')),
    evidence_record TEXT,
    evidence_count INTEGER, evidence_grams INTEGER,
    CHECK ((remaining_count = 0) = (remaining_grams = 0)),
    PRIMARY KEY (shipment, id),
    FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id),
    FOREIGN KEY (shipment, evidence_record) REFERENCES reweigh_records(shipment, id)
  ) STRICT;
  INSERT INTO bins_v2 (
    shipment, id, packet, orchard, grade, count, grams, defects,
    remaining_count, remaining_grams, seq, provenance, evidence_record, evidence_count, evidence_grams
  )
  SELECT shipment, id, packet, orchard, grade, count, grams, defects,
         remaining_count, remaining_grams, 0, 'machine', NULL, NULL, NULL
  FROM bins;
  DROP TABLE bins;
  ALTER TABLE bins_v2 RENAME TO bins;
`;

export class WarehouseError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly context: Record<string, string | number> = {},
    public readonly status = 409,
  ) {
    super(message);
    this.name = 'WarehouseError';
  }
}

export class WarehouseDatabase {
  readonly sql: DatabaseSync;

  constructor(filename: string) {
    this.sql = new DatabaseSync(filename, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });
    try {
      this.sql.exec('PRAGMA busy_timeout = 3000');
      this.sql.exec('PRAGMA journal_mode = WAL');
      this.sql.exec('PRAGMA synchronous = FULL');
      const version = this.one<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0;
      if (version === 0) {
        this.transaction(() => {
          this.sql.exec(SCHEMA);
        });
      } else if (version === 1) {
        this.migrateFromV1();
      } else if (version !== 2) {
        throw new WarehouseError('SCHEMA_VERSION', '仓储数据文件版本不受支持', {}, 500);
      }
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  private migrateFromV1(): void {
    // The bins rebuild changes a CHECK constraint and relaxes packet to nullable;
    // SQLite requires foreign keys off for the table-rebuild procedure.
    this.sql.exec('PRAGMA foreign_keys = OFF');
    try {
      this.transaction(() => {
        this.sql.exec(EVIDENCE_TABLES);
        this.sql.exec(BINS_V2_REBUILD);
        this.sql.exec('PRAGMA user_version = 2');
      });
    } finally {
      this.sql.exec('PRAGMA foreign_keys = ON');
    }
    const violations = this.all<{ table: string }>('PRAGMA foreign_key_check');
    if (violations.length > 0) {
      throw new WarehouseError('SCHEMA_FOREIGN_KEY', '迁移后台账外键校验失败', {
        violations: violations.length,
      }, 500);
    }
  }

  transaction<T>(work: () => T, readOnly = false): T {
    this.sql.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = work();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  one<T>(statement: string, ...values: (string | number | null)[]): T | undefined {
    return this.sql.prepare(statement).get(...values) as T | undefined;
  }

  all<T>(statement: string, ...values: (string | number | null)[]): T[] {
    return this.sql.prepare(statement).all(...values) as T[];
  }

  close(): void {
    this.sql.close();
  }
}
