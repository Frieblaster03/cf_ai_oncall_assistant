/**
 * Worker entrypoint: a small JSON API + WebSocket router.
 * Static UI files in ./public are served by the assets layer before this runs;
 * only /api/* reaches this code (see `run_worker_first` in wrangler.jsonc).
 *
 *   GET  /api/incidents                 list incidents (sidebar)        -> IncidentIndex
 *   POST /api/incidents                 create { title }                -> IncidentRoom.init + IncidentIndex.register
 *   GET  /api/incidents/:id             transcript, status, postmortem  -> IncidentRoom
 *   GET  /api/incidents/:id/ws          WebSocket chat                  -> IncidentRoom.fetch
 *   POST /api/incidents/:id/resolve     { fixNote } -> starts Workflow  -> IncidentRoom.resolve
 *   GET  /api/incidents/:id/postmortem  postmortem + Workflow status
 */
import type { IncidentSummary } from "./lib/types";

export { IncidentRoom } from "./durable-objects/IncidentRoom";
export { IncidentIndex } from "./durable-objects/IncidentIndex";
export { PostmortemWorkflow } from "./workflows/PostmortemWorkflow";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (message: string, status: number) => json({ error: message }, status);

/** Incident ids are minted here; restrict to a safe charset since they become DO names and Workflow ids. */
const ID_PATTERN = /^inc-[a-z0-9]{8}$/;

function newIncidentId(): string {
  return `inc-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

function indexStub(env: Env) {
  return env.INDEX.get(env.INDEX.idFromName("global"));
}

function roomStub(env: Env, id: string) {
  return env.INCIDENT.get(env.INCIDENT.idFromName(id));
}

async function readJson<T>(request: Request): Promise<Partial<T>> {
  try {
    return (await request.json()) as Partial<T>;
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["api", "incidents", id?, action?]

    if (parts[0] !== "api") return env.ASSETS.fetch(request); // defensive; assets normally win
    if (parts[1] !== "incidents") return error("Not found", 404);

    try {
      // /api/incidents
      if (parts.length === 2) {
        if (request.method === "GET") return json(await indexStub(env).list());
        if (request.method === "POST") {
          const body = await readJson<{ title: string }>(request);
          const title = (body.title ?? "").toString().trim().slice(0, 120);
          if (!title) return error("title is required", 400);

          const id = newIncidentId();
          const createdAt = Date.now();
          const summary: IncidentSummary = await roomStub(env, id).init(id, title, createdAt);
          await indexStub(env).register(id, title, createdAt);
          return json(summary, 201);
        }
        return error("Method not allowed", 405);
      }

      // /api/incidents/:id[/action]
      const id = parts[2]!;
      if (!ID_PATTERN.test(id)) return error("Invalid incident id", 400);
      const room = roomStub(env, id);
      const action = parts[3];

      // WebSocket upgrades are forwarded to the Durable Object as-is.
      if (action === "ws") return room.fetch(request);

      if (!(await room.exists())) return error("Incident not found", 404);

      if (!action && request.method === "GET") return json(await room.getDetail());

      if (action === "resolve" && request.method === "POST") {
        const body = await readJson<{ fixNote: string }>(request);
        const fixNote = (body.fixNote ?? "").toString().trim().slice(0, 2000);
        if (!fixNote) return error("fixNote is required", 400);
        const result = await room.resolve(fixNote);
        return result.ok ? json(result.incident) : error(result.error, 409);
      }

      if (action === "postmortem" && request.method === "GET") {
        const detail = await room.getDetail();
        return json({ status: detail.postmortemStatus, markdown: detail.postmortem, rootCause: detail.rootCause });
      }

      return error("Not found", 404);
    } catch (err) {
      console.error("request failed", err);
      return error("Internal error", 500);
    }
  },
} satisfies ExportedHandler<Env>;
