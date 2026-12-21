# k8s-lab

A local Kubernetes failure lab that tests the on-call assistant against **real** `kubectl` output instead of hand-written logs. It also runs in CI on every push (see the main README's *How it's tested*), and [`docs/sample-lab-report.md`](../docs/sample-lab-report.md) shows a run against the real Llama 3.3.

`run-scenarios.mjs` runs each scenario on a throwaway [kind](https://kind.sigs.k8s.io/) cluster:

1. **Round 1:** break a workload → wait for the real failure state → collect `kubectl` evidence → send it to the assistant → **apply the fix and verify** the workload is healthy → resolve the incident with a fix note (this becomes the assistant's memory).
2. **Round 2:** break the **same thing in a different app** → send the new evidence → check that the assistant **recalls round 1's fix**.
3. Writes a markdown report with the evidence, the assistant's answers, recalls and fixes to `reports/`.

Every kubectl call is pinned to `--context kind-lab`, so the runner can't touch any other cluster in your kubeconfig.

## Scenarios

| id | What breaks | How it's fixed |
|---|---|---|
| `crashloop-missing-env` | App exits on start: `DB_URL is not set` → CrashLoopBackOff | `kubectl set env` |
| `imagepull-bad-tag` | Release tag never pushed → ImagePullBackOff | `kubectl set image` to a real tag |
| `oomkilled` | Container exceeds its 100Mi limit → OOMKilled (exit 137) | Raise memory limit to 512Mi |
| `node-heap-oom` | Node heap capped at 64MB → `JavaScript heap out of memory` (exit 134), **not** a container OOM kill | Raise `--max-old-space-size` |
| `pending-insufficient-cpu` | Requests 64 CPUs → Pending / FailedScheduling | Fix the CPU request |
| `readiness-probe-404` | Probe hits `/healthz` (404) → Running but no endpoints | Patch the probe path |
| `missing-configmap` | Referenced ConfigMap missing → CreateContainerConfigError | Create the ConfigMap, restart |
| `redis-outage` | Redis scaled to 0 → worker logs `Connection refused` | Scale Redis back up |
| `job-backoff-403` | Batch job gets `AccessDenied (403)` → BackoffLimitExceeded | Re-run with fixed credentials |
| `sidecar-down-jumphost` | Client pod 1/2 ready: log-shipper sidecar crash-loops; a **jumphost** debug pod's `nslookup` shows a typo in the collector hostname | Correct the sidecar env var |
| `stale-version-quota` | v2 rollout stuck, all pods **still on v1**: the new pod is forbidden by the namespace ResourceQuota | Raise the quota, finish the rollout |

Each scenario runs as two apps, e.g. `payments-api` → `billing-api` (`npm run lab -- --list` shows all pairs). Scenario definitions (manifests, failure detection, fixes) are in [`scenarios.mjs`](./scenarios.mjs).

## Prerequisites

- Docker (Docker Desktop on Windows/macOS), [`kind`](https://kind.sigs.k8s.io/docs/user/quick-start/#installation), `kubectl`, Node 22+
  - Windows: `winget install Docker.DockerDesktop Kubernetes.kind Kubernetes.kubectl OpenJS.NodeJS.LTS`
  - macOS: `brew install --cask docker && brew install kind kubectl node`
- A cluster: `kind create cluster --name lab`
- The assistant running somewhere:
  - **Real model:** `npx wrangler dev` (needs `wrangler login`) → `http://localhost:8787` (the default)
  - **No Cloudflare account:** `npm run dev:offline`. Recall checks are still real; only the prose answers are stubbed.
  - **Deployed:** pass `--url https://cf-ai-oncall-assistant.<subdomain>.workers.dev`

## Run

From the repo root, with the assistant running in another terminal:

```bash
npm run lab                                   # all 11 scenarios, both rounds (~20-30 min)
npm run lab -- --only oomkilled,node-heap-oom # a subset
npm run lab -- --skip-recall                  # round 1 only
npm run lab -- --keep                         # leave namespaces up to poke around
npm run lab -- --strict                       # exit non-zero if any recall fails (what CI uses)
npm run lab -- --list
```

Reports are written to `k8s-lab/reports/` (git-ignored). To watch the cluster during a run: `kubectl --context kind-lab get pods -A -w`.

Images pulled on first run: `busybox`, `nginx`, `redis`, `polinux/stress`, `node:22-alpine`.

**Workers AI usage:** a full run makes about 33 model calls (two chats per scenario plus one postmortem per round-1 resolve). That fits in the free daily allowance on a fresh day, but if you've been testing a lot, run a subset with `--only`. If the allowance runs out, the affected scenarios show `error: Model call failed` in the summary.

## Clean up

```powershell
kubectl --context kind-lab delete ns -l k8s-lab=true    # any leftover lab namespaces
kind delete cluster --name lab                          # the whole cluster
```

To wipe incidents from your local assistant, stop `wrangler dev` and delete `.wrangler/state`.
