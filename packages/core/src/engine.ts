import {
  destinationOf,
  parseProfile,
  type Profile,
  type ProviderDestination,
  sameDestination,
} from "@jarvis/configuration";

import { SESSION_BOUNDS } from "./bounds.js";
import { type MonotonicClock, systemClock, type Timer } from "./clock.js";
import { SessionIdle } from "./idle.js";
import { bindCapture, bindPlayback } from "./media.js";
import type {
  ActivitySignal,
  AudioCapture,
  AudioPlayback,
  ConnectionPolicy,
  LocalVoice,
  ProviderEvent,
  ProviderFailure,
  Releasable,
  VoiceConnection,
  VoiceProvider,
  VoiceProviderResolver,
  WorkTicket,
} from "./ports.js";
import { type Speaker, type TranscriptEntry, TranscriptLog } from "./transcript.js";
import { effectiveVoiceLimits, type VoiceLimits, type VoiceSessionEnd, type VoiceUsage, type VoiceUsageOptions } from "./usage.js";

/**
 * - `disarmed`: no capture, no session.
 * - `standby`: local wake detection only, no session.
 * - `muted`: capture closed, including wake detection. Start is refused.
 * - `connecting`: authorizing and connecting a new session.
 * - `active`: the provider confirmed the session.
 * - `revoking`: the session is invalidated and its resources are closing.
 */
export type EngineState = "disarmed" | "standby" | "muted" | "connecting" | "active" | "revoking";

/** Why a session ended. */
export type EndReason =
  | "stop"
  | "mute"
  | "disarm"
  | "consent_denied"
  | "device_failed"
  | "connect_failed"
  | "start_timeout"
  | "protocol_violation"
  | "provider_closed"
  | "provider_failed"
  | "transcript_limit"
  | "idle"
  | "max_duration";

export type StateReason = "arm" | "disarm" | "mute" | "unmute" | "explicit" | "wake" | "started" | "usage_exhausted" | EndReason;

/**
 * `interrupted`: another command (mute, disarm, stop, start) ran from inside an adapter callback
 * while this start was in progress; the newer command's outcome stands.
 */
export type StartRejection = "muted" | "busy" | "not_configured" | "provider_unavailable" | "interrupted" | "usage_exhausted";

export type StartResult =
  | { readonly accepted: true; readonly session: number }
  | { readonly accepted: false; readonly reason: StartRejection };

/** How the provider side of an ended session was finalized. */
export type Finalization = "confirmed" | "unconfirmed" | "not_connected";

/**
 * Events for clients such as the CLI. `session` is the generation number of the session the
 * event concerns, or `null` for state changes outside a session. Transcript events carry
 * private text: keep them in memory only.
 */
export type SessionEvent =
  | {
      readonly type: "state";
      readonly state: EngineState;
      readonly reason: StateReason;
      readonly session: number | null;
    }
  | { readonly type: "transcript"; readonly session: number; readonly speaker: Speaker; readonly text: string }
  | { readonly type: "activity"; readonly session: number; readonly activity: SessionActivity }
  | { readonly type: "check-in"; readonly session: number }
  | {
      readonly type: "ended";
      readonly session: number;
      readonly reason: EndReason;
      readonly failure: ProviderFailure | null;
      readonly finalization: Finalization;
      /** Connected elapsed time, excluding connection setup and close teardown. */
      readonly connectedMs: number;
    };

export type SessionListener = (event: SessionEvent) => void;

/**
 * Typed boundaries of local activity, emitted once per transition, never per frame:
 * - `user-speech-started` / `user-speech-ended`: a confirmed local speech segment began or
 *   ended. Only adapters that report `speech-ended` produce the end boundary.
 * - `assistant-audible` / `assistant-interrupted` / `assistant-drained`: audible playback began,
 *   local speech interrupted audible playback, or every audible sample played or was discarded.
 */
export type SessionActivity = "user-speech-started" | "user-speech-ended" | "assistant-audible" | "assistant-interrupted" | "assistant-drained";

/** Numeric state only; no text, identifiers or destinations beyond the configured route. */
export interface EngineSnapshot {
  readonly state: EngineState;
  readonly generation: number;
  readonly armed: boolean;
  readonly muted: boolean;
  readonly destination: ProviderDestination | null;
  readonly openWork: number;
  readonly playbackPending: boolean;
  /** A confirmed local speech segment is in progress. */
  readonly userSpeaking: boolean;
  readonly transcriptBytes: number;
  readonly transcriptEntries: number;
  /** Events and late results dropped because their session had ended. */
  readonly staleEvents: number;
  /** Connections that completed after their session ended and were closed unused. */
  readonly lateConnections: number;
  /** Exceptions thrown by adapters or listeners and contained by the engine. */
  readonly faults: number;
}

