/** Failure-mode tests for @cf-ci/server control-plane audit log helpers.
 *
 *  Each test guards a silent, destructive defect against a real SQLite engine:
 *  - control characters or newlines in operator input forging extra log lines;
 *  - unbounded strings bloating DO SQLite;
 *  - UPDATE or DELETE succeeding on the audit log instead of being aborted by triggers;
 *  - filter queries returning wrong repositories, actions, time ranges, or unbounded rows.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { ensureAuditSchema, queryAudit, recordAudit, type SqlLike } from "../src/audit.ts"

const openMemorySql = (): { readonly db: DatabaseSync; readonly sql: SqlLike } => {
  const db = new DatabaseSync(":memory:")
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query)
      const params = bindings as SQLInputValue[]
      const rows = stmt.columns().length > 0 ? (stmt.all(...params) as T[]) : (stmt.run(...params), [] as T[])
      return { toArray: () => rows }
    },
  }
  return { db, sql }
}

describe("audit", () => {
  it("creates an append-only schema where UPDATE and DELETE are forbidden by triggers", () => {
    const { db, sql } = openMemorySql()
    ensureAuditSchema(sql)
    ensureAuditSchema(sql) // idempotent

    const entry = recordAudit(sql, {
      id: "evt-1",
      at: 1_700_000_000_000,
      action: "dispatch",
      actor: "alice",
      repository: "acme/widgets",
      target: "deploy",
      detail: "manual trigger",
      ip: "203.0.113.10",
    })
    expect(entry.id).toBe("evt-1")

    expect(() => db.exec("UPDATE control_audit SET actor = 'mallory' WHERE id = 'evt-1'")).toThrow(
      /append-only/,
    )
    expect(() => db.exec("DELETE FROM control_audit WHERE id = 'evt-1'")).toThrow(/append-only/)
    expect(queryAudit(sql)).toHaveLength(1)
  })

  it("sanitizes control characters and bounds field lengths", () => {
    const { sql } = openMemorySql()
    ensureAuditSchema(sql)

    const longDetail = "x".repeat(2000)
    const entry = recordAudit(sql, {
      at: 1_700_000_000_000,
      action: "secret_set",
      actor: "alice\r\nFAKE_LOG\t\u0000",
      repository: "acme/widgets\n",
      target: "NPM_TOKEN\u001b[31m",
      detail: longDetail,
      ip: "127.0.0.1\n",
    })

    expect(entry.actor).toBe("alice FAKE_LOG")
    expect(entry.repository).toBe("acme/widgets")
    expect(entry.target).toBe("NPM_TOKEN [31m")
    expect(entry.detail?.length).toBe(1024)
    expect(entry.ip).toBe("127.0.0.1")

    const [stored] = queryAudit(sql)
    expect(stored).toEqual(entry)
  })

  it("filters by repository, action, since/before, and clamps limit", () => {
    const { sql } = openMemorySql()
    ensureAuditSchema(sql)

    recordAudit(sql, { id: "a1", at: 100, action: "dispatch", actor: "alice", repository: "acme/one" })
    recordAudit(sql, { id: "a2", at: 200, action: "approve", actor: "bob", repository: "acme/one" })
    recordAudit(sql, { id: "a3", at: 300, action: "approve", actor: "carol", repository: "acme/two" })
    recordAudit(sql, { id: "a4", at: 400, action: "cancel", actor: "dave", repository: "acme/one" })

    expect(queryAudit(sql, { repository: "acme/one" }).map((e) => e.id)).toEqual(["a4", "a2", "a1"])
    expect(queryAudit(sql, { action: "approve" }).map((e) => e.id)).toEqual(["a3", "a2"])
    expect(queryAudit(sql, { since: 200, before: 400 }).map((e) => e.id)).toEqual(["a3", "a2"])
    expect(queryAudit(sql, { limit: 2 }).map((e) => e.id)).toEqual(["a4", "a3"])
    expect(queryAudit(sql, { limit: 0 }).map((e) => e.id)).toEqual(["a4"])
  })
})
