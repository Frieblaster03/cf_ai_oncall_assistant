/** Shared types between the Worker, Durable Objects, Workflow and (by convention) the UI. */

export type IncidentStatus = "open" | "resolved";

export interface IncidentSummary {
  id: string;
  title: string;
  status: IncidentStatus;
  createdAt: number;
  resolvedAt: number | null;
  fixNote: string | null;
  /** One-line root cause, filled in by the postmortem Workflow. */
  rootCause: string | null;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  /** Assistant messages only: past incidents recalled for this answer. */
  memory?: MemoryMatch[];
}

/** A resolved past incident that matched the current one. */
export interface MemoryMatch {
  id: string;
  title: string;
  resolvedAt: number;
  fixNote: string;
  rootCause: string | null;
  score: number;
  shared: string[];
}

export interface IncidentDetail extends IncidentSummary {
  messages: ChatMessage[];
  postmortem: string | null;
  postmortemStatus: "none" | "running" | "complete" | "failed";
}

/** Messages the browser sends over the incident WebSocket. */
export type ClientEvent = { type: "user_message"; content: string };

/** Messages the Durable Object broadcasts to every socket in the incident. */
export type ServerEvent =
  | { type: "user_message"; message: ChatMessage }
  | { type: "memory"; matches: MemoryMatch[] }
  | { type: "token"; text: string }
  | { type: "done"; message: ChatMessage }
  | { type: "error"; error: string }
  | { type: "status"; incident: IncidentSummary; postmortemStatus: IncidentDetail["postmortemStatus"] }
  | { type: "postmortem"; markdown: string };