export interface SessionEngineOptions extends VoiceUsageOptions {
  readonly profile: Profile;
  readonly voice: LocalVoice;
  readonly providers: VoiceProviderResolver;
  readonly policy: ConnectionPolicy;
  /** Emit one local check-in five seconds before idle expiry. Off by default. */
  readonly checkIn?: boolean;
  readonly clock?: MonotonicClock;
}

interface OpenWork {
  readonly abort: AbortController;
  readonly timer: Timer;
}

/** Everything one session owns. Dropped as a whole when the session ends. */
interface LiveSession {
  readonly generation: number;
  /** Run synchronously at invalidation; ends waiting capture reads. Removable per listener. */
  readonly invalidation: Set<() => void>;
  readonly destination: ProviderDestination;
  readonly abort: AbortController;
  readonly deadlines: Timer[];
  readonly transcript: TranscriptLog;
  readonly work: Set<OpenWork>;
  readonly idle: SessionIdle;
  capture: AudioCapture | undefined;
  playback: AudioPlayback | undefined;
  connection: VoiceConnection | undefined;
  started: boolean;
  playbackPending: boolean;
  userSpeaking: boolean;
  failure: ProviderFailure | null;
}

const MAX_LISTENERS = 32;
/** Wake acquisitions attempted per reconciliation before failing closed without wake. */
const MAX_WAKE_ATTEMPTS = 3;
const SPEAKERS: ReadonlySet<string> = new Set<Speaker>(["user", "assistant"]);
const FAILURES: ReadonlySet<string> = new Set<ProviderFailure>([
  "authentication",
  "quota",
  "expired",
  "transport",
  "protocol",
  "identity_ledger_full",
  "unavailable",
]);

/**
 * Owns the voice session lifecycle for one profile. UI-independent: clients send commands and
 * subscribe to events. Plain conversation needs only a voice route and connection consent;
 * no module, catalog or second model takes part.
 *
 * Guarantees:
 * - Nothing connects before the policy allows the exact configured destination.
 * - Ending a session invalidates it synchronously before any cleanup or await: capture is
 *   released, playback flushed, pending work aborted and transcript text cleared, in that
 *   order. Provider close is then bounded by the close deadlines.
 * - Events, activity, work results and connections from an ended session are discarded.
 * - Nothing reconnects automatically. Only `start` or a local wake opens a session.
 * - The maximum duration is absolute from start. Idle counts only genuine user activity and
 *   audible playback. Transcript fragments, silent media and pending work never extend it.
 */
export class SessionEngine {
  readonly #profile: Profile;
  readonly #voice: LocalVoice;
  readonly #providers: VoiceProviderResolver;
  readonly #policy: ConnectionPolicy;
  readonly #clock: MonotonicClock;
  readonly #checkIn: boolean;
  readonly #limits: VoiceLimits;
  readonly #listeners = new Set<SessionListener>();

  #state: EngineState = "disarmed";
  #generation = 0;
  #armed = false;
  #muted = false;
  #wake: Releasable | undefined;
  /**
   * Advanced by every command that changes mute, wake or session ownership. A command that
   * calls out to an adapter compares it afterwards: if a nested command ran, the newer outcome
   * stands and the outer command releases what it acquired instead of adopting it.
   */
  #transition = 0;
  /** True while `armWake` runs; a nested reconciliation defers to the outer one. */
  #acquiringWake = false;
  #live: LiveSession | undefined;
  #ending: { readonly live: LiveSession; readonly completion: Promise<void> } | undefined;
  #staleEvents = 0;
  #lateConnections = 0;
  #faults = 0;
  #startsUsed = 0;
  #connectedMs = 0;
  #lastEnd: VoiceSessionEnd | null = null;

