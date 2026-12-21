import { describe, expect, it } from "vitest";
import { extractSignature, isMatch, mergeTokens, similarity, toTokens } from "../src/lib/signatures";
import { LOGS } from "./fixtures";

const tokens = (text: string) => toTokens(extractSignature(text));

describe("extractSignature", () => {
  it("maps well-known failure modes to canonical signals", () => {
    expect(extractSignature(LOGS.crashloop).known).toEqual(
      expect.arrayContaining(["k8s:crashloop", "k8s:oomkilled"]),
    );
    expect(extractSignature(LOGS.imagepull).known).toEqual(
      expect.arrayContaining(["k8s:imagepull", "deploy:helm-failed"]),
    );
    expect(extractSignature(LOGS.tls).known).toContain("tls:cert");
    expect(extractSignature(LOGS.postgres).known).toEqual(
      expect.arrayContaining(["db:postgres", "net:conn-refused", "db:pool-exhausted"]),
    );
  });

  it("detects the shared Redis signals across Node and Java stacks", () => {
    for (const log of [LOGS.redisCheckout, LOGS.redisCart]) {
      expect(extractSignature(log).known).toEqual(
        expect.arrayContaining(["db:redis", "net:timeout", "db:pool-exhausted"]),
      );
    }
  });

  it("strips volatile noise (timestamps, IPs, pod hashes, numbers) from generic tokens", () => {
    const sig = extractSignature(
      "2026-12-03T14:02:11.482Z ERROR [api-7c9d8f6b4-x2k9p] connect to 10.0.0.12:6379 failed after 1000ms SocketTimeoutException",
    );
    expect(sig.generic).toContain("sockettimeoutexception");
    expect(sig.generic.join(" ")).not.toMatch(/\d{3,}|x2k9p/);
  });
});

describe("similarity / isMatch", () => {
  it("matches the two Redis pool-timeout incidents", () => {
    const result = similarity(tokens(LOGS.redisCheckout), tokens(LOGS.redisCart));
    expect(isMatch(result)).toBe(true);
    expect(result.shared).toEqual(expect.arrayContaining(["db:redis", "db:pool-exhausted"]));
  });

  it("does not match unrelated incidents (every non-Redis pair)", () => {
    const entries = Object.entries(LOGS);
    for (const [nameA, a] of entries) {
      for (const [nameB, b] of entries) {
        if (nameA >= nameB) continue;
        const bothRedis = nameA.startsWith("redis") && nameB.startsWith("redis");
        if (bothRedis) continue;
        const result = similarity(tokens(a), tokens(b));
        expect(isMatch(result), `${nameA} vs ${nameB} (score ${result.score.toFixed(2)})`).toBe(false);
      }
    }
  });

  it("is zero for empty inputs", () => {
    expect(similarity([], ["db:redis"]).score).toBe(0);
  });
});

describe("mergeTokens", () => {
  it("never evicts known signals when capping", () => {
    const generic = Array.from({ length: 400 }, (_, i) => `tok${i}`);
    const merged = mergeTokens(generic, ["db:redis"], 50);
    expect(merged).toContain("db:redis");
    expect(merged).toHaveLength(50);
  });
});

describe("real kubectl output (k8s-lab scenarios)", () => {
  // Lazy import keeps the fixtures module out of the other suites.
  it("matches the same failure in two different apps, and only that", async () => {
    const { K8S_SCENARIOS } = await import("./k8s-fixtures");
    const names = Object.keys(K8S_SCENARIOS);
    const first = Object.fromEntries(names.map((n) => [n, tokens(K8S_SCENARIOS[n]!("payments-api", "lab-a"))]));
    const second = Object.fromEntries(names.map((n) => [n, tokens(K8S_SCENARIOS[n]!("billing-worker", "lab-b"))]));
    const problems: string[] = [];
    for (const a of names) {
      for (const b of names) {
        const r = similarity(second[b]!, first[a]!);
        const should = a === b;
        if (isMatch(r) !== should) problems.push(`${b} vs ${a}: score ${r.score.toFixed(2)} shared ${r.shared.join(",")}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
