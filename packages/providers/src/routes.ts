import type { ProviderDestination } from "@jarvis/configuration";

/**
 * How well a route's plain voice conversation is established.
 * - `live-verified-once`: one earlier live trial produced a started session, audio and
 *   transcripts on this route and model (docs/providers/typescript-live.md).
 * - `documented`: only the provider's public documentation describes it. No Jarvis evidence.
 */
export type ConversationEvidence = "live-verified-once" | "documented";

/**
 * What a voice route can do in this version. Structured calls, tool output and Responses
 * delegation are `unsupported` on every route: no live check has shown that a result becomes
 * audible, so the adapter never requests them and fails closed if the provider sends them.
 */
export interface VoiceRouteCapabilities {
  readonly conversation: ConversationEvidence;
  readonly structuredCalls: "unsupported";
  readonly toolOutput: "unsupported";
  readonly responsesDelegation: "unsupported";
}

/**
 * Which remote ICE candidate addresses an answer may name. Every published route uses
 * `public`: a provider answer may not point the peer at loopback, private, link-local,
 * multicast or reserved addresses.
 */
export type CandidateScope = "public" | "local";

/** One closed endpoint mapping. Internal: callers select routes by destination only. */
export interface LiveRoute {
  readonly provider: string;
  readonly environment: string;
  /** Full HTTPS URL of the create-session endpoint. Never derived from input. */
  readonly sessionsUrl: string;
  readonly models: Readonly<Record<string, ConversationEvidence>>;
  readonly candidates: CandidateScope;
}

/**
 * The closed route table. Each route has its own destination, so its own credential and its
 * own consent; nothing falls back from one route to another.
 * - `opencode/hosted`: OpenCode forwards GPT-Live through its own account
 *   (opencode `packages/ai/src/experimental/realtime.ts`, base `/inference/openai/v1`).
 * - `openai/direct`: OpenAI's documented `POST /v1/live/sessions`.
 */
const ROUTES: readonly LiveRoute[] = Object.freeze([
  Object.freeze({
    provider: "opencode",
    environment: "hosted",
    sessionsUrl: "https://opencode.ai/inference/openai/v1/live/sessions",
    models: Object.freeze({ "gpt-live-1": "documented", "gpt-live-1.1": "live-verified-once" }),
    candidates: "public",
  }),
  Object.freeze({
    provider: "openai",
    environment: "direct",
    sessionsUrl: "https://api.openai.com/v1/live/sessions",
    models: Object.freeze({ "gpt-live-1": "documented", "gpt-live-1.1": "documented" }),
    candidates: "public",
  }),
] satisfies LiveRoute[]);

/** A route plus the model chosen on it. */
export interface ResolvedRoute {
  readonly route: LiveRoute;
  readonly model: string;
  readonly capabilities: VoiceRouteCapabilities;
}

/** The route serving `destination`, or `undefined` when no voice route matches exactly. */
export function resolveRoute(destination: ProviderDestination): ResolvedRoute | undefined {
  if (destination.role !== "voice") {
    return undefined;
  }
  const route = ROUTES.find(
    (candidate) => candidate.provider === destination.provider && candidate.environment === destination.environment,
  );
  if (route === undefined || !Object.hasOwn(route.models, destination.model)) {
    return undefined;
  }
  const conversation = route.models[destination.model];
  if (conversation === undefined) {
    return undefined;
  }
  return Object.freeze({ route, model: destination.model, capabilities: capabilitiesFor(conversation) });
}

/** What the voice route serving `destination` can do, or `undefined` when none serves it. */
export function voiceCapabilitiesFor(destination: ProviderDestination): VoiceRouteCapabilities | undefined {
  return resolveRoute(destination)?.capabilities;
}

/** A selectable voice route, for setup screens. Contains no URL or credential. */
export interface VoiceRouteOption {
  readonly provider: string;
  readonly environment: string;
  readonly model: string;
  readonly capabilities: VoiceRouteCapabilities;
}

/** Every selectable voice route and model, in a stable order. */
export function voiceRouteOptions(): readonly VoiceRouteOption[] {
  return Object.freeze(
    ROUTES.flatMap((route) =>
      Object.entries(route.models).map(([model, conversation]) =>
        Object.freeze({
          provider: route.provider,
          environment: route.environment,
          model,
          capabilities: capabilitiesFor(conversation),
        }),
      ),
    ),
  );
}

function capabilitiesFor(conversation: ConversationEvidence): VoiceRouteCapabilities {
  return Object.freeze({
    conversation,
    structuredCalls: "unsupported",
    toolOutput: "unsupported",
    responsesDelegation: "unsupported",
  });
}
