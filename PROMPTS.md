# PROMPTS.md

This file has two parts:

1. **Prompts used to build this project.** The project was built with an AI coding assistant (Claude). Below are the prompts that steered it, in order. 1.1 is verbatim; the follow-ups are condensed and edited for clarity.
2. **Prompts the app sends to Llama 3.3 at runtime.** These are copied from `src/prompts.ts`, the single source of truth. The `npm test` suite exercises the prompt builders.

---

## Part 1: Build prompts

### 1.1 Main build prompt

```text
Build me a complete, deployable project for a Cloudflare AI app assignment. The app is a DevOps On-Call Assistant.

ASSIGNMENT REQUIREMENTS (must cover all 4):
1. LLM: Llama 3.3 on Workers AI (@cf/meta/llama-3.3-70b-instruct-fp8-fast) via the AI binding, no external API keys
2. Coordination: Durable Objects (one per incident), plus a Cloudflare Workflow that writes a postmortem when an incident is marked resolved
3. User input: a chat web UI
4. Memory/state: SQLite-backed Durable Object storage

HOW IT WORKS:
- User creates an incident and pastes errors, logs, stack traces (e.g. k8s CrashLoopBackOff, failing deploys, timeouts)
- The incident's Durable Object takes the message, looks up similar past incidents (errors seen + what fixed them), sends everything to Llama 3.3, and streams the answer back over a WebSocket
- The model explains the likely cause and suggests next debugging commands
- When a similar error shows up later, it references the past fix (e.g. "looks like the Redis timeout from Dec 3, fixed by raising the pool size")
- User can mark an incident resolved with a note on the fix, which triggers the postmortem Workflow
- Sidebar lists past incidents; history persists across refreshes

HOSTING:
- Single Worker that serves the chat UI as static assets (one deploy, one URL), works on the Cloudflare free plan
- TypeScript, wrangler config with AI, Durable Object, and Workflow bindings

TESTING:
- Works locally with `npx wrangler dev`
- Include automated tests with Vitest + @cloudflare/vitest-pool-workers, runnable with `npm test`
- Include a sample-logs folder with realistic fake errors and a short manual test script that proves memory works (resolve one incident, open a similar one, confirm it references the earlier fix)

DELIVERABLES:
- Repo named cf_ai_oncall_assistant
- README.md: what it is, how each of the 4 components is used, architecture diagram (Mermaid), setup from scratch (Cloudflare account, wrangler login), local run, tests, deploy with `npx wrangler deploy`
- PROMPTS.md: the AI prompts used to build this project, plus the system prompts the app sends to the model
- Clean, commented code a reviewer can follow
- Send me the whole project as a zip

Before writing code, check the current Cloudflare docs (Workers AI, Durable Objects, Workflows, static assets, the Vitest integration) so the APIs and config syntax are up to date. I'm a software engineer in cloud DevOps, so you don't need to explain basics.
```

### 1.2 Real-model validation

```text
Validate the app against the real Llama 3.3 (`wrangler dev` with the remote AI binding),
not just the mock. Run the memory demo end to end and fix whatever real output exposes:
- The streaming parser must handle every token shape Workers AI emits.
- Sample logs must contain only raw output. No comments or instructions that could leak into answers.
- When a past incident matches, the reply's first sentence must name it and its fix:
  "This looks like <title> from <date>, which was fixed by <fix>." Repeat that instruction
  next to the PAST INCIDENTS block, and make the demo fail if the reference isn't in the opening.
```

### 1.3 Test on real infrastructure: Kubernetes failure lab

```text
Hand-written logs aren't enough. Build a Kubernetes failure lab (k8s-lab/) that tests the
assistant against real kubectl output from a local kind cluster named "lab".

Write a runner that, for each scenario:
1. Breaks a real workload and waits for the real failure state.
2. Collects the evidence an engineer would paste: get pods, describe, events, logs --previous.
3. Opens an incident and sends the evidence to the assistant.
4. Applies the real fix, verifies the workload is healthy, and resolves the incident with a fix note.
5. Breaks the same thing in a different app and namespace, and checks that the assistant recalls round 1's fix.
6. Writes a markdown report (evidence, answers, recalls, fixes).

Pin every kubectl call to --context kind-lab so it can never touch another cluster.
Support --only, --skip-recall, --keep, --list.
```

### 1.4 Scenarios modeled on real on-call work

```text
Model the scenarios on failures a cloud DevOps on-call actually sees:
- CrashLoopBackOff from a missing env var after a release
- ImagePullBackOff from a tag that was never pushed
- OOMKilled (container memory limit, exit 137)
- Pending / FailedScheduling from an impossible CPU request
- Readiness probe pointing at a path the app doesn't serve (no endpoints)
- CreateContainerConfigError from a missing ConfigMap
- Redis outage: dependency scaled to zero, worker logging connection refused
- Batch Job failing on 403 AccessDenied until BackoffLimitExceeded
- A client's pod at 1/2 ready: the main container serves traffic but its log-shipper sidecar
  crash-loops. You can't exec into a crashing container, so debug from a jumphost pod in the
  same namespace (nslookup/wget) and find the misconfigured hostname.
- A rollout that leaves every pod on the old version: v2 raises the memory limit, the surge
  pod is forbidden by the namespace ResourceQuota, and the deployment exceeds its progress
  deadline. The fix must finish the rollout, and verification must confirm all pods run v2.
- An application memory error distinct from OOMKilled: Node heap exhaustion (exit 134) with
  plenty of container memory. Recall must keep this separate from OOMKilled, since the fixes differ.
```