  constructor(options: SessionEngineOptions) {
    const profile = parseProfile(options.profile);
    if (!profile.ok) {
      throw new TypeError("SessionEngine requires a valid profile");
    }
    // Missing safety boundaries deny construction rather than default to allow.
    if (typeof options.policy.authorizeConnection !== "function") {
      throw new TypeError("SessionEngine requires a connection policy");
    }
    this.#profile = profile.value;
    this.#limits = effectiveVoiceLimits(profile.value, options);
    this.#voice = options.voice;
    this.#providers = options.providers;
    this.#policy = options.policy;
    this.#clock = options.clock ?? systemClock;
    this.#checkIn = options.checkIn ?? false;
  }

  get state(): EngineState {
    return this.#state;
  }

  /** Shared admission preflight. The claim itself remains synchronous inside start. */
  get startsExhausted(): boolean {
    return this.#limits.maxStarts !== null && this.#startsUsed >= this.#limits.maxStarts;
  }

  /** Latest immutable closure observation. Reading it does not sample the live clock. */
  get lastEnd(): VoiceSessionEnd | null {
    return this.#lastEnd;
  }

  usage(): VoiceUsage {
    return Object.freeze({
      ...this.#limits,
      startsUsed: this.#startsUsed,
      startsRemaining: this.#limits.maxStarts === null ? null : this.#limits.maxStarts - this.#startsUsed,
      connectedMs: this.#connectedMs + (this.#live?.idle.connectedMs() ?? 0),
      lastEnd: this.#lastEnd,
    });
  }

  subscribe(listener: SessionListener): () => void {
    if (this.#listeners.size >= MAX_LISTENERS) {
      throw new RangeError("too many session listeners");
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Enable local wake detection. Refused while muted. */
  arm(): boolean {
    if (this.#muted || this.startsExhausted) {
      return false;
    }
    this.#transition++;
    this.#armed = true;
    if (this.#state === "disarmed") {
      this.#rest("arm");
    }
    return this.#armed;
  }

  /** Disable wake detection and end any session. */
  disarm(): Promise<void> {
    this.#transition++;
    this.#armed = false;
    this.#releaseWake();
    if (this.#live !== undefined) {
      return this.#end("disarm");
    }
    if (this.#state === "standby") {
      this.#setState("disarmed", "disarm", null);
    }
    return this.#settled();
  }

  /** Open a session with the configured voice destination. Progress arrives as events. */
  start(): StartResult {
    return this.#start("explicit");
  }

  /** End the current session. Repeated calls share one revocation. */
  stop(): Promise<void> {
    return this.#live === undefined ? this.#settled() : this.#end("stop");
  }

  /** Close capture, including wake detection, and end any session. Takes priority over start. */
  mute(): Promise<void> {
    this.#transition++;
    this.#muted = true;
    this.#releaseWake();
    if (this.#live !== undefined) {
      return this.#end("mute");
    }
    if (this.#state === "standby" || this.#state === "disarmed") {
      this.#setState("muted", "mute", null);
    }
    return this.#settled();
  }

  /** Return to standby when armed, otherwise to disarmed. Never starts a session. */
  unmute(): void {
    if (!this.#muted) {
      return;
    }
    this.#transition++;
    this.#muted = false;
    if (this.#state === "muted") {
      this.#rest("unmute");
    }
  }

  /** Record a genuine client interaction or bounded whole user phrase as session activity. */
  interact(): void {
    const live = this.#live;
    if (live?.started === true) {
      this.#touch(live);
    }
  }

  /**
   * Stop the reply that is playing in the active session, for example on a spoken "stop talking":
   * the device playback discards queued audio and, when it supports a hold, the rest of that
   * reply. Never ends the session. Returns `false` when no started session has playback.
   */
  silenceReply(): boolean {
    const live = this.#live;
    const playback = live?.started === true ? live.playback : undefined;
    if (live === undefined || playback === undefined) {
      return false;
    }
    this.#safely(() => {
      if (typeof playback.silence === "function") {
        playback.silence();
      } else {
        playback.flush();
      }
    });
    return this.#isCurrent(live);
  }

  /**
   * The host learned that session capture or playback failed after it opened (the adapter's
   * asynchronous fault report). Ends the session with `device_failed`; repeated calls share it.
   */
  deviceFailed(): Promise<void> {
    return this.#live === undefined ? this.#settled() : this.#end("device_failed");
  }

  /** Open pending work for the active session, for example a job. See {@link WorkTicket}. */
  beginWork(): WorkTicket | undefined {
    return this.#live === undefined ? undefined : this.#beginWork(this.#live);
  }

