import { CODE, fields, type IndependentNoticeState, type IndependentRecord, type IndependentState, UUID } from "./independent-job.js";

/** Fixed local notice. No identifiers, labels, result bytes or provenance reach the sink. */
export const INDEPENDENT_RESULT_NOTICE = "A job result is ready.";

export interface IndependentNoticeContext {
  readonly optedIn: boolean;
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly privateMode: boolean;
  readonly credentialPrompt: boolean;
  readonly userSpeaking: boolean;
  readonly assistantAudible: boolean;
  readonly waitingForReply: boolean;
  readonly safePause: boolean;
  /** Fresh process-local identity, never a persisted or reused numeric session ID. */
  readonly activeSession: symbol | null;
  readonly offlinePermission: boolean;
}

export interface IndependentNoticeSink {
  /** Fresh read-only host sample. Changes must synchronously invalidate disclosure first. */
  context(): IndependentNoticeContext;
  /** Direct local output only. Literal true is evidence of emission, not queue acceptance. */
  emit(message: typeof INDEPENDENT_RESULT_NOTICE): boolean;
}

export type IndependentNoticeOutcome = "ineligible" | "unavailable" | "suppressed" | "delivered" | "uncertain";

export interface IndependentInboxEntry {
  readonly job: string;
  readonly requestId: string;
  readonly label: string;
  readonly state: IndependentState | "approving" | "denied";
  readonly unresolved: boolean;
  readonly failure: string | null;
  readonly source: { readonly adapter: string; readonly version: string };
  readonly observedAt: number;
  readonly createdAt: number;
  readonly deadlineAt: number;
  readonly contentUntil: number;
  readonly metadataUntil: number;
  readonly currentProcess: boolean;
  readonly resultAvailable: boolean;
  readonly resultId: string | null;
  readonly notice: IndependentNoticeState | null;
}

export interface IndependentInboxQuery {
  readonly job?: string;
  /** Bounded substring of the trusted label code, never a raw question or transcript. */
  readonly topic?: string;
  /** YYYY-MM-DD, today or yesterday in timeZone. */
  readonly day?: string;
  /** Required with day. An explicit IANA zone avoids the server's implicit local zone. */
  readonly timeZone?: string;
}

export interface IndependentInboxLookup {
  readonly status: "list" | "none" | "match" | "ambiguous";
  readonly observedAt: number;
  readonly entries: readonly IndependentInboxEntry[];
}

export interface IndependentRetainedResult {
  readonly id: string;
  readonly job: string;
  readonly text: string;
  readonly untrusted: true;
  readonly source: IndependentInboxEntry["source"];
  readonly contentUntil: number;
}

const CONTEXT_KEYS = ["optedIn", "unlocked", "muted", "privateMode", "credentialPrompt", "userSpeaking", "assistantAudible",
  "waitingForReply", "safePause", "activeSession", "offlinePermission"] as const;

export function noticeContextAllowed(value: unknown, origin: symbol | null): boolean {
  const context = fields(value, CONTEXT_KEYS);
  if (context === null || CONTEXT_KEYS.some((key) => key !== "activeSession" && typeof context[key] !== "boolean")) return false;
  return context["optedIn"] === true && context["unlocked"] === true && context["safePause"] === true &&
    context["muted"] === false && context["privateMode"] === false && context["credentialPrompt"] === false &&
    context["userSpeaking"] === false && context["assistantAudible"] === false && context["waitingForReply"] === false &&
    (context["activeSession"] === null ? context["offlinePermission"] === true :
      origin !== null && context["activeSession"] === origin);
}

export function inboxEntry(record: IndependentRecord, now: number, currentProcess: boolean): IndependentInboxEntry {
  return Object.freeze({
    job: record.job, requestId: record.requestId, label: record.label, state: record.state,
    unresolved: record.unresolved, failure: record.failure,
    source: Object.freeze({ adapter: record.adapter, version: record.adapterVersion }),
    observedAt: now, createdAt: record.createdAt, deadlineAt: record.deadlineAt, contentUntil: record.contentUntil,
    metadataUntil: record.metadataUntil, currentProcess, resultAvailable: record.pendingResult !== null,
    resultId: record.pendingResult, notice: record.notice ?? null,
  });
}

/** Validate once before the writer wait. Captures no caller object or raw input. */
export function freezeInboxQuery(value: unknown): IndependentInboxQuery | null {
  const query = fields(value);
  if (query === null || Object.keys(query).some((key) => !["job", "topic", "day", "timeZone"].includes(key)) ||
    (query["job"] !== undefined && (typeof query["job"] !== "string" || !UUID.test(query["job"]))) ||
    (query["topic"] !== undefined && (typeof query["topic"] !== "string" || !CODE.test(query["topic"]))) ||
    ((query["day"] === undefined) !== (query["timeZone"] === undefined))) return null;
  if (query["day"] !== undefined) {
    const day = query["day"];
    const zone = query["timeZone"];
    if (typeof day !== "string" || !["today", "yesterday"].includes(day) && !validDay(day) ||
      typeof zone !== "string" || zone.length > 128) return null;
    try { new Intl.DateTimeFormat("en", { timeZone: zone }).format(0); } catch { return null; }
  }
  return Object.freeze({ ...query });
}

export function lookupInbox(entries: readonly IndependentInboxEntry[], query: IndependentInboxQuery, now: number): IndependentInboxLookup {
  const zone = query.timeZone;
  let day = query.day;
  if (zone !== undefined && (day === "today" || day === "yesterday")) {
    const today = calendarDay(now, zone);
    // Arithmetic on the date's components, not elapsed hours in the user's time zone.
    day = day === "today" ? today : new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  }
  const found = entries.filter((entry) => (query.job === undefined || entry.job === query.job) &&
    (query.topic === undefined || entry.label.includes(query.topic)) &&
    (day === undefined || zone !== undefined && calendarDay(entry.createdAt, zone) === day));
  const filtered = Object.keys(query).length !== 0;
  return Object.freeze({ status: !filtered ? "list" : found.length === 0 ? "none" : found.length === 1 ? "match" : "ambiguous",
    observedAt: now, entries: Object.freeze(found) });
}

function calendarDay(time: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(time);
  const part = (type: string): string => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function validDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const time = Date.parse(`${day}T12:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}