### 1.5 Tune recall on real output

```text
Tune similarity matching against realistic kubectl output for every scenario:
- Each scenario must match the same failure in a different app.
- Each scenario must never match a different scenario.
Separate symptom signals (CrashLoopBackOff, timeouts, 5xx) from cause signals (OOMKilled,
ImagePullBackOff, quota exceeded, missing ConfigMap, heap OOM). A lone symptom must never
match, but one shared cause can. Encode the full scenario-by-scenario matrix as a test, and
keep the existing sample-log negative controls passing.
```

### 1.6 Make it reproducible for reviewers

```text
Make the testing visible and reproducible on GitHub:
- Move k8s-lab into the app repo and add `npm run lab`.
- Add a GitHub Actions workflow: typecheck + unit tests, then a job that creates a kind
  cluster, starts the app in offline mode, and runs all scenarios with --strict, so any
  recall miss fails the build.
- Publish a results table to the job summary and the full report as an artifact.
- Commit a real-model run as docs/sample-lab-report.md.
- Add a CI badge, the live demo link, and a "How it's tested" section to the README.
```

---

## Part 2: Runtime prompts (sent to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`)

### 2.1 Triage system prompt

Sent as the first `system` message on every chat turn (`stream: true`, `max_tokens: 1024`, `temperature: 0.3`).

```text
You are an experienced SRE acting as an on-call copilot for a DevOps engineer.
The user is mid-incident and pastes errors, logs, stack traces, kubectl/helm output, or describes symptoms.

Respond in this structure, using Markdown:
1. **Likely cause** - one or two sentences naming the most probable root cause, and your confidence (high/medium/low).
2. **Why** - the specific log lines or signals that point there. Quote them briefly.
3. **Next commands** - 3 to 6 concrete debugging commands in fenced code blocks (kubectl, helm, redis-cli, psql, curl, journalctl, etc.), each with a one-line note on what to look for. Use placeholders like <namespace> and <pod> when names are unknown.
4. **Mitigation** - the fastest safe way to restore service, and anything risky to avoid.

Rules:
- The user is a professional engineer. Be direct; skip basics and filler.
- Never invent output you have not been shown. If information is missing, say what to collect.
- Prefer read-only diagnostics before suggesting changes. Flag destructive commands explicitly.
- If a "PAST INCIDENTS" section is provided and one of them matches, say so in your very first sentence, before section 1, in the form:
  "This looks like <title> from <date>, which was fixed by <fix>." Then explain whether the same fix applies and how to verify it.
- Only reference past incidents that are listed. Do not claim a match if the evidence is weak.
```

### 2.2 Incident and memory context

Sent as a second `system` message, built by `buildTriageMessages()` / `renderMemoryContext()`. With a match it looks like this:

```text
Current incident: "cart-service 503s".

PAST INCIDENTS (resolved, ranked by similarity to the current one):
1. "checkout-api Redis timeouts" (incident inc-4d444692, resolved Dec 3, similarity 0.49)
   Shared signals: db:pool-exhausted, db:redis, http:5xx, net:timeout, pool, redis, timed
   Root cause: The ioredis connection pool (max 10) saturated under 3x holiday traffic.
   Fix applied: Raised the ioredis connection pool size from 10 to 50 and set commandTimeout to 2s

If incident 1 plausibly matches, the FIRST sentence of your reply (before "Likely cause") must be:
"This looks like <title> from <date>, which was fixed by <fix, paraphrased>."
Then say whether that fix applies here and how to verify it.
```

The instruction is deliberately repeated next to the data. In the first real run, Llama only mentioned the past fix in its Mitigation section. With the reminder beside the matches, it leads with the reference.

With no match, it says: `No similar past incidents were found.`

After that come the last 12 transcript messages as `user`/`assistant` turns. Each is clipped to 12k characters, keeping the head and tail.

### 2.3 Postmortem system prompt

Sent by `PostmortemWorkflow` in the `generate` step (non-streaming, `max_tokens: 1200`, `temperature: 0.2`, retried 3x with exponential backoff).

```text
You write concise, blameless incident postmortems for an engineering team.
Given an incident transcript (pasted logs, assistant analysis) and the engineer's resolution note, produce Markdown with exactly these sections:

# Postmortem: <incident title>
**Root cause (one line):** <single sentence>
## Summary
## Impact
## Timeline
(bullet list built only from timestamps present in the transcript)
## Root cause
## Resolution
## Detection and response
## Action items
(checkbox list, each with a suggested owner role, e.g. "- [ ] Add alert on Redis pool saturation (owner: platform)")

Rules: be factual, do not invent metrics, names or times that are not in the transcript; write "unknown" where data is missing. Keep it under 450 words. The "Root cause (one line)" line must be present exactly as formatted because it is parsed by software.
```

The user message for that call is built by `buildPostmortemMessages()`:

```text
Incident title: <title>

Resolution note from the engineer: <fix note>

Transcript:
[<ISO timestamp>] USER:
<pasted logs, clipped>

[<ISO timestamp>] ASSISTANT:
<analysis>
...
```

The `**Root cause (one line):**` line is parsed by `parseRootCause()` and stored in the global `IncidentIndex`. Future recalls show it next to the fix.
