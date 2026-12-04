import { hex } from "./util.ts"

export type AuditAction =
  | "dispatch"
  | "cancel"
  | "rerun"
  | "approve"
  | "resolve"
  | "release"
  | "shell"
  | "secret_set"
  | "secret_delete"
  | "oidc_mint"
  | "deploy_gate"

export interface AuditEntry {
  readonly id: string
  readonly at: number
  readonly action: AuditAction
  readonly actor: string
  readonly repository?: string
  readonly target?: string
  readonly detail?: string
  readonly ip?: string
}

export interface AuditEntryInput {
  readonly id?: string
  readonly at?: number
  readonly action: AuditAction
  readonly actor: string
  readonly repository?: string
  readonly target?: string
  readonly detail?: string
  readonly ip?: string
}

export interface AuditQuery {
  readonly repository?: string
  readonly action?: AuditAction
  readonly since?: number
  readonly before?: number
  readonly limit?: number
}

export interface SqlCursor<T = Record<string, unknown>> {
  toArray(): T[]
}

export interface SqlLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>
}

interface AuditRow {
  readonly id: string
  readonly at: number
  readonly action: AuditAction
  readonly actor: string
  readonly repository: string | null
  readonly target: string | null
  readonly detail: string | null
  readonly ip: string | null
}

const VALID_ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  "dispatch",
  "cancel",
  "rerun",
  "approve",
  "resolve",
  "release",
  "shell",
  "secret_set",
  "secret_delete",
  "oidc_mint",
  "deploy_gate",
])

const MAX_ID_LEN = 128
const MAX_ACTOR_LEN = 256
const MAX_REPO_LEN = 256
const MAX_TARGET_LEN = 256
const MAX_DETAIL_LEN = 1024
const MAX_IP_LEN = 128
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

const CONTROL_AND_NEWLINE = /[\u0000-\u001f\u007f-\u009f]+/g

/** Strips control characters and newlines and caps length so audit rows cannot inject log lines or bloat SQLite. */
const sanitizeText = (value: string, maxLen: number): string =>
  value.replace(CONTROL_AND_NEWLINE, " ").trim().slice(0, maxLen)

const sanitizeOptional = (value: string | undefined, maxLen: number): string | undefined => {
  if (value === undefined) return undefined
  const clean = sanitizeText(value, maxLen)
  return clean.length > 0 ? clean : undefined
}

/** Creates the append-only `control_audit` table, indexes, and UPDATE/DELETE-forbidding triggers. */
export const ensureAuditSchema = (sql: SqlLike): void => {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS control_audit (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      repository TEXT,
      target TEXT,
      detail TEXT,
      ip TEXT
    )`,
  )
  sql.exec("CREATE INDEX IF NOT EXISTS control_audit_at_idx ON control_audit (at DESC)")
  sql.exec("CREATE INDEX IF NOT EXISTS control_audit_repo_at_idx ON control_audit (repository, at DESC)")
  sql.exec("CREATE INDEX IF NOT EXISTS control_audit_action_at_idx ON control_audit (action, at DESC)")
  sql.exec(
    `CREATE TRIGGER IF NOT EXISTS control_audit_no_update
     BEFORE UPDATE ON control_audit
     BEGIN
       SELECT RAISE(ABORT, 'control_audit is append-only');
     END`,
  )
  sql.exec(
    `CREATE TRIGGER IF NOT EXISTS control_audit_no_delete
     BEFORE DELETE ON control_audit
     BEGIN
       SELECT RAISE(ABORT, 'control_audit is append-only');
     END`,
  )
}

/** Sanitizes and appends an operator/workflow audit entry. Returns the stored entry. */
export const recordAudit = (sql: SqlLike, input: AuditEntryInput): AuditEntry => {
  if (!VALID_ACTIONS.has(input.action)) {
    throw new Error(`Invalid audit action: ${String(input.action)}`)
  }
  const id = sanitizeOptional(input.id, MAX_ID_LEN) ?? hex(crypto.getRandomValues(new Uint8Array(12)))
  const at = typeof input.at === "number" && Number.isFinite(input.at) ? Math.floor(input.at) : Date.now()
  const actor = sanitizeText(input.actor, MAX_ACTOR_LEN) || "unknown"
  const repository = sanitizeOptional(input.repository, MAX_REPO_LEN)
  const target = sanitizeOptional(input.target, MAX_TARGET_LEN)
  const detail = sanitizeOptional(input.detail, MAX_DETAIL_LEN)
  const ip = sanitizeOptional(input.ip, MAX_IP_LEN)

  sql.exec(
    `INSERT INTO control_audit (id, at, action, actor, repository, target, detail, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    at,
    input.action,
    actor,
    repository ?? null,
    target ?? null,
    detail ?? null,
    ip ?? null,
  )

  return {
    id,
    at,
    action: input.action,
    actor,
    ...(repository !== undefined ? { repository } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(ip !== undefined ? { ip } : {}),
  }
}

/** Queries audit entries in reverse chronological order with optional filters. */
export const queryAudit = (sql: SqlLike, query: AuditQuery = {}): ReadonlyArray<AuditEntry> => {
  const clauses: string[] = []
  const bindings: unknown[] = []

  if (query.repository !== undefined) {
    clauses.push("repository = ?")
    bindings.push(sanitizeText(query.repository, MAX_REPO_LEN))
  }
  if (query.action !== undefined) {
    if (!VALID_ACTIONS.has(query.action)) return []
    clauses.push("action = ?")
    bindings.push(query.action)
  }
  if (query.since !== undefined && Number.isFinite(query.since)) {
    clauses.push("at >= ?")
    bindings.push(Math.floor(query.since))
  }
  if (query.before !== undefined && Number.isFinite(query.before)) {
    clauses.push("at < ?")
    bindings.push(Math.floor(query.before))
  }

  const rawLimit = query.limit ?? DEFAULT_LIMIT
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(rawLimit))) : DEFAULT_LIMIT
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""

  const rows = sql
    .exec<AuditRow>(
      `SELECT id, at, action, actor, repository, target, detail, ip
       FROM control_audit
       ${where}
       ORDER BY at DESC, id DESC
       LIMIT ?`,
      ...bindings,
      limit,
    )
    .toArray()

  return rows.map((row) => ({
    id: row.id,
    at: row.at,
    action: row.action,
    actor: row.actor,
    ...(row.repository !== null ? { repository: row.repository } : {}),
    ...(row.target !== null ? { target: row.target } : {}),
    ...(row.detail !== null ? { detail: row.detail } : {}),
    ...(row.ip !== null ? { ip: row.ip } : {}),
  }))
}
