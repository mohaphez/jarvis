import { type ProviderSelection, SESSION_LIMITS } from "@jarvis/configuration";
import type { ConversationStatus } from "@jarvis/conversation";
import { VOICE_START_LIMITS } from "@jarvis/core";
import type { ParseResult } from "@jarvis/sdk";
import { validate } from "@jarvis/sdk/validation";
import { freezeDestination } from "@jarvis/security";
import { z } from "zod";

import { END_TEXT, FAILURE_TEXT, FINALIZATION_TEXT, type Refusal, REFUSAL_TEXT, STATE_TEXT } from "./copy.js";

/**
 * The one command contract. The same names, parsing and answers serve commands typed in the
 * running Jarvis terminal and commands sent from another terminal over the same-user control
 * socket. Nothing in it names a program, path or argument: a request selects one fixed command.
 */
export const SESSION_COMMANDS = {
  start: "Start a conversation now.",
  stop: "End the conversation (the same as saying “sleep”).",
  "stop-talking": "Stop the reply that is playing. The conversation continues.",
  mute: "Close the microphone and end any conversation.",
  unmute: "Allow the microphone again. It opens only for a conversation or standby; this never starts one.",
  standby: "Listen on this computer for “Hey Jarvis” (needs --wake-models).",
  status: "Show the current state.",
  usage: "Show this run's accepted starts, limits, connected time and latest closure; no charge estimate.",
  diagnostics: "Show numeric diagnostics, when they are enabled.",
  shutdown: "End any conversation and stop Jarvis.",
} as const satisfies Readonly<Record<string, string>>;

export type SessionCommand = keyof typeof SESSION_COMMANDS;

export const CONTROL_VERSION = 1;

export interface ControlRequest {
  readonly version: typeof CONTROL_VERSION;
  readonly command: SessionCommand;
}

/** A value that must be one of `table`'s keys; the copy tables are the value lists. */
function keyOf<T extends string>(table: Readonly<Record<T, unknown>>): z.ZodType<T> {
  return z.custom<T>((value) => typeof value === "string" && Object.hasOwn(table, value), { error: "invalid_value" });
}

const commandSchema = keyOf<SessionCommand>(SESSION_COMMANDS);

const requestSchema = z.strictObject({
  version: z.literal(CONTROL_VERSION),
  command: commandSchema,
});

export function parseControlRequest(input: unknown): ParseResult<ControlRequest> {
  return validate(requestSchema, input);
}

/** The command a typed word names, or `undefined`. */
export function commandNamed(word: string): SessionCommand | undefined {
  return Object.hasOwn(SESSION_COMMANDS, word) ? (word as SessionCommand) : undefined;
}

/** The voice route as the profile selects it. Validated with the profile's own destination rules. */
const voiceSchema = z.custom<ProviderSelection>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 3 &&
    freezeDestination({ ...value, role: "voice" }) !== null,
  { error: "invalid_destination" },
);

const counter = z.number();
const counterName = z.string().regex(/^[A-Za-z]{1,48}$/);
const counters = z.record(counterName, counter);

/** Numeric diagnostics only: a fixed outline of named counters, no text. */
const diagnosticsSchema = z.strictObject({
  engine: counters,
  voice: counters.nullable(),
  provider: counters.nullable(),
  host: z.record(counterName, z.union([counter, counters])),
});

export type Diagnostics = z.output<typeof diagnosticsSchema>;

const sessionEndSchema = z.strictObject({
  session: z.int().min(0),
  reason: keyOf(END_TEXT),
  failure: keyOf(FAILURE_TEXT).nullable(),
  finalization: keyOf(FINALIZATION_TEXT),
  connectedMs: z.number().min(0),
});

const usageSchema = z.strictObject({
  startsUsed: z.int().min(0),
  maxStarts: z.int().min(VOICE_START_LIMITS.minimum).max(VOICE_START_LIMITS.maximum).nullable(),
  startsRemaining: z.int().min(0).max(VOICE_START_LIMITS.maximum).nullable(),
  maxSessionSeconds: z.int().min(SESSION_LIMITS.maxSessionSeconds.minimum).max(SESSION_LIMITS.maxSessionSeconds.maximum),
  idleSeconds: z.int().min(SESSION_LIMITS.idleSeconds.minimum).max(SESSION_LIMITS.idleSeconds.maximum),
  connectedMs: z.number().min(0),
  lastEnd: sessionEndSchema.nullable(),
}).refine((value) => value.idleSeconds < value.maxSessionSeconds &&
  (value.maxStarts === null ? value.startsRemaining === null :
    value.startsUsed <= value.maxStarts && value.startsRemaining === value.maxStarts - value.startsUsed),
{ error: "invalid_usage" });

const statusSchema = z.strictObject({
  voice: voiceSchema.nullable(),
  state: keyOf(STATE_TEXT),
  session: z.int().min(0).nullable(),
  standby: z.boolean(),
  muted: z.boolean(),
  userSpeaking: z.boolean(),
  assistantAudible: z.boolean(),
  waitingForReply: z.boolean(),
  openWork: z.int().min(0),
  lastEnd: sessionEndSchema.nullable(),
  shutDown: z.boolean(),
});

/** What any client may see: the configured route and safe state. No text or credentials. */
export type StatusView = z.output<typeof statusSchema>;

const resultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("started"), session: z.int().min(0) }),
  z.strictObject({ kind: z.literal("refused"), reason: keyOf<Refusal>(REFUSAL_TEXT) }),
  z.strictObject({ kind: z.literal("done") }),
  z.strictObject({ kind: z.literal("diagnostics"), diagnostics: diagnosticsSchema.nullable() }),
  z.strictObject({ kind: z.literal("usage"), usage: usageSchema }),
  z.strictObject({ kind: z.literal("shutting_down") }),
]);

export type CommandResult = z.output<typeof resultSchema>;

const responseSchema = z.strictObject({ result: resultSchema, status: statusSchema });

export type CommandResponse = z.output<typeof responseSchema>;

/** Validate an answer from the control socket before showing anything from it. */
export function parseCommandResponse(input: unknown): ParseResult<CommandResponse> {
  return validate(responseSchema, input);
}

/** The host's numeric diagnostics in the contract's shape, or `null` when off or malformed. */
export function diagnosticsView(diagnostics: unknown): Diagnostics | null {
  if (diagnostics === null) {
    return null;
  }
  const parsed = validate(diagnosticsSchema, diagnostics);
  return parsed.ok ? parsed.value : null;
}

export function statusView(voice: ProviderSelection | null, status: ConversationStatus): StatusView {
  return {
    voice: voice === null ? null : { provider: voice.provider, environment: voice.environment, model: voice.model },
    state: status.state,
    session: status.session,
    standby: status.standby,
    muted: status.muted,
    userSpeaking: status.userSpeaking,
    assistantAudible: status.assistantAudible,
    waitingForReply: status.waitingForReply,
    openWork: status.openWork,
    lastEnd: status.lastEnd,
    shutDown: status.shutDown,
  };
}
