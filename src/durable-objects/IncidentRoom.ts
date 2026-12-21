/**
 * IncidentRoom: one SQLite-backed Durable Object per incident.
 *
 * Owns the incident's state (title, status, transcript, postmortem) and every
 * WebSocket connected to it, so multiple responders watching the same incident
 * see the same stream. Per user message it:
 *
 *   1. persists the message                          (SQLite, this DO)
 *   2. extracts an error signature and pushes it     (IncidentIndex)
 *   3. recalls similar resolved incidents            (IncidentIndex)
 *   4. streams Llama 3.3's answer to all sockets     (Workers AI)
 *   5. persists the answer                           (SQLite, this DO)
 *
 * Resolving the incident starts the PostmortemWorkflow, which calls back into
 * this object (getTranscript / savePostmortem) over RPC.
 *
 * Uses the WebSocket Hibernation API (ctx.acceptWebSocket) so idle incidents
 * cost nothing while browsers stay connected.
 */
import { DurableObject } from "cloudflare:workers";
import { streamChat } from "../lib/llm";
import { extractSignature, mergeTokens, toTokens } from "../lib/signatures";
import type {
  ChatMessage,
  ClientEvent,
  IncidentDetail,
  IncidentSummary,
  MemoryMatch,
  ServerEvent,
} from "../lib/types";
import { buildTriageMessages } from "../prompts";

type IncidentRow = {
  id: string;
  title: string;
  status: "open" | "resolved";
  created_at: number;
  resolved_at: number | null;
  fix_note: string | null;
  root_cause: string | null;
  postmortem: string | null;
  postmortem_status: IncidentDetail["postmortemStatus"];
  workflow_id: string | null;
  tokens: string;
};

type MessageRow = {
  id: number;
  role: "user" | "assistant";
  content: string;
  created_at: number;
  memory: string | null;
};

export type ResolveResult =
  | { ok: true; incident: IncidentSummary & { workflowId: string } }
  | { ok: false; error: string };

/** Hard cap on a single pasted message (bytes of logs). Larger pastes are rejected. */
const MAX_INPUT_CHARS = 100_000;

