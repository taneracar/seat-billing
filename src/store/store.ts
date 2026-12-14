import { DatabaseSync } from "node:sqlite";
import type { BillingRecord, EventOutcome, Member, SubscriptionSnapshot, WebhookLogEntry } from "../core/types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  customer_id TEXT UNIQUE,
  subscription_json TEXT,
  dunning_started_at INTEGER
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  added_at INTEGER NOT NULL,
  UNIQUE (workspace_id, email)
);
-- Every webhook delivery, including rejected and duplicate ones. event_id is unique among the
-- applied ones, which is what turns redelivery into a no-op.
CREATE TABLE IF NOT EXISTS webhook_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT,
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_log_applied
  ON webhook_log(event_id) WHERE outcome IN ('applied', 'ignored');
-- Responses to client requests that carried an Idempotency-Key header.
CREATE TABLE IF NOT EXISTS idempotency (
  workspace_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (workspace_id, key)
);
`;

type Row = Record<string, unknown>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  createWorkspace(id: string, name: string, ownerEmail: string, now: number) {
    this.tx(() => {
      this.db.prepare("INSERT INTO workspaces (id, name) VALUES (?, ?)").run(id, name);
      this.db
        .prepare("INSERT INTO members (workspace_id, email, role, added_at) VALUES (?, ?, 'owner', ?)")
        .run(id, ownerEmail, now);
    });
  }

  workspaceName(id: string): string | null {
    const row = this.db.prepare("SELECT name FROM workspaces WHERE id = ?").get(id) as Row | undefined;
    return row ? String(row.name) : null;
  }

  getBilling(workspaceId: string): BillingRecord | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(workspaceId) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  findByCustomer(customerId: string): BillingRecord | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE customer_id = ?").get(customerId) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  saveBilling(rec: BillingRecord) {
    this.db
      .prepare("UPDATE workspaces SET customer_id = ?, subscription_json = ?, dunning_started_at = ? WHERE id = ?")
      .run(rec.customerId, rec.subscription ? JSON.stringify(rec.subscription) : null, rec.dunningStartedAt, rec.workspaceId);
  }

  members(workspaceId: string): Member[] {
    return (
      this.db.prepare("SELECT * FROM members WHERE workspace_id = ? ORDER BY role DESC, id").all(workspaceId) as Row[]
    ).map((r) => ({ id: Number(r.id), email: String(r.email), role: r.role as Member["role"], addedAt: Number(r.added_at) }));
  }

  seatsUsed(workspaceId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM members WHERE workspace_id = ?").get(workspaceId) as Row;
    return Number(row.n);
  }

  /**
   * Adds a member only if a seat is free, checked and written in one transaction, so two invites
   * racing for the last seat cannot both win.
   */
  addMemberWithinLimit(workspaceId: string, email: string, seatLimit: number, now: number): "added" | "full" | "exists" {
    return this.tx(() => {
      const exists = this.db.prepare("SELECT 1 FROM members WHERE workspace_id = ? AND email = ?").get(workspaceId, email);
      if (exists) return "exists";
      if (this.seatsUsed(workspaceId) >= seatLimit) return "full";
      this.db
        .prepare("INSERT INTO members (workspace_id, email, role, added_at) VALUES (?, ?, 'member', ?)")
        .run(workspaceId, email, now);
      return "added";
    });
  }

  removeMember(workspaceId: string, memberId: number): "removed" | "owner" | "missing" {
    const row = this.db.prepare("SELECT role FROM members WHERE workspace_id = ? AND id = ?").get(workspaceId, memberId) as
      | Row
      | undefined;
    if (!row) return "missing";
    if (row.role === "owner") return "owner";
    this.db.prepare("DELETE FROM members WHERE id = ?").run(memberId);
    return "removed";
  }

  hasHandled(eventId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM webhook_log WHERE event_id = ? AND outcome IN ('applied', 'ignored')")
      .get(eventId);
  }

  logWebhook(entry: { eventId: string | null; type: string; receivedAt: number; outcome: EventOutcome; detail?: string }) {
    this.db
      .prepare("INSERT INTO webhook_log (event_id, type, received_at, outcome, detail) VALUES (?, ?, ?, ?, ?)")
      .run(entry.eventId, entry.type, entry.receivedAt, entry.outcome, entry.detail ?? "");
  }

  webhookLog(limit = 40): WebhookLogEntry[] {
    return (this.db.prepare("SELECT * FROM webhook_log ORDER BY seq DESC LIMIT ?").all(limit) as Row[]).map((r) => ({
      seq: Number(r.seq),
      eventId: r.event_id === null ? null : String(r.event_id),
      type: String(r.type),
      receivedAt: Number(r.received_at),
      outcome: r.outcome as EventOutcome,
      detail: String(r.detail),
    }));
  }

  getIdempotent(workspaceId: string, key: string): { requestHash: string; status: number; body: unknown } | null {
    const row = this.db.prepare("SELECT * FROM idempotency WHERE workspace_id = ? AND key = ?").get(workspaceId, key) as
      | Row
      | undefined;
    return row ? { requestHash: String(row.request_hash), status: Number(row.status), body: JSON.parse(String(row.body)) } : null;
  }

  putIdempotent(workspaceId: string, key: string, requestHash: string, status: number, body: unknown) {
    this.db
      .prepare("INSERT OR IGNORE INTO idempotency (workspace_id, key, request_hash, status, body) VALUES (?, ?, ?, ?, ?)")
      .run(workspaceId, key, requestHash, status, JSON.stringify(body));
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

function toRecord(row: Row): BillingRecord {
  return {
    workspaceId: String(row.id),
    customerId: row.customer_id === null ? null : String(row.customer_id),
    subscription: row.subscription_json ? (JSON.parse(String(row.subscription_json)) as SubscriptionSnapshot) : null,
    dunningStartedAt: row.dunning_started_at === null ? null : Number(row.dunning_started_at),
  };
}
