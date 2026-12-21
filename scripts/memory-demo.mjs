#!/usr/bin/env node
/**
 * Manual end-to-end memory check against a running instance (local or deployed).
 *
 *   npx wrangler dev                    # terminal 1 (real Llama 3.3; needs `wrangler login`)
 *   npm run demo:memory                 # terminal 2
 *   npm run demo:memory -- https://cf-ai-oncall-assistant.<you>.workers.dev
 *
 * Steps:
 *   1. Opens incident A, pastes sample-logs/01 (Node/ioredis pool timeouts), prints the answer.
 *   2. Resolves A with a fix note -> PostmortemWorkflow runs; waits for the postmortem.
 *   3. Opens incident B, pastes sample-logs/02 (Java/Jedis pool timeouts, different service).
 *   4. PASS if the memory event recalls A *and* the model's answer references the earlier fix.
 *
 * Requires Node 22+ (global WebSocket and fetch).
 */
import { readFile } from "node:fs/promises";

const BASE = (process.argv[2] || "http://localhost:8787").replace(/\/$/, "");
const FIX = "Raised the ioredis connection pool size from 10 to 50 and set commandTimeout to 2s";
const logs = (f) => readFile(new URL(`../sample-logs/${f}`, import.meta.url), "utf8");

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

async function api(path, body) {
  const res = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${json.error || res.status}`);
  return json;
}

/** Send one message over the incident WebSocket; stream tokens to stdout; resolve on `done`. */
function chat(id, content) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/incidents/${id}/ws`);
    let memory = [];
    let answer = "";
    const timer = setTimeout(() => reject(new Error("timed out after 120s")), 120_000);
    ws.onopen = () => ws.send(JSON.stringify({ type: "user_message", content }));
    ws.onerror = (e) => reject(new Error(`WebSocket error: ${e.message || "see server logs"}`));
    ws.onmessage = (e) => {
      const ev = JSON.parse(e.data);
      if (ev.type === "memory") {
        memory = ev.matches;
        console.log(dim(`  memory: ${memory.length ? memory.map((m) => `${m.title} (score ${m.score})`).join(", ") : "no matches"}`));
      }
      if (ev.type === "token") {
        const text = String(ev.text ?? "");
        answer += text;
        process.stdout.write(text);
      }
      if (ev.type === "error") (clearTimeout(timer), ws.close(), reject(new Error(ev.error)));
      if (ev.type === "done") {
        clearTimeout(timer);
        process.stdout.write("\n");
        ws.close();
        resolve({ memory, answer });
      }
    };
  });
}

async function waitForPostmortem(id) {
  for (let i = 0; i < 60; i++) {
    const pm = await api(`/api/incidents/${id}/postmortem`);
    if (pm.status === "complete") return pm;
    if (pm.status === "failed") throw new Error("postmortem workflow failed");
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("postmortem did not complete within 120s");
}

console.log(bold(`\nTarget: ${BASE}\n`));

console.log(bold("1) Incident A: checkout-api Redis timeouts"));
const a = await api("/api/incidents", { title: "checkout-api Redis timeouts (504s)" });
await chat(a.id, await logs("01-redis-timeout-checkout.log"));

console.log(bold(`\n2) Resolving ${a.id} -> PostmortemWorkflow`));
console.log(dim(`  fix note: ${FIX}`));
await api(`/api/incidents/${a.id}/resolve`, { fixNote: FIX });
const pm = await waitForPostmortem(a.id);
console.log(green("  postmortem complete") + dim(` - root cause: ${pm.rootCause ?? "(not parsed)"}`));

console.log(bold("\n3) Incident B: cart-service 503s (different service and stack, same failure mode)"));
const b = await api("/api/incidents", { title: "cart-service 503s" });
const { memory, answer } = await chat(b.id, await logs("02-redis-timeout-cart.log"));

console.log(bold("\n4) Checks"));
const recalled = memory.some((m) => m.id === a.id);
// The model paraphrases, so look for the incident title or the distinctive parts of the fix,
// and require it near the top: the recall should lead the answer, not be buried in it.
const opening = answer.slice(0, 400);
const referenced = /checkout-api|pool size|10 to 50|commandTimeout/i.test(opening);
console.log(`  memory recalled incident A ........ ${recalled ? green("PASS") : red("FAIL")}`);
console.log(`  answer opens with the earlier fix . ${referenced ? green("PASS") : red("FAIL")}`);
console.log(dim(`\n  Open ${BASE}/#${b.id} to see it in the UI.\n`));
process.exit(recalled && referenced ? 0 : 1);
