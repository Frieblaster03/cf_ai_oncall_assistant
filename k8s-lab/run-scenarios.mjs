#!/usr/bin/env node
/**
 * k8s-lab runner: breaks real workloads on a local kind cluster, feeds the real
 * kubectl evidence to the on-call assistant, fixes the workload, resolves the
 * incident, then breaks the same thing in a different app to check recall.
 *
 *   npm run lab                                          # all scenarios against http://localhost:8787
 *   npm run lab -- --only oomkilled,redis-outage
 *   npm run lab -- --url https://cf-ai-oncall-assistant.<you>.workers.dev
 *   npm run lab -- --list                                # show scenario ids
 *   npm run lab -- --skip-recall --keep                  # round 1 only; keep namespaces for poking around
 *   npm run lab -- --strict --summary $GITHUB_STEP_SUMMARY   # CI: fail on any recall miss, write a results table
 *
 * Safety: every kubectl call is pinned to --context kind-lab, so this can never
 * touch any other cluster in your kubeconfig, whatever your current context is.
 * Requires Node 22+ and kind/kubectl on PATH.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { SCENARIOS } from "./scenarios.mjs";

// ------------------------------------------------------------------ args

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const CONTEXT = opt("context", "kind-lab");
const BASE = opt("url", "http://localhost:8787").replace(/\/$/, "");
const ONLY = opt("only", "").split(",").filter(Boolean);
const SKIP_RECALL = flag("skip-recall");
const KEEP = flag("keep");
const STRICT = flag("strict"); // exit non-zero if any recall check fails (CI)
const SUMMARY = opt("summary", ""); // append a markdown results table to this file (e.g. $GITHUB_STEP_SUMMARY)

if (flag("list")) {
  for (const s of SCENARIOS) console.log(`${s.id.padEnd(26)} ${s.apps.join(" -> ")}`);
  process.exit(0);
}

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const log = (s = "") => console.log(s);

// --------------------------------------------------------------- kubectl

/** Run kubectl pinned to the lab context. Throws on failure unless allowFail. */
function k(kargs, { input, allowFail = false } = {}) {
  try {
    return execFileSync("kubectl", ["--context", CONTEXT, ...kargs], {
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    if (allowFail) return (err.stdout || "") + (err.stderr || "");
    throw new Error(`kubectl ${kargs.join(" ")} failed:\n${err.stderr || err.message}`);
  }
}

const applyObjects = (objects) =>
  k(["apply", "-f", "-"], { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }) });

/** Show a kubectl command and its output the way an engineer would paste it. */
const shown = (kargs) => `$ kubectl ${kargs.join(" ")}\n${k(kargs, { allowFail: true }).trimEnd()}`;

function freshNamespace(ns) {
  k(["delete", "namespace", ns, "--ignore-not-found", "--wait=true", "--timeout=120s"], { allowFail: true });
  k(["create", "namespace", ns]);
  k(["label", "namespace", ns, "k8s-lab=true"]);
}

/** Collect failure reasons for an app: pod waiting/terminated reasons, scheduling, readiness, job status. */
function failureReasons(ns, app, kind, detectDeployment) {
  const reasons = new Set();
  if (detectDeployment) {
    const dep = JSON.parse(k(["-n", ns, "get", "deployment", app, "-o", "json"], { allowFail: true }) || "{}");
    for (const c of dep.status?.conditions ?? []) if (c.reason) reasons.add(c.reason);
    return reasons;
  }
  if (kind === "job") {
    const job = JSON.parse(k(["-n", ns, "get", "job", app, "-o", "json"], { allowFail: true }) || "{}");
    for (const c of job.status?.conditions ?? []) if (c.status === "True" && c.reason) reasons.add(c.reason);
    return reasons;
  }
  const pods = JSON.parse(k(["-n", ns, "get", "pods", "-l", `app=${app}`, "-o", "json"]));
  for (const p of pods.items) {
    for (const c of p.status?.conditions ?? []) {
      if (c.type === "PodScheduled" && c.status === "False" && c.reason) reasons.add(c.reason);
    }
    for (const cs of p.status?.containerStatuses ?? []) {
      if (cs.state?.waiting?.reason) reasons.add(cs.state.waiting.reason);
      if (cs.lastState?.terminated?.reason) reasons.add(cs.lastState.terminated.reason);
      if (cs.state?.running && !cs.ready) reasons.add("NotReady");
    }
  }
  return reasons;
}

async function waitForFailure(s, ns, app) {
  await sleep(process.env.LAB_FAST ? 0 : (s.minWait ?? 10));
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (s.expectLogs) {
      const out = k(["-n", ns, "logs", `deploy/${app}`, "--tail=5"], { allowFail: true });
      if (s.expectLogs.test(out)) return `logs match ${s.expectLogs}`;
    } else {
      const reasons = failureReasons(ns, app, s.kind, s.detectDeployment);
      const hit = s.expect.find((r) => reasons.has(r));
      if (hit) return hit;
    }
    await sleep(3);
  }
  throw new Error(`failure state never appeared (expected ${s.expect ?? s.expectLogs})`);
}

