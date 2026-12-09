import { DatabaseSync } from "node:sqlite";
import type { Baseline, ConflictRecord, Link, RunResult, TwoWayField } from "../core/types.ts";

export interface ReviewItem {
  id: number;
  appId: string;
  kind: string;
  detail: string;
  status: "open" | "dismissed";
  createdAt: number;
}

export interface RunSummary {
  id: number;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number | null;
  stats: RunResult["stats"] | null;
  ops: RunResult["ops"];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS links (
  app_id      TEXT PRIMARY KEY,
  contact_id  TEXT NOT NULL UNIQUE,
  baseline    TEXT NOT NULL,
  pms_version INTEGER NOT NULL,
  crm_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cursors (
  source TEXT PRIMARY KEY,
  value  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conflicts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id      TEXT NOT NULL,
  contact_id  TEXT NOT NULL,
  field       TEXT NOT NULL,
  base        TEXT NOT NULL,
  pms         TEXT NOT NULL,
  crm         TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open',
  resolution  TEXT,
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_conflict ON conflicts(app_id, field) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS reviews (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id     TEXT NOT NULL,
  kind       TEXT NOT NULL,
  detail     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  -- record versions the review was raised against; unchanged records are not re-planned
  app_version INTEGER NOT NULL DEFAULT 0,
  crm_version INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_review ON reviews(app_id, kind) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  dry_run     INTEGER NOT NULL,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  stats       TEXT,
  ops         TEXT NOT NULL DEFAULT '[]'
);
`;

type Row = Record<string, unknown>;

/** Bridge state: links + baselines, cursors, the conflict and review queues, and the run log. SQLite via node:sqlite. */
export class Store {
  readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- links ----
  getLink(appId: string): Link | null {
    const r = this.db.prepare("SELECT * FROM links WHERE app_id = ?").get(appId) as Row | undefined;
    return r ? toLink(r) : null;
  }

  getLinkByContact(contactId: string): Link | null {
    const r = this.db.prepare("SELECT * FROM links WHERE contact_id = ?").get(contactId) as Row | undefined;
    return r ? toLink(r) : null;
  }

  upsertLink(l: Link): void {
    this.db
      .prepare(
        `INSERT INTO links (app_id, contact_id, baseline, pms_version, crm_version) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET contact_id = excluded.contact_id, baseline = excluded.baseline,
           pms_version = excluded.pms_version, crm_version = excluded.crm_version`,
      )
      .run(l.appId, l.contactId, JSON.stringify(l.baseline), l.pmsVersion, l.crmVersion);
  }

  allLinks(): Link[] {
    return (this.db.prepare("SELECT * FROM links ORDER BY app_id").all() as Row[]).map(toLink);
  }

  // ---- cursors ----
  getCursor(source: "pms" | "crm"): number {
    const r = this.db.prepare("SELECT value FROM cursors WHERE source = ?").get(source) as Row | undefined;
    return r ? Number(r.value) : 0;
  }

  setCursor(source: "pms" | "crm", value: number): void {
    this.db
      .prepare("INSERT INTO cursors (source, value) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET value = excluded.value")
      .run(source, value);
  }

  // ---- conflicts ----
  /** Opens a conflict, or refreshes the values of the one already open for this field. */
  upsertConflict(c: { appId: string; contactId: string; field: TwoWayField; base: string; pms: string; crm: string }, at: number): void {
    this.db
      .prepare(
        `INSERT INTO conflicts (app_id, contact_id, field, base, pms, crm, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id, field) WHERE status = 'open' DO UPDATE SET pms = excluded.pms, crm = excluded.crm, contact_id = excluded.contact_id`,
      )
      .run(c.appId, c.contactId, c.field, c.base, c.pms, c.crm, at);
  }

  listConflicts(status?: "open" | "resolved"): ConflictRecord[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM conflicts WHERE status = ? ORDER BY id").all(status)
      : this.db.prepare("SELECT * FROM conflicts ORDER BY id").all();
    return (rows as Row[]).map(toConflict);
  }

  getConflict(id: number): ConflictRecord | null {
    const r = this.db.prepare("SELECT * FROM conflicts WHERE id = ?").get(id) as Row | undefined;
    return r ? toConflict(r) : null;
  }

  openConflictFields(appId: string): Set<TwoWayField> {
    const rows = this.db.prepare("SELECT field FROM conflicts WHERE app_id = ? AND status = 'open'").all(appId) as Row[];
    return new Set(rows.map((r) => r.field as TwoWayField));
  }

  resolveConflict(id: number, resolution: string, at: number): void {
    this.db
      .prepare("UPDATE conflicts SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ? AND status = 'open'")
      .run(resolution, at, id);
  }

  // ---- reviews ----
  upsertReview(appId: string, kind: string, detail: string, at: number, versions = { app: 0, crm: 0 }): void {
    this.db
      .prepare(
        `INSERT INTO reviews (app_id, kind, detail, created_at, app_version, crm_version) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id, kind) WHERE status = 'open' DO UPDATE SET detail = excluded.detail,
           app_version = excluded.app_version, crm_version = excluded.crm_version`,
      )
      .run(appId, kind, detail, at, versions.app, versions.crm);
  }

  /** True if an open review was raised against exactly these record versions. */
  reviewedAt(appId: string, appVersion: number, crmVersion: number): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM reviews WHERE app_id = ? AND status = 'open' AND app_version = ? AND crm_version = ?")
      .get(appId, appVersion, crmVersion);
  }

  listReviews(status?: "open" | "dismissed"): ReviewItem[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM reviews WHERE status = ? ORDER BY id").all(status)
      : this.db.prepare("SELECT * FROM reviews ORDER BY id").all();
    return (rows as Row[]).map((r) => ({
      id: Number(r.id),
      appId: String(r.app_id),
      kind: String(r.kind),
      detail: String(r.detail),
      status: r.status as ReviewItem["status"],
      createdAt: Number(r.created_at),
    }));
  }

  dismissReview(id: number): boolean {
    return this.db.prepare("UPDATE reviews SET status = 'dismissed' WHERE id = ? AND status = 'open'").run(id).changes > 0;
  }

  // ---- runs ----
  startRun(dryRun: boolean, at: number): number {
    return Number(this.db.prepare("INSERT INTO runs (dry_run, started_at) VALUES (?, ?)").run(dryRun ? 1 : 0, at).lastInsertRowid);
  }

  finishRun(id: number, at: number, stats: RunResult["stats"], ops: RunResult["ops"]): void {
    this.db
      .prepare("UPDATE runs SET finished_at = ?, stats = ?, ops = ? WHERE id = ?")
      .run(at, JSON.stringify(stats), JSON.stringify(ops), id);
  }

  listRuns(limit = 20): RunSummary[] {
    return (this.db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => ({
      id: Number(r.id),
      dryRun: r.dry_run === 1,
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at == null ? null : Number(r.finished_at),
      stats: r.stats ? JSON.parse(String(r.stats)) : null,
      ops: JSON.parse(String(r.ops)),
    }));
  }
}

function toLink(r: Row): Link {
  return {
    appId: String(r.app_id),
    contactId: String(r.contact_id),
    baseline: JSON.parse(String(r.baseline)) as Baseline,
    pmsVersion: Number(r.pms_version),
    crmVersion: Number(r.crm_version),
  };
}

function toConflict(r: Row): ConflictRecord {
  return {
    id: Number(r.id),
    appId: String(r.app_id),
    contactId: String(r.contact_id),
    field: r.field as TwoWayField,
    base: String(r.base),
    pms: String(r.pms),
    crm: String(r.crm),
    status: r.status as ConflictRecord["status"],
    resolution: r.resolution == null ? null : String(r.resolution),
    createdAt: Number(r.created_at),
    resolvedAt: r.resolved_at == null ? null : Number(r.resolved_at),
  };
}