  /** Session-only transcript of the active session, each speaker in arrival order. */
  transcript(): readonly TranscriptEntry[] {
    return this.#live?.transcript.entries() ?? [];
  }

  snapshot(): EngineSnapshot {
    const live = this.#live;
    return Object.freeze({
      state: this.#state,
      generation: this.#generation,
      armed: this.#armed,
      muted: this.#muted,
      destination: live?.destination ?? null,
      openWork: live?.work.size ?? 0,
      playbackPending: live?.playbackPending ?? false,
      userSpeaking: live?.userSpeaking ?? false,
      transcriptBytes: live?.transcript.bytes ?? 0,
      transcriptEntries: live?.transcript.size ?? 0,
      staleEvents: this.#staleEvents,
      lateConnections: this.#lateConnections,
      faults: this.#faults,
    });
  }

  #start(trigger: "explicit" | "wake"): StartResult {
    if (this.#muted) {
      return { accepted: false, reason: "muted" };
    }
    if (this.#live !== undefined || (this.#state !== "standby" && this.#state !== "disarmed")) {
      return { accepted: false, reason: "busy" };
    }
    if (this.startsExhausted) {
      return { accepted: false, reason: "usage_exhausted" };
    }
    const destination = destinationOf(this.#profile, "voice");
    if (destination === null) {
      return { accepted: false, reason: "not_configured" };
    }
    // The resolver and the wake release are adapter callbacks that may run any command.
    const transition = ++this.#transition;
    const provider = this.#resolveProvider(destination);
    if (transition !== this.#transition) {
      return this.#interrupted();
    }
    if (provider === undefined) {
      return { accepted: false, reason: "provider_unavailable" };
    }
    this.#releaseWake();
    if (transition !== this.#transition) {
      // The wake handle is gone; restore whatever resting state the newer command calls for.
      // Reconciliation itself preserves any session that the newer command started.
      this.#rest(trigger);
      return this.#interrupted();
    }

    // Available -> claimed -> permanently consumed, even if consent or connection fails.
    // Publish ownership before the injected clock or any listener can re-enter.
    this.#startsUsed++;
    const generation = ++this.#generation;
    const live: LiveSession = {
      generation,
      invalidation: new Set(),
      destination,
      abort: new AbortController(),
      deadlines: [],
      transcript: new TranscriptLog(),
      work: new Set(),
      idle: new SessionIdle({
        clock: this.#clock,
        idleMs: this.#idleMs(),
        checkIn: this.#checkIn,
        onCheckIn: () => {
          if (this.#live?.generation === generation) {
            this.#emit({ type: "check-in", session: generation });
          }
        },
        onIdle: () => {
          if (this.#live?.generation === generation) {
            this.#endIfCurrent(this.#live, "idle");
          }
        },
      }),
      capture: undefined,
      playback: undefined,
      connection: undefined,
      started: false,
      playbackPending: false,
      userSpeaking: false,
      failure: null,
    };
    this.#live = live;
    const accepted: StartResult = { accepted: true, session: live.generation };
    // Both deadlines are set once, at creation, and never re-armed.
    const maximum = this.#clock.setTimer(this.#limits.maxSessionSeconds * 1000, () => {
      this.#endIfCurrent(live, "max_duration");
    });
    if (!this.#retainDeadline(live, maximum)) {
      return accepted;
    }
    const startup = this.#clock.setTimer(SESSION_BOUNDS.startMs, () => {
      if (!live.started) {
        this.#endIfCurrent(live, "start_timeout");
      }
    });
    if (!this.#retainDeadline(live, startup)) {
      return accepted;
    }
    this.#setState("connecting", trigger, live.generation);
    void this.#connect(live, provider);
    return accepted;
  }

  /** Registration may revoke the session before returning its timer handle. */
  #retainDeadline(live: LiveSession, timer: Timer): boolean {
    if (!this.#isCurrent(live)) {
      this.#safely(() => {
        timer.cancel();
      });
      return false;
    }
    live.deadlines.push(timer);
    return true;
  }

  async #connect(live: LiveSession, provider: VoiceProvider): Promise<void> {
    if (!this.#isCurrent(live)) {
      return;
    }
    let allowed = false;
    try {
      const decision: unknown = await this.#policy.authorizeConnection(live.destination, live.abort.signal);
      allowed = allowsDestination(decision, live.destination);
    } catch {
      allowed = false;
    }
    if (!this.#isCurrent(live)) {
      return;
    }
    if (!allowed) {
      void this.#end("consent_denied");
      return;
    }

    const activity = (signal: ActivitySignal): void => {
      this.#onActivity(live, signal);
    };
    // Each acquisition is an external call that may end the session reentrantly. A handle
    // returned to an ended session is released here, once, and startup stops.
    const capture = this.#acquire(live, () => this.#voice.openCapture(activity));
    if (capture === undefined) {
      return;
    }
    live.capture = capture;
    const playback = this.#acquire(live, () => this.#voice.openPlayback(activity));
    if (playback === undefined) {
      return;
    }
    live.playback = playback;

    const isCurrent = (): boolean => this.#isCurrent(live);
    let connection: VoiceConnection;
    try {
      connection = await provider.connect({
        destination: live.destination,
        capture: bindCapture(capture, isCurrent, (listener) => this.#onInvalidate(live, listener)),
        playback: bindPlayback(playback, isCurrent),
        events: (event) => {
          this.#onProviderEvent(live, event);
        },
        signal: live.abort.signal,
        beginWork: () => this.#beginWork(live),
      });
    } catch {
      if (this.#isCurrent(live)) {
        void this.#end("connect_failed");
      }
      return;
    }
    if (!this.#isCurrent(live)) {
      // The session ended while connecting. Never reuse the late connection.
      this.#lateConnections++;
      void this.#closeConnection(connection);
      return;
    }
    live.connection = connection;
  }

  /** Open a device resource for `live`; `undefined` when startup must stop. */
  #acquire<T extends Releasable>(live: LiveSession, open: () => T): T | undefined {
    let resource: T;
    try {
      resource = open();
    } catch {
      this.#faults++;
      this.#endIfCurrent(live, "device_failed");
      return undefined;
    }
    if (!this.#isCurrent(live)) {
      this.#safely(() => {
        resource.release();
      });
      return undefined;
    }
    return resource;
  }

  #onProviderEvent(live: LiveSession, event: ProviderEvent): void {
    if (!this.#isCurrent(live)) {
      this.#staleEvents++;
      return;
    }
    if (!isProviderEvent(event)) {
      void this.#end("protocol_violation");
      return;
    }
    switch (event.type) {
      case "started":
        if (live.started) {
          void this.#end("protocol_violation");
          return;
        }
        live.started = true;
        live.idle.start();
        this.#setState("active", "started", live.generation);
        return;
      case "transcript":
        if (!live.started) {
          void this.#end("protocol_violation");
          return;
        }
        if (!live.transcript.append(event.speaker, event.text)) {
          void this.#end("transcript_limit");
          return;
        }
        this.#emit({ type: "transcript", session: live.generation, speaker: event.speaker, text: event.text });
        return;
      case "closed":
        void this.#end("provider_closed");
        return;
      case "failed":
        live.failure = event.failure;
        void this.#end("provider_failed");
        return;
    }
  }

  #onActivity(live: LiveSession, signal: ActivitySignal): void {
    if (!this.#isCurrent(live)) {
      this.#staleEvents++;
      return;
    }
    let boundary: SessionActivity | undefined;
    switch (signal) {
      case "speech":
        if (!live.userSpeaking) {
          live.userSpeaking = true;
          boundary = "user-speech-started";
        }
        break;
      case "speech-ended":
        if (!live.userSpeaking) {
          return;
        }
        live.userSpeaking = false;
        boundary = "user-speech-ended";
        break;
      case "playback-audible":
        if (!live.playbackPending) {
          live.playbackPending = true;
          boundary = "assistant-audible";
        }
        break;
      case "playback-interrupted":
        boundary = "assistant-interrupted";
        break;
      case "playback-drained":
        // Only the end of audible playback is activity.
        if (!live.playbackPending) {
          return;
        }
        live.playbackPending = false;
        boundary = "assistant-drained";
        break;
      default:
        return;
    }
    this.#touch(live);
    // Boundaries only before the provider confirmed the session would describe no conversation.
    if (boundary !== undefined && live.started) {
      this.#emit({ type: "activity", session: live.generation, activity: boundary });
    }
  }

  #beginWork(live: LiveSession): WorkTicket | undefined {
    if (!this.#isCurrent(live) || !live.started || live.work.size >= SESSION_BOUNDS.maxOpenWork) {
      return undefined;
    }
    const abort = new AbortController();
    const deadlineAt = this.#clock.now() + SESSION_BOUNDS.workMs;
    const entry: OpenWork = {
      abort,
      timer: this.#clock.setTimer(SESSION_BOUNDS.workMs, () => {
        if (live.work.delete(entry)) {
          abort.abort();
        }
      }),
    };
    live.work.add(entry);
    return {
      signal: abort.signal,
      deadlineAt,
      finish: () => {
        if (!this.#isCurrent(live) || !live.work.delete(entry)) {
          this.#staleEvents++;
          return false;
        }
        entry.timer.cancel();
        return true;
      },
    };
  }

  #endIfCurrent(live: LiveSession, reason: EndReason): void {
    if (this.#isCurrent(live)) {
      void this.#end(reason);
    }
  }

  #end(reason: EndReason): Promise<void> {
    const live = this.#live;
    if (live === undefined) {
      return this.#settled();
    }
    if (this.#ending?.live === live) {
      return this.#ending.completion;
    }
    // 1. Invalidate and publish the shared completion before any external callback runs, so a
    //    reentrant or later stop observes this same revocation.
    let complete: () => void = () => undefined;
    const ending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const claim = { live, completion: ending };
    this.#ending = claim;
    // The generation is no longer current before sampling the injected clock. A nested end
    // shares this claim; media/events/work cannot act on it while the duration is sampled.
    const connectedMs = live.idle.connectedMs();
    this.#connectedMs += connectedMs;
    this.#live = undefined;
    if (this.startsExhausted) {
      this.#armed = false;
    }
    this.#generation++;
    this.#transition++;
    const invalidation = [...live.invalidation];
    live.invalidation.clear();
    for (const listener of invalidation) {
      this.#safely(listener);
    }
    for (const deadline of live.deadlines) {
      deadline.cancel();
    }
    live.idle.cancel();
    // 2. Local privacy revocation: release capture, then flush playback.
    this.#safely(() => live.capture?.release());
    this.#safely(() => live.playback?.flush());
    // 3. Cancel the connection attempt and pending work.
    this.#safely(() => {
      live.abort.abort();
    });
    for (const work of live.work) {
      work.timer.cancel();
      this.#safely(() => {
        work.abort.abort();
      });
    }
    live.work.clear();
    // 4. Clear session text, then report and finalize the transport within its deadline.
    live.transcript.clear();
    this.#setState("revoking", reason, live.generation);

    const settle = (): void => {
      if (this.#ending === claim) {
        this.#ending = undefined;
      }
      complete();
    };
    this.#finalize(live, reason, connectedMs).then(settle, () => {
      this.#faults++;
      settle();
    });
    return ending;
  }

  async #finalize(live: LiveSession, reason: EndReason, connectedMs: number): Promise<void> {
    let finalization: Finalization = "not_connected";
    if (live.connection !== undefined) {
      finalization = (await this.#closeConnection(live.connection)) ? "confirmed" : "unconfirmed";
    }
    this.#safely(() => live.playback?.release());
    const end = Object.freeze({ session: live.generation, reason, failure: live.failure, finalization, connectedMs });
    if (this.#lastEnd === null || live.generation > this.#lastEnd.session) {
      this.#lastEnd = end;
    }
    this.#emit({ type: "ended", ...end });
    this.#rest(reason);
  }

  /** Close within the combined close deadlines. Resolves `true` only on confirmed closure. */
  #closeConnection(connection: VoiceConnection): Promise<boolean> {
    return new Promise((resolve) => {
      const abort = new AbortController();
      const timer = this.#clock.setTimer(SESSION_BOUNDS.closeAcknowledgeMs + SESSION_BOUNDS.peerCloseMs, () => {
        abort.abort();
        resolve(false);
      });
      const settle = (confirmed: boolean): void => {
        timer.cancel();
        resolve(confirmed);
      };
      try {
        connection.close(abort.signal).then(
          (outcome: unknown) => {
            settle(isConfirmed(outcome));
          },
          () => {
            this.#faults++;
            settle(false);
          },
        );
      } catch {
        this.#faults++;
        settle(false);
      }
    });
  }

  /**
   * Reconcile the resting state with the current mute and wake settings. Arming wake calls the
   * adapter, which may run commands; if one does, the returned handle is released (once) rather
   * than adopted and the decision is made again from the current settings. An adapter that keeps
   * interfering leaves wake disarmed rather than looping.
   */
  #rest(reason: StateReason): void {
    if (this.#acquiringWake) {
      return; // the outer acquisition sees the advanced transition and reconciles
    }
    for (let attempt = 0; attempt < MAX_WAKE_ATTEMPTS; attempt++) {
      if (this.#live !== undefined) {
        return; // a nested start owns the engine now
      }
      if (this.startsExhausted) {
        this.#armed = false;
        reason = "usage_exhausted";
      }
      if (this.#muted || !this.#armed) {
        this.#releaseWake();
        this.#restIn(this.#muted ? "muted" : "disarmed", reason);
        return;
      }
      if (this.#wake !== undefined) {
        this.#restIn("standby", reason);
        return;
      }
      const transition = ++this.#transition;
      let handle: Releasable | undefined;
      this.#acquiringWake = true;
      try {
        handle = this.#voice.armWake(() => {
          if (handle !== undefined && this.#wake === handle && this.#state === "standby") {
            // A detection spends its detector. A refused start must not leave it reported as standby.
            if (!this.#start("wake").accepted && this.#wake === handle) {
              void this.disarm();
            }
          }
        });
      } catch {
        this.#faults++;
        this.#armed = false;
        continue;
      } finally {
        this.#acquiringWake = false;
      }
      // Every command that changes mute, wake or session ownership advances the transition.
      if (transition === this.#transition) {
        this.#wake = handle;
        this.#restIn("standby", reason);
        return;
      }
      const stale = handle;
      this.#safely(() => {
        stale.release();
      });
    }
    this.#faults++;
    this.#armed = false;
    this.#releaseWake();
    this.#restIn(this.#muted ? "muted" : "disarmed", reason);
  }

  #restIn(state: "muted" | "disarmed" | "standby", reason: StateReason): void {
    if (this.#state !== state) {
      this.#setState(state, reason, null);
    }
  }

  #interrupted(): StartResult {
    return { accepted: false, reason: this.#muted ? "muted" : "interrupted" };
  }

  #onInvalidate(live: LiveSession, listener: () => void): () => void {
    if (!this.#isCurrent(live)) {
      listener();
      return () => undefined;
    }
    live.invalidation.add(listener);
    return () => {
      live.invalidation.delete(listener);
    };
  }

  #releaseWake(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    this.#safely(() => wake?.release());
  }

  #resolveProvider(destination: ProviderDestination): VoiceProvider | undefined {
    try {
      return this.#providers(destination);
    } catch {
      this.#faults++;
      return undefined;
    }
  }

  #isCurrent(live: LiveSession): boolean {
    return this.#live === live && this.#ending?.live !== live;
  }

  #touch(live: LiveSession): void {
    live.idle.activity();
  }

  #idleMs(): number {
    return this.#profile.session.idleSeconds * 1000;
  }

  #settled(): Promise<void> {
    return this.#ending?.completion ?? Promise.resolve();
  }

  #setState(state: EngineState, reason: StateReason, session: number | null): void {
    this.#state = state;
    this.#emit({ type: "state", state, reason, session });
  }

  #emit(event: SessionEvent): void {
    for (const listener of [...this.#listeners]) {
      this.#safely(() => {
        listener(event);
      });
    }
  }

  #safely(action: () => void): void {
    try {
      action();
    } catch {
      this.#faults++;
    }
  }
}

function allowsDestination(decision: unknown, requested: ProviderDestination): boolean {
  if (typeof decision !== "object" || decision === null) {
    return false;
  }
  const { allowed, destination } = decision as { allowed?: unknown; destination?: unknown };
  return (
    allowed === true &&
    typeof destination === "object" &&
    destination !== null &&
    sameDestination(destination as ProviderDestination, requested)
  );
}

function isProviderEvent(event: unknown): event is ProviderEvent {
  if (typeof event !== "object" || event === null) {
    return false;
  }
  const candidate = event as { type?: unknown; speaker?: unknown; text?: unknown; failure?: unknown };
  switch (candidate.type) {
    case "started":
    case "closed":
      return true;
    case "transcript":
      return typeof candidate.speaker === "string" && SPEAKERS.has(candidate.speaker) && typeof candidate.text === "string";
    case "failed":
      return typeof candidate.failure === "string" && FAILURES.has(candidate.failure);
    default:
      return false;
  }
}

function isConfirmed(outcome: unknown): boolean {
  return typeof outcome === "object" && outcome !== null && (outcome as { confirmed?: unknown }).confirmed === true;
}