function collectEvidence(s, ns, app) {
  let commands;
  if (s.beforeEvidence) s.beforeEvidence(k, ns, app);
  if (s.evidence) {
    commands = s.evidence(ns, app, k);
  } else {
    const pod = k(["-n", ns, "get", "pods", "-l", `app=${app}`, "-o", "jsonpath={.items[0].metadata.name}"]).trim();
    const restarts = Number(
      k(["-n", ns, "get", "pod", pod, "-o", "jsonpath={.status.containerStatuses[0].restartCount}"], { allowFail: true }) || 0,
    );
    commands = [
      ["-n", ns, "get", "pods"],
      ["-n", ns, "describe", "pod", pod],
      ...(s.extraEvidence ? s.extraEvidence(ns, app) : []),
      ...(restarts > 0 ? [["-n", ns, "logs", pod, "--previous", "--tail=30"]] : []),
    ];
  }
  const text = commands.map(shown).join("\n\n");
  // Keep the paste a realistic size; the app clips huge messages anyway.
  return text.length > 10_000 ? text.slice(0, 10_000) + "\n... (truncated)" : text;
}

async function verifyHealthy(s, ns, app) {
  if (s.verify) {
    // Old pods can linger for a second after a rollout; give the check a few tries.
    for (let i = 0; ; i++) {
      try {
        return s.verify(k, ns, app);
      } catch (err) {
        if (i >= 10) throw err;
        await sleep(2);
      }
    }
  }
  if (s.verifyLogs) {
    for (let i = 0; i < 20; i++) {
      const out = k(["-n", ns, "logs", `deploy/${app}`, "--tail=1"], { allowFail: true });
      if (s.verifyLogs.test(out)) return "healthy (logs)";
      await sleep(2);
    }
    throw new Error("workload did not recover after fix");
  }
  return s.kind === "job" ? "job completed" : "rollout complete";
}

// ------------------------------------------------------------- app API

async function api(path, body) {
  const res = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${json.error || res.status}`);
  return json;
}

/** Send one message over the incident WebSocket; resolve with the answer and recalled matches. */
function chat(id, content) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/incidents/${id}/ws`);
    let memory = [];
    let answer = "";
    const timer = setTimeout(() => (ws.close(), reject(new Error("assistant timed out after 180s"))), 180_000);
    ws.onopen = () => ws.send(JSON.stringify({ type: "user_message", content }));
    ws.onerror = () => (clearTimeout(timer), reject(new Error("WebSocket error (is the app running at " + BASE + "?)")));
    ws.onmessage = (e) => {
      const ev = JSON.parse(e.data);
      if (ev.type === "memory") memory = ev.matches;
      if (ev.type === "token") answer += String(ev.text ?? "");
      if (ev.type === "error") (clearTimeout(timer), ws.close(), reject(new Error(ev.error)));
      if (ev.type === "done") (clearTimeout(timer), ws.close(), resolve({ memory, answer: answer.trim() }));
    };
  });
}

// --------------------------------------------------------------- rounds

async function runRound(s, round, recallOf) {
  const app = s.apps[round - 1];
  const ns = round === 1 ? `lab-${s.id}` : `lab-${s.id}-2`;
  const r = { round, app, ns };
  log(`  ${bold(`round ${round}`)} ${app} ${dim(`(ns ${ns})`)}`);

  freshNamespace(ns);
  applyObjects(s.manifests(app, ns));
  if (s.setup) s.setup(k, ns, app, applyObjects);

  r.failure = await waitForFailure(s, ns, app);
  log(`    broke it: ${yellow(r.failure)}`);

  r.evidence = collectEvidence(s, ns, app);
  const incident = await api("/api/incidents", { title: s.title(app) });
  r.incidentId = incident.id;
  const { memory, answer } = await chat(incident.id, `${s.symptom(app)}\n\n${r.evidence}`);
  r.memory = memory;
  r.answer = answer;
  r.firstLine = answer.split("\n").find((l) => l.trim()) ?? "";
  log(`    assistant: ${dim(r.firstLine.slice(0, 140))}`);
  log(`    recalled: ${memory.length ? memory.map((m) => `${m.title} (${m.score})`).join(", ") : "nothing"}`);

  if (recallOf) {
    r.recalled = memory.some((m) => m.id === recallOf);
    r.openedWithIt = r.recalled && /this looks like/i.test(answer.slice(0, 300));
    log(`    recall of round 1: ${r.recalled ? green("PASS") : red("FAIL")}${r.recalled ? (r.openedWithIt ? "" : yellow(" (not in opening line)")) : ""}`);
  } else {
    // Round 1: fix it for real, verify, and resolve so it becomes memory.
    s.fix((a, o) => k(a, o), ns, app, applyObjects);
    r.verified = await verifyHealthy(s, ns, app);
    r.fixNote = s.fixNote(app);
    await api(`/api/incidents/${incident.id}/resolve`, { fixNote: r.fixNote });
    log(`    fixed: ${green(r.verified)}; resolved ${incident.id}`);
  }

  if (!KEEP) k(["delete", "namespace", ns, "--wait=false"], { allowFail: true });
  return r;
}

