import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

export type OutboxStatus = 'pending' | 'submitted' | 'unknown' | 'failed';

export interface OutboxRecord {
  id: string;
  idempotencyKey: string;
  accountId: string;
  kind: string;
  payloadHash: string;
  status: OutboxStatus;
  providerMessageId?: string;
  receiptJson?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuditRecord {
  id: number;
  ts: string;
  accountId: string | null;
  action: string;
  target: string | null;
  decision: string | null;
  result: string;
  detail: Record<string, unknown> | null;
}

interface OutboxRow {
  id: string;
  idempotency_key: string;
  account_id: string;
  kind: string;
  payload_hash: string;
  status: OutboxStatus;
  provider_message_id: string | null;
  receipt_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

function mapOutbox(row: OutboxRow): OutboxRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    accountId: row.account_id,
    kind: row.kind,
    payloadHash: row.payload_hash,
    status: row.status,
    ...(row.provider_message_id ? { providerMessageId: row.provider_message_id } : {}),
    ...(row.receipt_json ? { receiptJson: row.receipt_json } : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class MailStore {
  private readonly db: Database.Database;

  constructor(filePath: string) {
    this.db = new Database(filePath);
    if (filePath !== ':memory:') this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'unknown', 'failed')),
        provider_message_id TEXT,
        receipt_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        account_id TEXT,
        action TEXT NOT NULL,
        target TEXT,
        decision TEXT,
        result TEXT NOT NULL,
        detail_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
    `);
  }

  beginOutbox(input: { idempotencyKey: string; accountId: string; kind: string; payloadHash: string }): {
    record: OutboxRecord;
    created: boolean;
  } {
    const existing = this.getOutboxByKey(input.idempotencyKey);
    if (existing) return { record: existing, created: false };
    const now = new Date().toISOString();
    const id = `out_${randomUUID().replace(/-/g, '')}`;
    this.db
      .prepare(
        `INSERT INTO outbox (id, idempotency_key, account_id, kind, payload_hash, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, input.idempotencyKey, input.accountId, input.kind, input.payloadHash, now, now);
    return { record: this.getOutboxById(id)!, created: true };
  }

  finishOutbox(
    id: string,
    update: {
      status: OutboxStatus;
      providerMessageId?: string;
      receipt?: unknown;
      errorCode?: string;
      errorMessage?: string;
    },
  ): OutboxRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE outbox
         SET status = ?, provider_message_id = ?, receipt_json = ?, error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        update.status,
        update.providerMessageId ?? null,
        update.receipt === undefined ? null : JSON.stringify(update.receipt),
        update.errorCode ?? null,
        update.errorMessage?.slice(0, 500) ?? null,
        now,
        id,
      );
    return this.getOutboxById(id)!;
  }

  getOutboxByKey(key: string): OutboxRecord | null {
    const row = this.db.prepare('SELECT * FROM outbox WHERE idempotency_key = ?').get(key) as OutboxRow | undefined;
    return row ? mapOutbox(row) : null;
  }

  getOutboxById(id: string): OutboxRecord | null {
    const row = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow | undefined;
    return row ? mapOutbox(row) : null;
  }

  appendAudit(input: {
    accountId?: string | null;
    action: string;
    target?: string | null;
    decision?: string | null;
    result: string;
    detail?: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (ts, account_id, action, target, decision, result, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        input.accountId ?? null,
        input.action,
        input.target ?? null,
        input.decision ?? null,
        input.result,
        input.detail ? JSON.stringify(input.detail) : null,
      );
  }

  listAudit(limit = 50): AuditRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(safeLimit) as Array<{
      id: number;
      ts: string;
      account_id: string | null;
      action: string;
      target: string | null;
      decision: string | null;
      result: string;
      detail_json: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      ts: row.ts,
      accountId: row.account_id,
      action: row.action,
      target: row.target,
      decision: row.decision,
      result: row.result,
      detail: row.detail_json ? (JSON.parse(row.detail_json) as Record<string, unknown>) : null,
    }));
  }

  close(): void {
    this.db.close();
  }
}
