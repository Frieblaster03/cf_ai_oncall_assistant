/**
 * IncidentIndex: a single, global SQLite-backed Durable Object (addressed by the
 * fixed name "global"). It is the cross-incident memory:
 *
 *   - registry of every incident (powers the sidebar)
 *   - accumulated error signature per incident
 *   - fix note + one-line root cause once resolved
 *
 * Each IncidentRoom pushes signatures here and asks it for similar resolved
 * incidents before calling the model. Called exclusively over DO RPC.
 *
 * Scale note: one global object is plenty for a team's incident volume (a DO
 * handles ~1k req/s and the similarity scan is over resolved incidents only).
 * For org-wide scale you'd move recall to Vectorize; see README.
 */
import { DurableObject } from "cloudflare:workers";
import { isMatch, mergeTokens, similarity } from "../lib/signatures";
import type { IncidentSummary, MemoryMatch } from "../lib/types";

type Row = {
  id: string;
  title: string;
  status: "open" | "resolved";
  created_at: number;
  resolved_at: number | null;
  fix_note: string | null;
  root_cause: string | null;
  tokens: string;
};

function toSummary(r: Row): IncidentSummary {
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    fixNote: r.fix_note,
    rootCause: r.root_cause,
  };
}

export class IncidentIndex extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Schema creation is idempotent and synchronous; no blockConcurrencyWhile needed.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS incidents (
        id          TEXT PRIMARY KEY,
        title       TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'open',
        created_at  INTEGER NOT NULL,
        resolved_at INTEGER,
        fix_note    TEXT,
        root_cause  TEXT,
        tokens      TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_incidents_created ON incidents(created_at DESC);
    `);
  }

  register(id: string, title: string, createdAt: number): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO incidents (id, title, created_at) VALUES (?, ?, ?)",
      id,
      title,
      createdAt,
    );
  }

  list(limit = 100): IncidentSummary[] {
    return this.sql
      .exec<Row>("SELECT * FROM incidents ORDER BY created_at DESC LIMIT ?", limit)
      .toArray()
      .map(toSummary);
  }

  get(id: string): IncidentSummary | null {
    const row = this.sql.exec<Row>("SELECT * FROM incidents WHERE id = ?", id).toArray()[0];
    return row ? toSummary(row) : null;
  }

  /** Union new signature tokens into the incident's stored signature. */
  addSignature(id: string, tokens: string[]): void {
    const row = this.sql.exec<{ tokens: string }>("SELECT tokens FROM incidents WHERE id = ?", id).toArray()[0];
    if (!row) return;
    const merged = mergeTokens(JSON.parse(row.tokens) as string[], tokens);
    this.sql.exec("UPDATE incidents SET tokens = ? WHERE id = ?", JSON.stringify(merged), id);
  }

  /**
   * Find resolved incidents whose signature overlaps the given tokens.
   * Only resolved incidents are candidates: an open incident has no fix to share.
   */
  findSimilar(tokens: string[], excludeId: string, limit = 3): MemoryMatch[] {
    const rows = this.sql
      .exec<Row>("SELECT * FROM incidents WHERE status = 'resolved' AND id != ?", excludeId)
      .toArray();
    return rows
      .map((r) => ({ r, sim: similarity(tokens, JSON.parse(r.tokens) as string[]) }))
      .filter(({ sim }) => isMatch(sim))
      .sort((a, b) => b.sim.score - a.sim.score || (b.r.resolved_at ?? 0) - (a.r.resolved_at ?? 0))
      .slice(0, limit)
      .map(({ r, sim }) => ({
        id: r.id,
        title: r.title,
        resolvedAt: r.resolved_at ?? r.created_at,
        fixNote: r.fix_note ?? "",
        rootCause: r.root_cause,
        score: Math.round(sim.score * 100) / 100,
        shared: sim.shared,
      }));
  }

  markResolved(id: string, resolvedAt: number, fixNote: string): void {
    this.sql.exec(
      "UPDATE incidents SET status = 'resolved', resolved_at = ?, fix_note = ? WHERE id = ?",
      resolvedAt,
      fixNote,
      id,
    );
  }

  setRootCause(id: string, rootCause: string | null): void {
    this.sql.exec("UPDATE incidents SET root_cause = ? WHERE id = ?", rootCause, id);
  }
}
