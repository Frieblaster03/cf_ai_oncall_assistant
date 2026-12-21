# cf_ai_oncall_assistant

[![CI](https://github.com/Frieblaster03/cf_ai_oncall_assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/Frieblaster03/cf_ai_oncall_assistant/actions/workflows/ci.yml)

**Live demo:** https://cf-ai-oncall-assistant.sharshil574.workers.dev

A DevOps on-call copilot that runs entirely on Cloudflare. You open an incident and paste errors, logs, stack traces, or `kubectl`/`helm` output. **Llama 3.3 on Workers AI** streams back the likely cause and the next debugging commands. Each incident lives in its own **SQLite-backed Durable Object**. When you resolve one with a note on the fix, a **Cloudflare Workflow** writes the postmortem, and the fix becomes memory. The next time a similar failure shows up, even in a different service or language, the assistant recalls it: *"This looks like checkout-api Redis timeouts from Dec 3, which was fixed by raising the pool size."*

One Worker serves the API, the WebSockets, and the static chat UI: one deploy, one URL. It works on the Workers Free plan.

![flow](https://img.shields.io/badge/Workers_AI-Llama_3.3-f6821f) ![DO](https://img.shields.io/badge/Durable_Objects-SQLite-f6821f) ![WF](https://img.shields.io/badge/Workflows-postmortem-f6821f)

---

## How the four required components are used

| Requirement | Where | What it does |
|---|---|---|
| **1. LLM:** Llama 3.3 (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) via the `AI` binding | `src/lib/llm.ts`, `src/prompts.ts` | **Streaming** triage answers (SSE parsed into tokens and pushed over the WebSocket), and **non-streaming** postmortem generation inside the Workflow. No API keys: the binding authenticates with the account. |
| **2. Coordination:** Durable Objects + Workflow | `src/durable-objects/IncidentRoom.ts`, `src/durable-objects/IncidentIndex.ts`, `src/workflows/PostmortemWorkflow.ts` | **One `IncidentRoom` per incident** (`idFromName(incidentId)`) serializes every message for that incident, owns its WebSockets (Hibernation API), and fans tokens out to every connected responder. A single global **`IncidentIndex`** holds cross-incident memory. **`PostmortemWorkflow`** runs on resolve as durable, checkpointed steps: `load-transcript → generate (retried 3x, exponential backoff) → save`. |
| **3. User input:** chat web UI | `public/` | Vanilla JS, no build step, served as **static assets** by the same Worker. Sidebar of past incidents, streaming chat, recalled-incident cards, resolve dialog, and a live postmortem panel. Deep links via `/#inc-xxxxxxxx`. |
| **4. Memory/state:** SQLite-backed DO storage | `ctx.storage.sql` in both DOs | `IncidentRoom`: the `incident` row (status, fix, postmortem) and the `messages` transcript, including which past incidents were recalled for each answer. `IncidentIndex`: registry, accumulated **error signature** per incident, fix note, and the one-line root cause parsed from the postmortem. History survives refreshes and DO evictions (covered by a test). |

### How "memory" works

1. Every pasted message is reduced to an **error signature** (`src/lib/signatures.ts`):
   - **Known signals** (weight 3): canonical labels such as `db:redis`, `db:pool-exhausted`, `k8s:crashloop`, `k8s:oomkilled`, `tls:cert`, `net:timeout`. Ioredis "Command timed out" and Jedis "Could not get a resource from the pool" both map to `db:redis` + `db:pool-exhausted` + `net:timeout`.
   - **Generic tokens** (weight 1): identifiers from error-looking lines, such as exception class names and components, with timestamps, IPs, hex ids, pod-hash suffixes and numbers stripped.
2. The incident's signature accumulates in both its own DO and the global `IncidentIndex`.
3. Before each model call, `IncidentIndex.findSimilar()` scores **resolved** incidents with a weighted overlap coefficient. Signals are split into *symptoms* (CrashLoopBackOff, timeout, 5xx: they say something is wrong) and *causes* (OOMKilled, ImagePullBackOff, quota exceeded, missing ConfigMap, Redis + pool exhaustion, and so on). A match needs either **2+ shared signals with a score of at least 0.3**, or **1 shared cause with a score of at least 0.4**. A lone "timeout" or "CrashLoopBackOff" never matches. The rule is tuned against `sample-logs/` and against realistic `kubectl` output for 11 Kubernetes failure scenarios (`test/k8s-fixtures.ts`). Tests assert that each scenario matches itself in a different app and **never** matches another scenario: for example, a container OOM kill (exit 137) and a Node heap exhaustion (exit 134) stay apart because they need different fixes.
4. Matches go into the prompt as a `PAST INCIDENTS` block (title, date, shared signals, root cause, fix). The system prompt tells the model to open with *"This looks like `<title>` from `<date>`, which was fixed by `<fix>`"* when one clearly applies. The UI shows the recalled incidents as cards above the answer.

The scoring is deterministic and dependency-free on purpose: you can explain it in an incident review, test it, and run it inside a DO for free. See [Next steps](#next-steps) for the embeddings upgrade.

---

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI["Chat UI<br/>(public/ static assets)"]
    end

    subgraph Worker["Worker: cf-ai-oncall-assistant (single deploy)"]
        R["Router<br/>src/index.ts<br/>/api/*"]
        A[("Static assets<br/>index.html · app.js · styles.css")]
    end

    subgraph DOs["Durable Objects (SQLite)"]
        IR1["IncidentRoom<br/>inc-1a2b3c4d<br/>transcript · status · postmortem<br/>WebSockets (hibernation)"]
        IR2["IncidentRoom<br/>inc-…"]
        IX["IncidentIndex (global)<br/>registry · signatures · fixes"]
    end

    WF["PostmortemWorkflow<br/>load-transcript → generate → save"]
    AI["Workers AI<br/>Llama 3.3 70B fp8-fast"]

    UI -- "GET /" --> A
    UI -- "REST: list / create / resolve" --> R
    UI <== "WebSocket /api/incidents/:id/ws<br/>tokens streamed" ==> IR1
    R --> IR1 & IR2
    R -- "list()" --> IX
    IR1 -- "addSignature() · findSimilar()" --> IX
    IR1 -- "stream: true" --> AI
    IR1 -- "resolve() → POSTMORTEM.create()" --> WF
    WF -- "getTranscript() · savePostmortem()" --> IR1
    WF -- "generate" --> AI
    IR1 -- "markResolved() · setRootCause()" --> IX
```

**One chat turn:** browser → WebSocket → `IncidentRoom.webSocketMessage` → persist the message → extract the signature → `IncidentIndex.addSignature` + `findSimilar` → broadcast a `memory` event → `AI.run(..., { stream: true })` → broadcast `token` events → persist the answer → broadcast `done`.

**Resolve:** `POST /api/incidents/:id/resolve {fixNote}` → `IncidentRoom.resolve` → mark resolved locally and in the index → `env.POSTMORTEM.create({ id, params: { incidentId } })` → the Workflow calls back into the DO over RPC → the DO broadcasts `postmortem` and `status` to open tabs.

### Repo layout

```
src/
  index.ts                        Worker router (/api/*) + class exports
  prompts.ts                      ALL system prompts + prompt builders (mirrored in PROMPTS.md)
  durable-objects/IncidentRoom.ts per-incident DO: SQLite transcript, WebSockets, LLM streaming
  durable-objects/IncidentIndex.ts global DO: registry, signatures, similarity recall
  workflows/PostmortemWorkflow.ts durable postmortem generation
  lib/llm.ts                      Workers AI wrapper, SSE parser, deterministic offline stub
  lib/signatures.ts               error-signature extraction + similarity scoring
  lib/types.ts                    shared types incl. the WebSocket event protocol
public/                           chat UI (static assets)
test/                             Vitest suites (run inside workerd)
sample-logs/                      realistic fake incidents
scripts/memory-demo.mjs           manual end-to-end memory check
k8s-lab/                          Kubernetes failure lab: 11 break → diagnose → fix → recall scenarios
docs/sample-lab-report.md         lab run against the real Llama 3.3
.github/workflows/ci.yml          CI: tests + the lab on a kind cluster
wrangler.jsonc                    AI, Durable Object, Workflow, assets bindings
```

---

## Setup from scratch

Prerequisites: Node.js 22+ and npm.

1. **Create a Cloudflare account** at <https://dash.cloudflare.com/sign-up> (the Free plan is enough). Workers AI, SQLite-backed Durable Objects, and Workflows are all available on Workers Free.
2. **Install dependencies:**
   ```bash
   git clone <your-fork-url> cf_ai_oncall_assistant && cd cf_ai_oncall_assistant
   npm install
   ```
3. **Log in with Wrangler** (opens a browser for OAuth):
   ```bash
   npx wrangler login
   npx wrangler whoami   # confirm the account
   ```
   In CI, set `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`) instead.
4. *(Optional)* Regenerate binding types after editing `wrangler.jsonc`:
   ```bash
   npm run cf-typegen    # wrangler types --strict-vars=false  ->  worker-configuration.d.ts
   ```

## Run locally

```bash
npx wrangler dev          # http://localhost:8787
```

Durable Objects, SQLite, Workflows, and static assets all run locally in `workerd`, with state persisted under `.wrangler/state`. **Workers AI is a remote-only binding** (marked `"remote": true` in the config), so `wrangler dev` calls the real Llama 3.3 on your account. That requires `wrangler login` and counts against the daily free Workers AI allocation.

**Offline mode** (no account, no network; deterministic stub model that echoes the recalled memory):

```bash
npm run dev:offline       # wrangler dev --local --var AI_MOCK:true
```

### Manual test: prove memory works

With a dev server running (either mode), in a second terminal:

```bash
npm run demo:memory                                   # against http://localhost:8787
npm run demo:memory -- https://<your-worker>.workers.dev   # or against a deployment
```

The script (`scripts/memory-demo.mjs`):
1. Opens incident A, pastes `sample-logs/01-redis-timeout-checkout.log` (Node/ioredis), and streams the answer.
2. Resolves A with the fix *"Raised the ioredis connection pool size from 10 to 50 and set commandTimeout to 2s"*, then waits for the Workflow's postmortem.
3. Opens incident B, pastes `sample-logs/02-redis-timeout-cart.log` (Java/Jedis, a different service with the same failure mode).
4. Prints **PASS/FAIL** for two checks: the `memory` event recalled A, and the model's answer references the earlier fix. It exits non-zero on failure.

To do the same by hand in the UI:
1. Open an incident called "checkout-api Redis timeouts", paste `01-redis-timeout-checkout.log`, and send.
2. Click **Mark resolved** and enter the fix note. The postmortem panel shows "generating via Workflow…", then fills in.
3. Open "cart-service 503s", paste `02-redis-timeout-cart.log`, and send. A yellow **Recalled:** card appears above the answer, and the answer's first line references the checkout incident and its fix.
4. Paste `06-tls-cert-expired.log` into a third incident. Nothing is recalled, which is the negative control.
5. Refresh the page. The sidebar, transcripts, recall cards, and postmortem are all still there.

## Tests

```bash
npm test          # vitest run
npm run typecheck # tsc on src + tests
```

Tests run **inside workerd** with the real Durable Object, SQLite, WebSocket and Workflow runtimes, via Cloudflare's Vitest integration. Only the LLM is stubbed: `AI_MOCK=true` is set in `vitest.config.ts`, and `remoteBindings: false` means tests need no login or network. The stub echoes the memory context it received, so the tests prove the past fix actually reaches the model's input.

| Suite | Covers |
|---|---|
| `test/signatures.test.ts` | signal extraction on every sample log; noise stripping; the two Redis incidents match; **every unrelated pair does not** |
| `test/prompts-llm.test.ts` | memory block injection (title, "Dec 3", fix); truncation of huge pastes; root-cause parsing; SSE parser across chunk boundaries, both response shapes, `[DONE]` |
| `test/incident-flow.test.ts` | REST validation; WebSocket streaming; **transcript survives `evictDurableObject`**; resolve → **Workflow runs to `complete`** (`introspectWorkflow`) → postmortem saved; second similar incident recalls the first and the answer cites its fix; recall persisted per message; unrelated incident recalls nothing; `mockStepResult` on the `generate` step |

### How it's tested

Testing happens at three levels, and the first two run automatically on every push in [GitHub Actions](https://github.com/Frieblaster03/cf_ai_oncall_assistant/actions/workflows/ci.yml):

1. **Unit + integration tests** (`npm test`, the job above). These run inside workerd against real Durable Objects, SQLite, WebSockets and Workflows.
2. **Kubernetes failure lab** ([`k8s-lab/`](./k8s-lab)). CI creates a real [kind](https://kind.sigs.k8s.io/) cluster and starts the app (offline model), then runs **11 scenarios**: CrashLoopBackOff from a missing env var, ImagePullBackOff, OOMKilled, Node heap OOM, Pending, a failing readiness probe, a missing ConfigMap, a Redis outage, a failing Job, a client pod's crashed sidecar debugged from a jumphost pod, and a rollout stuck on the old version by a ResourceQuota. For each scenario it:
   - breaks a real workload and collects the real `kubectl` evidence;
   - sends the evidence to the assistant, then **applies the fix and verifies the workload is healthy**, and resolves the incident;
   - breaks the same thing in a *different* app and checks that the assistant **recalls the first fix**.

   The job fails if any recall misses. Each run's page shows a results table, and the full report (evidence and answers) is downloadable as the `k8s-lab-report` artifact.
3. **Real-model runs** (manual: `npm run lab` against `wrangler dev`). [`docs/sample-lab-report.md`](./docs/sample-lab-report.md) is one of these: Llama 3.3 diagnoses the crash from raw `kubectl describe` output, and in round 2 it leads with the earlier fix.

**Run the lab yourself:** install Docker, kind and kubectl, run `kind create cluster --name lab`, then `npm run dev:offline` in one terminal and `npm run lab` in another. For real Llama answers, use `npx wrangler dev` (after `wrangler login`) in place of `dev:offline`. Details: [`k8s-lab/README.md`](./k8s-lab/README.md).

> **Note on the test package:** `@cloudflare/vitest-pool-workers` has been renamed to **`@cloudflare/vitest-plugin`**. npm marks the old name deprecated, and it only supports Vitest 4. This repo uses the successor (`cloudflareTest()` plugin, Vitest 5). The `cloudflare:test` APIs (`runInDurableObject`, `evictDurableObject`, `introspectWorkflow`, ...) are the same.

## Deploy

```bash
npx wrangler deploy
```

This uploads the Worker and the `public/` assets, creates both Durable Object classes (migration `v1`, `new_sqlite_classes`), and registers `postmortem-workflow`. Wrangler prints the `*.workers.dev` URL. Then:

```bash
npx wrangler tail                                  # live logs
npx wrangler workflows instances list postmortem-workflow
npm run demo:memory -- https://cf-ai-oncall-assistant.<subdomain>.workers.dev
```

---

## API

| Method | Path | Body | Notes |
|---|---|---|---|
| `GET` | `/api/incidents` | | newest first |
| `POST` | `/api/incidents` | `{ "title": "..." }` | `201` + summary; id format `inc-xxxxxxxx` |
| `GET` | `/api/incidents/:id` | | transcript, status, postmortem |
| `GET` | `/api/incidents/:id/ws` | | WebSocket. Send `{type:"user_message",content}`. Receive `user_message`, `memory`, `token`, `done`, `error`, `status`, `postmortem` (see `src/lib/types.ts`) |
| `POST` | `/api/incidents/:id/resolve` | `{ "fixNote": "..." }` | starts the Workflow; `409` if already resolved |
| `GET` | `/api/incidents/:id/postmortem` | | `{ status, markdown, rootCause }` |

## Design notes

- **Why a DO per incident:** a single-threaded owner per incident gives ordered transcripts with no locking, a natural place for the WebSockets so several responders watch one stream, and per-incident storage isolation. Hibernation keeps idle incidents at zero duration cost.
- **Why a separate global index DO:** recall is a cross-incident query, and a per-incident DO can't scan its siblings. One `IncidentIndex` comfortably handles a team's incident volume.
- **Why a Workflow for postmortems:** generation is slow, failure-prone, and must not block the resolve request. Steps are checkpointed, so a flaky model call retries only `generate`. If retries run out, a `mark-failed` step surfaces the failure in the UI instead of leaving it spinning.
- **Expected errors are returned, not thrown, across RPC** (`resolve()` returns `{ ok, error }`), so a normal 409 doesn't get logged as an uncaught DO exception.
- **Prompt budget:** fp8-fast has about a 24k-token context. The prompt keeps the last 12 messages and clips each to 12k characters (head and tail, since the first error and the latest state matter most). Inputs over 100k characters are rejected.
- **Free plan:** Workers Free has a 10 ms CPU limit per invocation. LLM streaming is I/O wait, and the signature and similarity work is small string processing. The Workflow retains instance state for 3 days on Free.

## Next steps

- **Semantic recall:** embed each resolved incident with `@cf/baai/bge-*` and store it in Vectorize, keeping the signature score as a re-ranker and explanation.
- **Auth:** put the Worker behind Cloudflare Access; the incident registry is shared by design.
- **Integrations:** a PagerDuty/Opsgenie webhook that opens incidents automatically, and a Slack summary on resolve (one more Workflow step).
- **Tool use:** let the model request read-only `kubectl` output through a safe, allowlisted runner instead of only suggesting commands.
