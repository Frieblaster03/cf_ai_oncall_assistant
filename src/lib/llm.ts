/**
 * Thin wrapper around the Workers AI binding.
 *
 * - `streamChat` yields text deltas from Llama 3.3's server-sent-event stream.
 * - `complete` returns a full (non-streamed) answer, used by the Workflow.
 *
 * When env.AI_MOCK === "true" both functions use a deterministic stub instead of
 * calling Workers AI. Tests use this (Workers AI is a remote-only binding), and
 * `npm run dev:offline` uses it to click through the UI without an account.
 */
import { MODEL, type LlmMessage } from "../prompts";

const TRIAGE_OPTIONS = { max_tokens: 1024, temperature: 0.3 };
const POSTMORTEM_OPTIONS = { max_tokens: 1200, temperature: 0.2 };

export function isMock(env: Env): boolean {
  return env.AI_MOCK === "true";
}

/**
 * Parse a Workers AI SSE stream into text deltas.
 * Lines look like `data: {"response":"Hel"}` and the stream ends with `data: [DONE]`.
 * Also accepts the OpenAI-style `choices[0].delta.content` shape, which some
 * Workers AI models emit, so a model swap doesn't silently break streaming.
 */
export async function* parseSseStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      // SSE events are newline-delimited; keep any partial line for the next chunk.
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const delta = parseSseLine(line);
        if (delta === null) return;
        if (delta) yield delta;
      }
    }
    if (buffer) {
      const delta = parseSseLine(buffer);
      if (delta) yield delta;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Returns the text delta, "" for non-content lines, or null for the [DONE] sentinel. */
function parseSseLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return "";
  const payload = trimmed.slice(5).trim();
  if (payload === "[DONE]") return null;
  try {
    const json = JSON.parse(payload) as {
      response?: unknown;
      choices?: Array<{ delta?: { content?: unknown } }>;
    };
    return toText(json.response ?? json.choices?.[0]?.delta?.content);
  } catch {
    return ""; // Ignore malformed keep-alive lines rather than killing the stream.
  }
}

/**
 * Coerce a streamed delta to text. Workers AI has been observed emitting purely
 * numeric tokens as JSON numbers (e.g. `{"response":1}` for the "1" in "1. Likely
 * cause"), so numbers are stringified; anything else non-string is dropped.
 */
function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/** Stream a chat completion from Llama 3.3 as text deltas. */
export async function* streamChat(env: Env, messages: LlmMessage[]): AsyncGenerator<string> {
  if (isMock(env)) {
    yield* mockStream(messages);
    return;
  }
  const stream = (await env.AI.run(MODEL, {
    messages,
    stream: true,
    ...TRIAGE_OPTIONS,
  })) as ReadableStream<Uint8Array>;
  yield* parseSseStream(stream);
}

/** Non-streaming completion (used by the postmortem Workflow). */
export async function complete(env: Env, messages: LlmMessage[]): Promise<string> {
  if (isMock(env)) return mockPostmortem(messages);
  const result = (await env.AI.run(MODEL, { messages, ...POSTMORTEM_OPTIONS })) as { response?: string };
  if (!result?.response) throw new Error("Workers AI returned an empty response");
  return result.response;
}

// ---------------------------------------------------------------------------
// Deterministic stub. It echoes whatever memory context the real prompt carried,
// so tests can assert the past fix actually reached the model's input.
// ---------------------------------------------------------------------------

async function* mockStream(messages: LlmMessage[]): AsyncGenerator<string> {
  const context = messages.find((m) => m.role === "system" && m.content.startsWith("Current incident"))?.content ?? "";
  const firstPast = context.match(/1\. "([^"]+)" \(incident [^,]+, resolved ([^,]+),[\s\S]*?Fix applied: (.+)/);
  const text = firstPast
    ? `[mock] This looks like ${firstPast[1]} from ${firstPast[2]}, which was fixed by ${(firstPast[3] ?? "").trim()}.\n\n` +
      "**Next commands**\n```bash\nkubectl get pods -n <namespace>\n```"
    : "[mock] **Likely cause**: no similar past incident found.\n\n**Next commands**\n```bash\nkubectl get events -A --sort-by=.lastTimestamp | tail -20\n```";
  // Emit in small chunks to exercise the same streaming path as the real model.
  for (const chunk of text.match(/[\s\S]{1,16}/g) ?? []) yield chunk;
}

function mockPostmortem(messages: LlmMessage[]): string {
  const user = messages.find((m) => m.role === "user")?.content ?? "";
  const title = user.match(/Incident title: (.+)/)?.[1] ?? "Unknown incident";
  const fix = user.match(/Resolution note from the engineer: (.+)/)?.[1] ?? "unknown";
  return `# Postmortem: ${title}\n**Root cause (one line):** [mock] See resolution: ${fix}\n## Summary\n[mock postmortem]\n## Resolution\n${fix}\n## Action items\n- [ ] Add alerting (owner: platform)`;
}
