/**
 * Error-signature extraction and similarity scoring.
 *
 * This is the "recall" half of the memory system. Every message pasted into an
 * incident is reduced to a set of normalized tokens:
 *
 *   - Known signals (weight 3): canonical labels for well-known failure modes,
 *     e.g. "CrashLoopBackOff", "Exit code 137" and "OOMKilled" all contribute
 *     `k8s:crashloop` / `k8s:oomkilled`. These carry most of the signal.
 *   - Generic tokens (weight 1): identifiers pulled from lines that look like
 *     errors (exception class names, error codes, component names), with
 *     volatile noise (timestamps, IPs, hex ids, pod hashes, numbers) stripped.
 *
 * Similarity between two incidents is a weighted overlap coefficient:
 *   sum(weight of shared tokens) / min(total weight of A, total weight of B)
 * Overlap (not Jaccard) is used because one incident usually accumulates many
 * more tokens than a single pasted log, and we don't want that to dilute a match.
 *
 * Deliberately dependency-free and deterministic so it is cheap to run inside a
 * Durable Object and easy to unit test. Swapping in Workers AI embeddings +
 * Vectorize is a natural upgrade; see README "Next steps".
 */

/** Canonical label -> patterns that imply it. Order does not matter. */
const KNOWN_SIGNALS: Array<[label: string, pattern: RegExp]> = [
  // Kubernetes
  ["k8s:crashloop", /crashloopbackoff|back-off restarting failed container/i],
  // Kernel/cgroup OOM kill (container limit). App-level heap exhaustion is a separate signal below.
  ["k8s:oomkilled", /oomkilled|exit code:?\s*137|memory limit/i],
  ["k8s:quota-exceeded", /exceeded quota/i],
  ["k8s:imagepull", /imagepullbackoff|errimagepull|failed to pull image|manifest unknown/i],
  ["k8s:probe-failed", /(readiness|liveness|startup) probe failed/i],
  ["k8s:evicted", /evicted|diskpressure|memorypressure/i],
  ["k8s:pending", /failedscheduling|insufficient (cpu|memory)|0\/\d+ nodes are available/i],
  ["k8s:job-failed", /backofflimitexceeded|job has reached the specified backoff limit|activedeadlineseconds|job .* failed/i],
  // Config, split by fix: Kubernetes can't find a referenced ConfigMap/Secret (create it)
  // vs the app itself exits because a required env var is unset (set it on the Deployment).
  ["k8s:config-ref", /createcontainerconfigerror|(configmap|secret) "?[\w.-]+"? not found|couldn't find key/i],
  ["config:env-unset", /(env(ironment)? var(iable)?|config(uration)?) .{0,40}(not set|missing|required)/i],
  ["config:env-unset", /\b[A-Z][A-Z0-9_]{2,} (is )?(not set|missing|required)\b/],
  // Deploys
  ["deploy:helm-failed", /helm.*(upgrade|install).*failed|release .* failed|UPGRADE FAILED/i],
  ["deploy:rollout-timeout", /progress deadline exceeded|exceeded its progress deadline|rollout.*timed out/i],
  // Network / timeouts
  ["net:timeout", /timed? ?out|timeout|deadline exceeded|ETIMEDOUT|SocketTimeoutException/i],
  ["net:conn-refused", /ECONNREFUSED|connection refused/i],
  ["net:conn-reset", /ECONNRESET|connection reset|broken pipe/i],
  ["net:dns", /NXDOMAIN|no such host|getaddrinfo|ENOTFOUND|name resolution|could not resolve host|bad address/i],
  ["tls:cert", /x509|certificate (has )?expired|certificate verify failed|ssl handshake|tls handshake/i],
  ["http:5xx", /\b50[234]\b|bad gateway|gateway time-?out|service unavailable|upstream (connect|request) (error|timeout)/i],
  // Datastores
  ["db:redis", /\bredis\b|ioredis|jedis|lettuce/i],
  ["db:postgres", /postgres|psql|\bpg\b|5432|sqlstate/i],
  ["db:mysql", /mysql|mariadb|3306/i],
  ["db:kafka", /kafka|consumer group|rebalanc/i],
  ["db:pool-exhausted", /pool (exhausted|is full|timeout)|could not get a resource from the pool|too many (connections|clients)|max(imum)? connections|connection pool/i],
  // Host / runtime
  ["host:disk-full", /no space left on device|ENOSPC|disk (is )?full/i],
  ["host:permission", /permission denied|EACCES|forbidden|unauthorized|\b403\b/i],
  ["runtime:panic", /panic:|segmentation fault|SIGSEGV|fatal error/i],
  ["runtime:heap-oom", /heap out of memory|reached heap limit|outofmemoryerror|java heap space|cannot allocate memory/i],
];

/** Lines containing any of these are treated as "error lines" for generic tokens. */
const ERROR_LINE = /error|exception|fail|fatal|panic|refused|timeout|timed out|killed|backoff|denied|unavailable|warn/i;

/** Tokens that are common in logs but carry no diagnostic signal. */
const STOPWORDS = new Set(
  (
    "error errors exception failed failure fatal warn warning info debug trace level " +
    "message msg with from that this there when then into while after before have " +
    "been were will would could should true false null undefined none line file " +
    "at the and for not are was but has had its can all any one two out get set " +
    "code status time default container containers pod pods node nodes service " +
    "request response server client value type name data reason event events " +
    "normal namespace version found unable cannot could caused thread main"
  ).split(" "),
);

export interface Signature {
  /** Canonical known-signal labels, e.g. "db:redis". */
  known: string[];
  /** Normalized generic tokens, e.g. "sockettimeoutexception". */
  generic: string[];
}

/** Replace volatile substrings so two occurrences of the same error look identical. */
function stripNoise(line: string): string {
  return line
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(\.\d+)?z?/gi, " ") // ISO timestamps
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, " ") // IPv4[:port]
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, " ") // UUIDs
    .replace(/\b[0-9a-f]{12,}\b/gi, " ") // long hex (sha, container ids)
    .replace(/-[a-z0-9]{8,10}-[a-z0-9]{5}\b/gi, " ") // k8s pod hash suffix
    .replace(/\b\d+(\.\d+)?(ms|s|m|h|mi|gi|ki|%)?\b/gi, " "); // numbers / durations
}