// ----------------------------------------------------------------- main

async function preflight() {
  const contexts = k(["config", "get-contexts", "-o", "name"], { allowFail: true });
  if (!contexts.split(/\r?\n/).includes(CONTEXT)) {
    throw new Error(`kubectl context "${CONTEXT}" not found. Create the cluster: kind create cluster --name lab`);
  }
  const nodes = k(["get", "nodes", "--no-headers"]);
  if (!/\sReady\s/.test(nodes)) throw new Error(`cluster not Ready yet:\n${nodes}`);
  await api("/api/incidents").catch((e) => {
    throw new Error(`can't reach the assistant at ${BASE} (${e.message}). Start it with: npx wrangler dev`);
  });
}

function writeReport(results, startedAt) {
  const lines = [
    `# k8s-lab run: ${startedAt.toISOString()}`,
    "",
    `Assistant: ${BASE} · cluster context: \`${CONTEXT}\``,
    "",
    "| Scenario | Round 1 (break → fix → resolve) | Round 2 recall |",
    "|---|---|---|",
    ...results.map((r) =>
      `| ${r.id} | ${r.error && !r.r1 ? `error: ${r.error}` : `${r.r1.app}: ${r.r1.failure} → ${r.r1.verified}`} | ${
        r.r2 ? (r.r2.recalled ? `PASS${r.r2.openedWithIt ? "" : " (not in opening line)"}` : "FAIL") : r.error ? `error: ${r.error}` : "skipped"
      } |`),
    "",
  ];
  for (const r of results) {
    lines.push(`## ${r.id}`, "");
    if (r.error) lines.push(`**Error:** ${r.error}`, "");
    for (const round of [r.r1, r.r2].filter(Boolean)) {
      lines.push(
        `### Round ${round.round}: ${round.app} (incident ${round.incidentId})`,
        "",
        `**Observed:** ${round.failure}`,
        "",
        "<details><summary>Evidence sent to the assistant</summary>",
        "",
        "```text",
        round.evidence,
        "```",
        "</details>",
        "",
        `**Recalled:** ${round.memory.length ? round.memory.map((m) => `${m.title} (${m.id}, score ${m.score})`).join("; ") : "nothing"}`,
        "",
        "**Assistant answer:**",
        "",
        round.answer,
        "",
      );
      if (round.fixNote) lines.push(`**Fix applied:** ${round.fixNote} (${round.verified})`, "");
    }
  }
  mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
  const file = new URL(`./reports/run-${startedAt.toISOString().replace(/[:.]/g, "-")}.md`, import.meta.url);
  writeFileSync(file, lines.join("\n"));
  if (SUMMARY) {
    // Header + table only; the full report (evidence and answers) is the CI artifact.
    const tableEnd = lines.indexOf("", 6);
    appendFileSync(SUMMARY, ["## k8s-lab results", "", ...lines.slice(2, tableEnd), "",
      "Full report with kubectl evidence and assistant answers: see the `k8s-lab-report` artifact.", ""].join("\n"));
  }
  return file;
}

const startedAt = new Date();
const selected = ONLY.length ? SCENARIOS.filter((s) => ONLY.includes(s.id)) : SCENARIOS;
if (selected.length === 0) {
  console.error(`No scenarios match --only ${ONLY.join(",")}. Use --list.`);
  process.exit(1);
}

try {
  await preflight();
} catch (err) {
  console.error(red(`Preflight failed: ${err.message}`));
  process.exit(1);
}

log(bold(`\nk8s-lab: ${selected.length} scenario(s) · context ${CONTEXT} · assistant ${BASE}\n`));
const results = [];
for (const s of selected) {
  log(bold(`▶ ${s.id}`));
  const result = { id: s.id };
  try {
    result.r1 = await runRound(s, 1);
    if (!SKIP_RECALL) result.r2 = await runRound(s, 2, result.r1.incidentId);
  } catch (err) {
    result.error = err.message.split("\n")[0];
    log(red(`    error: ${err.message}`));
    if (!KEEP) for (const ns of [`lab-${s.id}`, `lab-${s.id}-2`]) k(["delete", "namespace", ns, "--wait=false"], { allowFail: true });
  }
  results.push(result);
  log();
}

const file = writeReport(results, startedAt);
const passed = results.filter((r) => r.r2?.recalled).length;
const ran = results.filter((r) => r.r2).length;
log(bold("Summary"));
for (const r of results) {
  const status = r.error ? red("ERROR") : r.r2 ? (r.r2.recalled ? green("recall PASS") : red("recall FAIL")) : green("round 1 ok");
  log(`  ${r.id.padEnd(26)} ${status}${r.error ? dim(`  ${r.error}`) : ""}`);
}
if (!SKIP_RECALL) log(`\n  recall: ${passed}/${ran}`);
log(`  report: ${decodeURIComponent(file.pathname).replace(/^\/([A-Za-z]:)/, "$1")}\n`);
const recallMiss = results.some((r) => r.r2 && !r.r2.recalled);
process.exit(results.some((r) => r.error) || (STRICT && recallMiss) ? 1 : 0);
