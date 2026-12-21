/**
 * PostmortemWorkflow: durable, retried postmortem generation.
 *
 * Started by IncidentRoom.resolve(). Each step is checkpointed, so a transient
 * Workers AI failure retries only the generation step, not the whole run, and
 * a completed postmortem is never generated twice.
 *
 *   load-transcript  -> RPC into the incident's Durable Object
 *   generate         -> Llama 3.3 (non-streaming), retried with backoff
 *   save             -> RPC back into the DO (+ root cause into the global index)
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { complete } from "../lib/llm";
import { buildPostmortemMessages, parseRootCause } from "../prompts";

export type PostmortemParams = { incidentId: string };

export class PostmortemWorkflow extends WorkflowEntrypoint<Env, PostmortemParams> {
  async run(event: WorkflowEvent<PostmortemParams>, step: WorkflowStep) {
    const { incidentId } = event.payload;
    const room = () => this.env.INCIDENT.get(this.env.INCIDENT.idFromName(incidentId));

    // Step return values are persisted, so keep them plain JSON.
    const transcript = await step.do("load-transcript", async () => {
      const t = await room().getTranscript();
      return { title: t.title, fixNote: t.fixNote, messages: t.messages };
    });

    let markdown: string;
    try {
      markdown = await step.do(
        "generate",
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" },
        async () => complete(this.env, buildPostmortemMessages(transcript.title, transcript.messages, transcript.fixNote)),
      );
    } catch (err) {
      // Retries exhausted: surface the failure in the UI instead of spinning forever.
      await step.do("mark-failed", async () => {
        await room().markPostmortemFailed();
      });
      throw err;
    }

    const rootCause = parseRootCause(markdown);
    await step.do("save", async () => {
      await room().savePostmortem(markdown, rootCause);
    });

    return { incidentId, rootCause, chars: markdown.length };
  }
}