/** Extract the signature of a chunk of logs / chat text. */
export function extractSignature(text: string): Signature {
  const known = new Set<string>();
  for (const [label, pattern] of KNOWN_SIGNALS) {
    if (pattern.test(text)) known.add(label);
  }

  const generic = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (!ERROR_LINE.test(rawLine)) continue;
    const line = stripNoise(rawLine).toLowerCase();
    // Keep dotted / underscored identifiers together, then take the last segment
    // of dotted names so `java.net.SocketTimeoutException` -> `sockettimeoutexception`.
    for (const raw of line.match(/[a-z][a-z0-9_.\-]{3,}/g) ?? []) {
      const token = raw.split(".").pop()!.replace(/^[-_]+|[-_]+$/g, "");
      if (token.length < 4 || token.length > 40) continue;
      if (STOPWORDS.has(token)) continue;
      generic.add(token);
    }
  }

  return { known: [...known].sort(), generic: [...generic].sort().slice(0, 150) };
}

/** Serialize a signature to the flat token form stored in SQLite. */
export function toTokens(sig: Signature): string[] {
  return [...sig.known, ...sig.generic];
}

/** Merge new tokens into an existing token list (union, capped). */
export function mergeTokens(existing: string[], incoming: string[], cap = 300): string[] {
  const merged = new Set(existing);
  for (const t of incoming) merged.add(t);
  // Known signals contain ':' and must never be evicted by the cap.
  const all = [...merged];
  const known = all.filter((t) => t.includes(":"));
  const generic = all.filter((t) => !t.includes(":"));
  return [...known, ...generic.slice(0, Math.max(0, cap - known.length))];
}

const weight = (token: string) => (token.includes(":") ? 3 : 1);

export interface SimilarityResult {
  score: number;
  shared: string[];
}

/** Weighted overlap coefficient between two token sets, in [0, 1]. */
export function similarity(a: string[], b: string[]): SimilarityResult {
  if (a.length === 0 || b.length === 0) return { score: 0, shared: [] };
  const setB = new Set(b);
  const shared = [...new Set(a)].filter((t) => setB.has(t));
  const wShared = shared.reduce((s, t) => s + weight(t), 0);
  const wA = [...new Set(a)].reduce((s, t) => s + weight(t), 0);
  const wB = [...setB].reduce((s, t) => s + weight(t), 0);
  return { score: wShared / Math.min(wA, wB), shared: shared.sort() };
}

/**
 * Symptom-level signals: they say *that* something is wrong, not *why*.
 * CrashLoopBackOff, for example, shows up for OOMs, bad config and app bugs alike,
 * so sharing one of these alone is never enough to call two incidents similar.
 */
const SYMPTOM_SIGNALS = new Set([
  "k8s:crashloop",
  "net:timeout",
  "net:conn-reset",
  "http:5xx",
  "host:permission",
  "runtime:panic",
]);

/**
 * Match rule, tuned against ./sample-logs and real kubectl output from k8s-lab
 * (see test/signatures.test.ts):
 *   - at least 2 shared known signals and score >= 0.3   (e.g. redis + pool-exhausted), or
 *   - at least 1 shared *cause-level* signal and score >= 0.4
 *     (e.g. k8s:imagepull, k8s:pending, config:missing: one is diagnostic on its own).
 * A lone symptom such as "timeout" or "CrashLoopBackOff" never matches.
 */
export const MATCH_THRESHOLD = 0.3;
export const SINGLE_CAUSE_THRESHOLD = 0.4;
export const MIN_SHARED_KNOWN = 2;

export function isMatch(result: SimilarityResult): boolean {
  const sharedKnown = result.shared.filter((t) => t.includes(":"));
  const sharedCause = sharedKnown.filter((t) => !SYMPTOM_SIGNALS.has(t));
  if (result.score >= MATCH_THRESHOLD && sharedKnown.length >= MIN_SHARED_KNOWN) return true;
  return result.score >= SINGLE_CAUSE_THRESHOLD && sharedCause.length >= 1;
}
