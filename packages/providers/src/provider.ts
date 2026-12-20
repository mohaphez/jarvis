import { sameDestination, type ProviderDestination } from "@jarvis/configuration";
import {
  type MonotonicClock,
  SESSION_BOUNDS,
  systemClock,
  type VoiceConnection,
  type VoiceConnectRequest,
  type VoiceProvider,
  type VoiceProviderResolver,
} from "@jarvis/core";

import type { ClientActionHandler } from "./client-action.js";
import { claimCoachConnection, type CoachConnection, currentCoach, reviewedCoachGuidance } from "./coach.js";
import {
  CLIENT_ACTION_INSTRUCTIONS, coachInstructions, CONVERSATION_INSTRUCTIONS,
  type LocalCapabilities, localConversationInstructions, timerStatusText, withConversationMemory,
} from "./instructions.js";
import { type DiagnosticsSink, LiveSession } from "./live-session.js";
import { PeerProcess } from "./peer-process.js";
import { type ResolvedRoute, resolveRoute } from "./routes.js";
import { createSession, type Fetch, isUsableSecret } from "./signaling.js";

/**
 * Returns a short-lived credential for exactly `destination`, read from OS storage by the
 * caller. It runs in the provider's (parent) process; the key is used for one signaling
 * request and never reaches the peer process, events or diagnostics. Throwing or returning
 * anything other than a header-safe string denies the connection before any media starts.
 */
export type SecretReader = (destination: ProviderDestination, signal: AbortSignal) => Promise<string>;

export interface VoiceProviderOptions {
  readonly readSecret: SecretReader;
  /** Signaling transport. Defaults to the platform `fetch`; offline journeys inject a synthetic one. */
  readonly fetch?: Fetch;
  readonly clock?: MonotonicClock;
  /**
   * Receives each connection attempt's numeric diagnostics once, including attempts that fail
   * before a connection exists. Off unless supplied.
   */
  readonly diagnostics?: DiagnosticsSink;
  /** Trusted local host only. Omit to keep plain conversation with no action proposals. */
  readonly clientAction?: ClientActionHandler;
  /** Fixed installed local proposal guidance; never advertises delegated tool access. */
  readonly localCapabilities?: LocalCapabilities;
  /** One claimed explicit practice start. Never a saved or next-session default. */
  readonly coach?: CoachConnection;
}

/**
 * Resolver for the engine. Maps only exact voice destinations in the closed route table;
 * every other destination, including any reasoning-role selection, is unsupported. Each
 * route stands alone: no fallback to another route, model or delegation mode.
 */
export function createVoiceProviderResolver(options: VoiceProviderOptions): VoiceProviderResolver {
  if (typeof options.readSecret !== "function") {
    throw new TypeError("a secret reader is required");
  }
  if (options.clientAction !== undefined && typeof options.clientAction !== "function") {
    throw new TypeError("clientAction must be a trusted host callback");
  }
  let attempts = 0;
  const settings: LiveSettings = {
    readSecret: options.readSecret,
    fetch: options.fetch ?? fetch,
    clock: options.clock ?? systemClock,
    diagnostics: options.diagnostics,
    clientAction: options.clientAction,
    localCapabilities: options.localCapabilities,
    instructions: options.localCapabilities === undefined
      ? options.clientAction === undefined ? CONVERSATION_INSTRUCTIONS : CLIENT_ACTION_INSTRUCTIONS
      : localConversationInstructions(options.localCapabilities),
    coach: options.coach,
    nextAttempt: () => ++attempts,
  };
  return (destination) => {
    const resolved = resolveRoute(destination);
    const memory = settings.localCapabilities?.memory;
    if (memory !== undefined && !sameDestination(memory.destination, destination)) return undefined;
    return resolved === undefined ? undefined : new LiveVoiceProvider(resolved, settings);
  };
}

interface LiveSettings {
  readonly readSecret: SecretReader;
  readonly fetch: Fetch;
  readonly clock: MonotonicClock;
  readonly diagnostics: DiagnosticsSink | undefined;
  readonly clientAction: ClientActionHandler | undefined;
  readonly localCapabilities: LocalCapabilities | undefined;
  readonly instructions: string;
  readonly coach: CoachConnection | undefined;
  /** Numbers this resolver's attempts in call order, so a late report never replaces a newer one. */
  readonly nextAttempt: () => number;
}

/**
 * GPT-Live over WebRTC with client delegation and no tools. An optional trusted local host
 * reviews action proposals. The resolver is the entry point for published routes.
 */
export class LiveVoiceProvider implements VoiceProvider {
  readonly #resolved: ResolvedRoute;
  readonly #settings: LiveSettings;

  constructor(resolved: ResolvedRoute, settings: LiveSettings) {
    this.#resolved = resolved;
    this.#settings = settings;
  }

