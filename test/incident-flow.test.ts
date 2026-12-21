/**
 * End-to-end tests through the real Worker router, Durable Objects (SQLite),
 * WebSockets and Workflow runtime in workerd. Only the LLM is stubbed
 * (AI_MOCK=true in vitest.config.ts); the stub echoes the memory context it was
 * given, so these tests prove the past fix actually reaches the model's prompt.
 */
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { IncidentDetail, IncidentSummary, ServerEvent } from "../src/lib/types";
import { LOGS, REDIS_FIX } from "./fixtures";

const BASE = "http://oncall.test";

async function api<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await exports.default.fetch(`${BASE}${path}`, init);
  return { status: res.status, body: (await res.json()) as T };
}

async function createIncident(title: string): Promise<IncidentSummary> {
  const { status, body } = await api<IncidentSummary>("/api/incidents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  expect(status).toBe(201);
  return body;
}

/** Open the incident WebSocket, send one message, collect events until `done` or `error`. */
async function chat(id: string, content: string): Promise<ServerEvent[]> {
  const res = await exports.default.fetch(`${BASE}/api/incidents/${id}/ws`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const events: ServerEvent[] = [];
  const finished = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for done")), 10_000);
    ws.addEventListener("message", (e) => {
      const event = JSON.parse(e.data as string) as ServerEvent;
      events.push(event);
      if (event.type === "done" || event.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  ws.send(JSON.stringify({ type: "user_message", content }));
  await finished;
  ws.close(1000, "test done");
  return events;
}

const answerOf = (events: ServerEvent[]) =>
  events.filter((e): e is Extract<ServerEvent, { type: "token" }> => e.type === "token").map((e) => e.text).join("");

describe("incident API", () => {
  it("creates, lists and fetches incidents", async () => {
    const created = await createIncident("search-indexer CrashLoopBackOff");
    expect(created).toMatchObject({ title: "search-indexer CrashLoopBackOff", status: "open" });
    expect(created.id).toMatch(/^inc-[a-z0-9]{8}$/);

    const list = await api<IncidentSummary[]>("/api/incidents");
    expect(list.body.map((i) => i.id)).toContain(created.id);

    const detail = await api<IncidentDetail>(`/api/incidents/${created.id}`);
    expect(detail.body).toMatchObject({ id: created.id, messages: [], postmortemStatus: "none" });
  });

  it("validates input", async () => {
    expect((await api("/api/incidents", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await api("/api/incidents/not-an-id")).status).toBe(400);
    expect((await api("/api/incidents/inc-00000000")).status).toBe(404);
    const inc = await createIncident("needs a note");
    expect((await api(`/api/incidents/${inc.id}/resolve`, { method: "POST", body: "{}" })).status).toBe(400);
  });
});

describe("chat over WebSocket", () => {
  it("streams a reply and persists the transcript in SQLite across evictions", async () => {
    const inc = await createIncident("search-indexer OOM");
    const events = await chat(inc.id, LOGS.crashloop);

    expect(events[0]?.type).toBe("user_message");
    expect(events.find((e) => e.type === "memory")).toEqual({ type: "memory", matches: [] });
    expect(events.filter((e) => e.type === "token").length).toBeGreaterThan(1); // actually streamed
    const done = events.at(-1) as Extract<ServerEvent, { type: "done" }>;
    expect(done.type).toBe("done");
    expect(done.message.content).toBe(answerOf(events).trim());

    // Kill the in-memory instance; state must come back from SQLite storage.
    await evictDurableObject(env.INCIDENT.get(env.INCIDENT.idFromName(inc.id)));
    const detail = await api<IncidentDetail>(`/api/incidents/${inc.id}`);
    expect(detail.body.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(detail.body.messages[0]!.content).toBe(LOGS.crashloop);
  });
});

describe("resolve -> postmortem Workflow -> memory recall", () => {
  it("resolving runs the Workflow, and a similar later incident references the earlier fix", async () => {
    // Incident A: Redis pool timeouts in checkout (Node).
    const a = await createIncident("checkout-api Redis timeouts");
    await chat(a.id, LOGS.redisCheckout);

    // Capture every Workflow instance created from here on.
    await using workflows = await introspectWorkflow(env.POSTMORTEM);

    const resolved = await api<IncidentSummary & { workflowId: string }>(`/api/incidents/${a.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ fixNote: REDIS_FIX }),
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({ status: "resolved", fixNote: REDIS_FIX });

    const [instance] = await workflows.get();
    expect(instance).toBeDefined();
    await instance!.waitForStatus("complete");
    expect(await instance!.getOutput()).toMatchObject({ incidentId: a.id });

    const pm = await api<{ status: string; markdown: string; rootCause: string }>(`/api/incidents/${a.id}/postmortem`);
    expect(pm.body.status).toBe("complete");
    expect(pm.body.markdown).toContain("# Postmortem: checkout-api Redis timeouts");
    expect(pm.body.rootCause).toContain(REDIS_FIX);

    // Resolving twice is rejected.
    const again = await api(`/api/incidents/${a.id}/resolve`, { method: "POST", body: JSON.stringify({ fixNote: "x" }) });
    expect(again.status).toBe(409);

    // Incident B: same failure mode, different stack (Java / Jedis).
    const b = await createIncident("cart-service 503s");
    const events = await chat(b.id, LOGS.redisCart);

    const memory = events.find((e) => e.type === "memory") as Extract<ServerEvent, { type: "memory" }>;
    expect(memory.matches).toHaveLength(1);
    expect(memory.matches[0]).toMatchObject({ id: a.id, title: "checkout-api Redis timeouts", fixNote: REDIS_FIX });
    expect(memory.matches[0]!.shared).toEqual(expect.arrayContaining(["db:redis", "db:pool-exhausted"]));

    // The (stubbed) model saw the memory context, including title and fix.
    expect(answerOf(events)).toContain(`This looks like checkout-api Redis timeouts from`);
    expect(answerOf(events)).toContain(REDIS_FIX);

    // The recall is persisted with the answer, so the UI can show it after a refresh.
    const detailB = await api<IncidentDetail>(`/api/incidents/${b.id}`);
    expect(detailB.body.messages[1]!.memory?.[0]?.id).toBe(a.id);

    // An unrelated incident does NOT pull in the Redis fix.
    const c = await createIncident("partner TLS failures");
    const unrelated = await chat(c.id, LOGS.tls);
    expect(unrelated.find((e) => e.type === "memory")).toEqual({ type: "memory", matches: [] });
  });

  it("uses the generated root cause from a mocked generate step", async () => {
    const inc = await createIncident("orders-api deploy failed");
    await chat(inc.id, LOGS.imagepull);

    await using workflows = await introspectWorkflow(env.POSTMORTEM);
    await workflows.modifyAll(async (m) => {
      await m.mockStepResult(
        { name: "generate" },
        "# Postmortem: orders-api deploy failed\n**Root cause (one line):** Image v2.14.0 was never pushed to GHCR.\n## Summary\n...",
      );
    });

    await api(`/api/incidents/${inc.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ fixNote: "Re-ran the release pipeline push step" }),
    });
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");

    const detail = await api<IncidentDetail>(`/api/incidents/${inc.id}`);
    expect(detail.body.rootCause).toBe("Image v2.14.0 was never pushed to GHCR.");
    expect(detail.body.postmortemStatus).toBe("complete");
  });
});