export class IncidentRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  /** In-memory only: true while a model response is streaming. */
  private generating = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Keep constructor work minimal (it runs on every wake from hibernation).
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS incident (
        id                TEXT PRIMARY KEY,
        title             TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'open',
        created_at        INTEGER NOT NULL,
        resolved_at       INTEGER,
        fix_note          TEXT,
        root_cause        TEXT,
        postmortem        TEXT,
        postmortem_status TEXT NOT NULL DEFAULT 'none',
        workflow_id       TEXT,
        tokens            TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        role       TEXT NOT NULL,
        content    TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        memory     TEXT -- JSON MemoryMatch[] recalled for this assistant message
      );
    `);
  }

  // ---------------------------------------------------------------- RPC API

  /** Called once by the Worker right after the incident id is minted. */
  init(id: string, title: string, createdAt: number): IncidentSummary {
    this.sql.exec(
      "INSERT OR IGNORE INTO incident (id, title, created_at) VALUES (?, ?, ?)",
      id,
      title,
      createdAt,
    );
    return this.summary();
  }

  exists(): boolean {
    return this.row() !== null;
  }

  getDetail(): IncidentDetail {
    const row = this.requireRow();
    return {
      ...this.summary(),
      messages: this.messages(),
      postmortem: row.postmortem,
      postmortemStatus: row.postmortem_status,
    };
  }

  /** Used by the postmortem Workflow. */
  getTranscript(): { title: string; fixNote: string; messages: ChatMessage[] } {
    const row = this.requireRow();
    return { title: row.title, fixNote: row.fix_note ?? "", messages: this.messages() };
  }

  /**
   * Mark the incident resolved, record the fix in the global index (so future
   * incidents can recall it), and kick off the postmortem Workflow.
   */
  async resolve(fixNote: string): Promise<ResolveResult> {
    const row = this.requireRow();
    // Expected failures are returned, not thrown: thrown errors cross RPC as exceptions
    // and get logged as uncaught in the DO even when the caller handles them.
    if (row.status === "resolved") return { ok: false, error: "Incident is already resolved" };
    const note = fixNote.trim();
    if (!note) return { ok: false, error: "A fix note is required to resolve an incident" };

    const resolvedAt = Date.now();
    // Workflow instance ids must be unique per workflow; allow [A-Za-z0-9_-].
    const workflowId = `${row.id}-${resolvedAt}`;
    this.sql.exec(
      `UPDATE incident SET status = 'resolved', resolved_at = ?, fix_note = ?,
         postmortem_status = 'running', workflow_id = ? WHERE id = ?`,
      resolvedAt,
      note,
      workflowId,
      row.id,
    );

    await this.index().markResolved(row.id, resolvedAt, note);
    await this.env.POSTMORTEM.create({ id: workflowId, params: { incidentId: row.id } });

    this.broadcastStatus();
    return { ok: true, incident: { ...this.summary(), workflowId } };
  }

  /** Called by the Workflow's final step. */
  async savePostmortem(markdown: string, rootCause: string | null): Promise<void> {
    const row = this.requireRow();
    this.sql.exec(
      "UPDATE incident SET postmortem = ?, root_cause = ?, postmortem_status = 'complete' WHERE id = ?",
      markdown,
      rootCause,
      row.id,
    );
    await this.index().setRootCause(row.id, rootCause);
    this.broadcast({ type: "postmortem", markdown });
    this.broadcastStatus();
  }

  /** Called by the Workflow if generation failed after all retries. */
  markPostmortemFailed(): void {
    this.sql.exec("UPDATE incident SET postmortem_status = 'failed'");
    this.broadcastStatus();
  }

  // ----------------------------------------------------------- WebSockets

  /** The Worker forwards `GET /api/incidents/:id/ws` here. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    if (!this.exists()) return new Response("Incident not found", { status: 404 });

    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernation-aware accept: the DO can be evicted while the socket stays open.
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let event: ClientEvent;
    try {
      event = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as ClientEvent;
    } catch {
      return this.send(ws, { type: "error", error: "Invalid JSON" });
    }
    if (event.type === "user_message") {
      await this.handleUserMessage(ws, event.content);
    } else {
      this.send(ws, { type: "error", error: `Unknown event type` });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Complete the closing handshake. Reserved codes can't be sent back.
    const sendable = code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code);
    try {
      if (sendable) ws.close(code, reason);
      else ws.close();
    } catch {
      /* already closed */
    }
  }

  // --------------------------------------------------------------- Core flow

  private async handleUserMessage(ws: WebSocket, content: unknown): Promise<void> {
    const row = this.requireRow();
    if (typeof content !== "string" || !content.trim()) {
      return this.send(ws, { type: "error", error: "Message is empty" });
    }
    if (content.length > MAX_INPUT_CHARS) {
      return this.send(ws, { type: "error", error: `Message too large (max ${MAX_INPUT_CHARS} chars)` });
    }
    if (this.generating) {
      return this.send(ws, { type: "error", error: "Still answering the previous message; try again in a moment" });
    }

    this.generating = true;
    try {
      // 1. Persist and fan out the user message.
      const userMsg = this.insertMessage("user", content);
      this.broadcast({ type: "user_message", message: userMsg });

      // 2. Update this incident's signature (locally and in the global index).
      const tokens = mergeTokens(JSON.parse(row.tokens) as string[], toTokens(extractSignature(content)));
      this.sql.exec("UPDATE incident SET tokens = ? WHERE id = ?", JSON.stringify(tokens), row.id);
      const index = this.index();
      await index.addSignature(row.id, tokens);

      // 3. Recall similar resolved incidents.
      const matches: MemoryMatch[] = await index.findSimilar(tokens, row.id);
      this.broadcast({ type: "memory", matches });

      // 4. Stream the model's answer to every connected socket.
      const prompt = buildTriageMessages(row.title, this.messages(), matches);
      let answer = "";
      for await (const delta of streamChat(this.env, prompt)) {
        answer += delta;
        this.broadcast({ type: "token", text: delta });
      }

      // 5. Persist the full answer.
      const assistantMsg = this.insertMessage("assistant", answer.trim() || "(empty response)", matches);
      this.broadcast({ type: "done", message: assistantMsg });
    } catch (err) {
      console.error("triage failed", err);
      this.broadcast({ type: "error", error: `Model call failed: ${(err as Error).message}` });
    } finally {
      this.generating = false;
    }
  }

  // ----------------------------------------------------------------- Helpers

  private index() {
    return this.env.INDEX.get(this.env.INDEX.idFromName("global"));
  }

  private row(): IncidentRow | null {
    return this.sql.exec<IncidentRow>("SELECT * FROM incident LIMIT 1").toArray()[0] ?? null;
  }

  private requireRow(): IncidentRow {
    const row = this.row();
    if (!row) throw new Error("Incident not initialized");
    return row;
  }

  private summary(): IncidentSummary {
    const r = this.requireRow();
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

  private messages(): ChatMessage[] {
    return this.sql
      .exec<MessageRow>("SELECT * FROM messages ORDER BY id ASC")
      .toArray()
      .map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.created_at,
        ...(m.memory ? { memory: JSON.parse(m.memory) as MemoryMatch[] } : {}),
      }));
  }

  private insertMessage(role: ChatMessage["role"], content: string, memory?: MemoryMatch[]): ChatMessage {
    const createdAt = Date.now();
    const memoryJson = memory && memory.length > 0 ? JSON.stringify(memory) : null;
    const { id } = this.sql
      .exec<{ id: number }>(
        "INSERT INTO messages (role, content, created_at, memory) VALUES (?, ?, ?, ?) RETURNING id",
        role,
        content,
        createdAt,
        memoryJson,
      )
      .one();
    return { id, role, content, createdAt, ...(memoryJson ? { memory } : {}) };
  }

  private send(ws: WebSocket, event: ServerEvent): void {
    try {
      ws.send(JSON.stringify(event));
    } catch {
      /* socket went away mid-stream; ignore */
    }
  }

  private broadcast(event: ServerEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        /* ignore dead sockets */
      }
    }
  }

  private broadcastStatus(): void {
    const row = this.requireRow();
    this.broadcast({ type: "status", incident: this.summary(), postmortemStatus: row.postmortem_status });
  }
}