  /**
   * Order: credential, peer offer, signaling, answer. Each step is bounded by one absolute
   * deadline from the call (`SESSION_BOUNDS.startMs`) and by the session's abort signal. A
   * failure at any step kills the peer and rejects; nothing reconnects. Each step records its
   * stage and, on failure, its outcome for the attempt's diagnostics.
   */
  async connect(request: VoiceConnectRequest): Promise<VoiceConnection> {
    const { clock } = this.#settings;
    const coach = this.#settings.coach;
    const attempt = new AbortController();
    const abort = (): void => {
      attempt.abort();
    };
    // A function, not a narrowed property: callbacks may abort between any two steps.
    const aborted = (): boolean => attempt.signal.aborted;
    request.signal.addEventListener("abort", abort, { once: true });
    coach?.signal.addEventListener("abort", abort, { once: true });
    const deadline = clock.setTimer(SESSION_BOUNDS.startMs, abort);
    if (request.signal.aborted) {
      abort();
    }
    const session = new LiveSession(
      request, clock, this.#settings.diagnostics, abort, this.#settings.nextAttempt(), this.#settings.clientAction,
      this.#settings.localCapabilities,
    );
    let peer: PeerProcess | undefined;
    const check = (): void => {
      if (aborted() || (coach !== undefined && !currentCoach(coach, request.destination))) {
        abort();
        throw new Error("connection abandoned");
      }
    };
    try {
      if (coach !== undefined && !claimCoachConnection(coach, request.destination)) throw new Error("Coach unavailable");
      check();
      const memory = this.#settings.localCapabilities?.memory;
      if (memory !== undefined && !sameDestination(memory.destination, request.destination)) throw new Error("conversation_destination_changed");
      const original = memory === undefined ? this.#settings.instructions :
        withConversationMemory(this.#settings.instructions, memory.previous);
      if (coach !== undefined) {
        reviewedCoachGuidance(await guard(coach.readGuidance(attempt.signal), attempt.signal));
        check();
      }
      const secret = await guard(this.#readSecret(request.destination, attempt.signal, session), attempt.signal);
      check();
      session.reached("credential");
      let offered: (sdp: string) => void = () => undefined;
      const offer = new Promise<string>((resolve) => {
        offered = resolve;
      });
      peer = new PeerProcess({
        offer: (sdp) => {
          offered(sdp);
        },
        open: () => {
          session.onChannelOpen();
        },
        message: (text) => {
          session.onMessage(text);
        },
        audio: (samples) => {
          session.onAudio(samples);
        },
        failed: () => {
          session.peerFailed();
          abort();
        },
      });
      const sdp = await guard(offer, attempt.signal);
      check();
      session.reached("offer");
      const guidance = coach === undefined ? undefined :
        reviewedCoachGuidance(await guard(coach.readGuidance(attempt.signal), attempt.signal));
      check();
      let instructions = guidance === undefined ? original : coachInstructions(original, guidance);
      if (memory?.timerStatus !== undefined) {
        instructions += "\nTimer snapshot at connection only: " + timerStatusText(memory.timerStatus()) +
          " This is trusted module state at connection. If a timer finished, say so plainly when asked. For a current status question request one read-only client delegation. Never use the snapshot to confirm a new start.";
      }
      check();
      // Fetch and the bounded body read both observe the attempt signal.
      const result = await guard(createSession(
        this.#settings.fetch,
        this.#resolved,
        instructions,
        sdp,
        secret,
        attempt.signal,
        (status) => {
          session.signaled(status, null);
        },
        coach === undefined && this.#settings.localCapabilities?.timerVoice?.greeting === true ? "timer-finished" : undefined,
      ), attempt.signal);
      check();
      session.signaled(result.httpStatus, result.candidates);
      if (!result.ok) {
        session.settle(result.outcome);
        session.fail(result.failure);
        throw new Error("session was not created");
      }
      session.attach(peer, result.sessionId);
      peer.answer(result.answer);
      if (aborted() || session.ended) {
        throw new Error("connection abandoned");
      }
      return session;
    } catch (error) {
      peer?.kill();
      session.abandon();
      throw coach !== undefined ? new Error("Coach session unavailable") :
        error instanceof Error ? error : new Error("connection failed");
    } finally {
      deadline.cancel();
      request.signal.removeEventListener("abort", abort);
      coach?.signal.removeEventListener("abort", abort);
    }
  }

  async #readSecret(destination: ProviderDestination, signal: AbortSignal, session: LiveSession): Promise<string> {
    let secret: unknown;
    try {
      secret = await this.#settings.readSecret(destination, signal);
    } catch {
      secret = undefined;
    }
    if (!isUsableSecret(secret)) {
      if (!signal.aborted) {
        session.settle("credential_unavailable");
      }
      throw new Error("credential unavailable");
    }
    return secret;
  }
}

/** Settle with `promise`, or reject as soon as `signal` aborts. One listener, removed after. */
function guard<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error("failed"));
      },
    );
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      onAbort();
    }
  });
}
