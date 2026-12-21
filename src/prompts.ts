/**
 * Every system prompt the app sends to Llama 3.3 lives here (and is mirrored in
 * PROMPTS.md). Keeping them in one module makes them easy to review and tweak.
 */
import type { ChatMessage, MemoryMatch } from "./lib/types";

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as const;

export const TRIAGE_SYSTEM_PROMPT = `You are an experienced SRE acting as an on-call copilot for a DevOps engineer.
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
- Only reference past incidents that are listed. Do not claim a match if the evidence is weak.`;

export const POSTMORTEM_SYSTEM_PROMPT = `You write concise, blameless incident postmortems for an engineering team.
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

Rules: be factual, do not invent metrics, names or times that are not in the transcript; write "unknown" where data is missing. Keep it under 450 words. The "Root cause (one line)" line must be present exactly as formatted because it is parsed by software.`;

/** Format a timestamp as "Dec 3" (UTC) for natural references in replies. */
export function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** Render memory matches into the context block injected before the conversation. */
export function renderMemoryContext(matches: MemoryMatch[]): string | null {
  if (matches.length === 0) return null;
  const lines = matches.map(
    (m, i) =>
      `${i + 1}. "${m.title}" (incident ${m.id}, resolved ${shortDate(m.resolvedAt)}, similarity ${m.score.toFixed(2)})\n` +
      `   Shared signals: ${m.shared.slice(0, 12).join(", ")}\n` +
      (m.rootCause ? `   Root cause: ${m.rootCause}\n` : "") +
      `   Fix applied: ${m.fixNote}`,
  );
  // The instruction is repeated next to the data (not only in the system prompt):
  // Llama follows it far more reliably when it sits beside the matches.
  return (
    `PAST INCIDENTS (resolved, ranked by similarity to the current one):\n${lines.join("\n")}\n\n` +
    `If incident 1 plausibly matches, the FIRST sentence of your reply (before "Likely cause") must be:\n` +
    `"This looks like <title> from <date>, which was fixed by <fix, paraphrased>."\n` +
    `Then say whether that fix applies here and how to verify it.`
  );
}

/** Characters of a single message we keep in the prompt (fp8-fast has a ~24k token context). */
const MAX_MESSAGE_CHARS = 12_000;
/** How many recent messages of the transcript are sent to the model. */
const MAX_HISTORY = 12;

function clip(text: string): string {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  // Keep head and tail: the first error and the latest state are usually what matters.
  const half = MAX_MESSAGE_CHARS / 2;
  return `${text.slice(0, half)}\n... [${text.length - MAX_MESSAGE_CHARS} chars truncated] ...\n${text.slice(-half)}`;
}

export type LlmMessage = { role: "system" | "user" | "assistant"; content: string };

/** Build the full message list for a triage turn. */
export function buildTriageMessages(title: string, history: ChatMessage[], matches: MemoryMatch[]): LlmMessage[] {
  const messages: LlmMessage[] = [{ role: "system", content: TRIAGE_SYSTEM_PROMPT }];
  const memory = renderMemoryContext(matches);
  messages.push({
    role: "system",
    content: `Current incident: "${title}".` + (memory ? `\n\n${memory}` : "\n\nNo similar past incidents were found."),
  });
  for (const m of history.slice(-MAX_HISTORY)) {
    messages.push({ role: m.role, content: clip(m.content) });
  }
  return messages;
}

/** Build the message list for the postmortem Workflow. */
export function buildPostmortemMessages(title: string, history: ChatMessage[], fixNote: string): LlmMessage[] {
  const transcript = history
    .map((m) => `[${new Date(m.createdAt).toISOString()}] ${m.role.toUpperCase()}:\n${clip(m.content).slice(0, 4000)}`)
    .join("\n\n")
    .slice(-16_000);
  return [
    { role: "system", content: POSTMORTEM_SYSTEM_PROMPT },
    {
      role: "user",
      content: `Incident title: ${title}\n\nResolution note from the engineer: ${fixNote}\n\nTranscript:\n${transcript}`,
    },
  ];
}

/** Pull the "Root cause (one line)" sentence out of a generated postmortem. */
export function parseRootCause(markdown: string): string | null {
  const match = markdown.match(/\*\*Root cause \(one line\):\*\*\s*(.+)/i);
  return match?.[1]?.trim().slice(0, 300) ?? null;
}
