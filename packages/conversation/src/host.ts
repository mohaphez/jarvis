import { destinationOf, parseProfile, type Profile, type ProviderDestination, sameDestination } from "@jarvis/configuration";
import {
  type EndReason,
  type EngineState,
  effectiveVoiceLimits,
  type LocalVoice,
  type MonotonicClock,
  SessionEngine,
  type SessionActivity,
  type SessionEvent,
  type Speaker,
  type StartResult,
  type StateReason,
  systemClock,
  type VoiceProviderResolver,
  type VoiceSessionEnd,
  type VoiceUsage,
  type VoiceUsageOptions,
} from "@jarvis/core";
import { CoachSession, type CoachConnection, createVoiceProviderResolver, type Fetch, type LiveAttemptDiagnostics, type LocalCapabilities, type SecretReader } from "@jarvis/providers";
import { type ConsentPrompt, ConsentPolicy } from "@jarvis/security";
import {
  armWakeObserved,
  createLinuxVoice,
  type LinuxVoice,
  type LinuxVoiceOptions,
  type TimerCue,
  type VoiceFault,
  type VoiceFaultSource,
  type VoiceCue,
  type VoiceMetrics,
} from "@jarvis/voice";

import { ActionTurn, type ConversationActionHandler, type LocalProposalHandler } from "./action-turn.js";
import {
  type ControlCounters,
  emptyControlCounters,
  isCheckInRefusal,
  normalizePhrase,
  PhraseControls,
  type PhraseTurn,
  type SpokenControl,
} from "./controls.js";
import { EventFeed } from "./feed.js";
import { ReplyWait, type WaitCounters, type WaitOutcome } from "./reply-wait.js";

type ConversationVoiceMetrics = NonNullable<ReturnType<LinuxVoice["conversationMetrics"]>>;
type CueVoice = Pick<LinuxVoice, "cue" | "cancelCue">;

/**
 * Source of local audio.
 * - `linux`: the production adapter. The host supplies `onFault` and closes it at shutdown.
 * - `injected`: any `LocalVoice`, for offline journeys or another platform. `close` and
 *   `metrics` are optional.
 */
export type VoiceSource =
  | { readonly kind: "linux"; readonly options: Omit<LinuxVoiceOptions, "onFault"> }
  | {
      readonly kind: "injected";
      readonly voice: LocalVoice;
      readonly close?: () => Promise<void>;
      readonly metrics?: () => VoiceMetrics;
      readonly conversationMetrics?: () => ConversationVoiceMetrics | null;
    };

/**
 * A credential store that releases a key only while the given consent covers the exact
 * destination. `SecretServiceCredentials` from `@jarvis/security` is one.
 */
export interface ConsentBoundCredentials {
  reader(consent: ConsentPolicy): SecretReader;
}

/**
 * Source of voice provider routes.
 * - `live`: the published routes of `@jarvis/providers`, reading keys through `credentials`
 *   bound to this host's consent. `fetch` replaces signaling transport for offline journeys.
 * - `injected`: any resolver, for offline journeys. It receives no credential from the host.
 */
export type ProviderSource =
  | { readonly kind: "live"; readonly credentials: ConsentBoundCredentials; readonly fetch?: Fetch }
  | { readonly kind: "injected"; readonly resolver: VoiceProviderResolver };

export interface ConversationHostOptions extends VoiceUsageOptions {
  readonly profile: Profile;
  readonly voice: VoiceSource;
  readonly providers: ProviderSource;
  /** Trusted local prompt for connection consent. Without one, only consent granted through `consent.grant` allows. */
  readonly consentPrompt?: ConsentPrompt;
  /** Exact voice destinations explicitly saved for reuse. Never inferred from local microphone permission. */
  readonly savedConnections?: readonly ProviderDestination[];
  /** Trusted local conversation-capture decision for engine-initiated wake starts. */
  readonly authorizeWakeConversation?: () => Promise<boolean>;
  /** One local terminal check-in before idle expiry. Never generates provider content. */
  readonly checkIn?: boolean;
  /** Trusted owner approval/execution callback. Only the live provider path can propose a match. */
  readonly clientAction?: ConversationActionHandler;
  /** Synchronously consume one completed live local turn for trusted owner review only. */
  readonly localProposal?: LocalProposalHandler;
  /**
   * Trusted observation for the same completed-turn grammar: return true when the assembled
   * user text is demonstrably incomplete and should keep a short bounded quiet window open for
   * the final words. It never supplies text, authority or a completion decision.
   */
  readonly incompleteSpeech?: (text: string) => boolean;
  /** Non-executing feedback for a rejected local turn with ambiguous speech evidence. */
  readonly ambiguousSpeech?: (request: { readonly session: number; readonly input: string; readonly reason: "overlap" | "noSpeech" | "blocked" }) => void;
  /** Local capability guidance sampled at each connection; no module text or execution authority. */
  readonly localCapabilities?: LocalCapabilities | (() => LocalCapabilities);
  /** Numeric only: bounded capability stage/failure counters from the trusted owner. No text or payloads. */
  readonly capabilityDiagnostics?: () => Readonly<Record<string, number>>;
  readonly clock?: MonotonicClock;
}

/** How the last session ended. No text. */
export type SessionEnd = VoiceSessionEnd;

/**
 * Events for a client. Transcript events carry private text: keep them in memory only. The
 * host drops queued transcript text when its session ends.
 */
export type ConversationEvent =
  | { readonly type: "state"; readonly state: EngineState; readonly reason: StateReason; readonly session: number | null }
  | { readonly type: "transcript"; readonly session: number; readonly speaker: Speaker; readonly text: string }
  | { readonly type: "activity"; readonly session: number; readonly activity: SessionActivity }
  | { readonly type: "check-in"; readonly session: number }
  | { readonly type: "waiting"; readonly session: number; readonly waiting: true }
  | { readonly type: "waiting"; readonly session: number; readonly waiting: false; readonly outcome: WaitOutcome }
  | { readonly type: "control"; readonly session: number; readonly control: SpokenControl }
  | { readonly type: "fault"; readonly source: VoiceFaultSource }
  | ({ readonly type: "ended" } & SessionEnd);

export type ConversationListener = (event: ConversationEvent) => void;

export type HostStartResult = StartResult | { readonly accepted: false; readonly reason: "shut_down" };

export type CoachStartResult = HostStartResult | { readonly accepted: false; readonly reason: "coach_unavailable" };

/** Safe state for any client. No text, identifiers or credentials. */
export interface ConversationStatus {
  readonly state: EngineState;
  /** The session in progress, or `null`. */
  readonly session: number | null;
  readonly standby: boolean;
  readonly muted: boolean;
  readonly userSpeaking: boolean;
  readonly assistantAudible: boolean;
  readonly waitingForReply: boolean;
  readonly openWork: number;
  readonly lastEnd: SessionEnd | null;
  readonly shutDown: boolean;
}

/** Numeric diagnostics. Present only when the profile enables diagnostics. */
export interface ConversationDiagnostics {
  readonly engine: {
    readonly generation: number;
    readonly openWork: number;
    readonly transcriptBytes: number;
    readonly transcriptEntries: number;
    readonly staleEvents: number;
    readonly lateConnections: number;
    readonly faults: number;
  };
  readonly voice: VoiceMetrics | null;
  /**
   * The newest finished live connection attempt, including one that failed before a connection
   * existed. A report from an older attempt never replaces it.
   */
  readonly provider: Readonly<LiveAttemptDiagnostics> | null;
  readonly host: {
    readonly controls: Readonly<ControlCounters>;
    /** Conversation-only voice metrics: scope 0 none, 1 active, 2 latest completed. */
    readonly voiceConversation: { readonly scope: 0 } | ({ readonly scope: 1 | 2 } & VoiceMetrics);
    readonly waitNotices: number;
    readonly eventsDropped: number;
    readonly sessionEndHookFaults: number;
    readonly listenerFaults: number;
    readonly voiceFaults: number;
    readonly turnRejects: Readonly<Record<"closed" | "overlap" | "blocked" | "noSpeech" | "control" | "invalid" | "stale", number>>;
    readonly capabilities: Readonly<Record<string, number>>;
  };
}

/** Called synchronously when a session is invalidated, before any provider close completes. */
export type SessionEndHook = (session: number) => void;

/**
 * What the conversation is doing now, for in-process routing of local notices. No text.
 * Only `ready` (inside a conversation) and `resting` (no conversation) are pauses:
 * - `shut_down`, `revoking`, `muted`, `connecting`: lifecycle states, never a pause.
 * - `resting`: no conversation, not muted, standby or disarmed.
 * - `silent`: connected, the user has not taken a turn yet.
 * - `user_speaking`: local speech is open.
 * - `unanswered`: a user turn has no assistant output yet, including the five seconds before
 *   the waiting notice shows; `waiting`: the same with the notice showing.
 * - `cancelled`: the wait was cancelled ("stop talking") and no fresh turn followed.
 * - `check_in`: the idle check-in awaits the user's decision.
 * - `control`: a spoken control is being applied.
 * - `assistant_audio`: the answer's audio is queued, audible or not yet confirmed drained.
 * - `ready`: the latest turn was answered and its audio drained; nothing else is open.
 */
export type ConversationPauseKind =
  | "shut_down"
  | "revoking"
  | "muted"
  | "connecting"
  | "resting"
  | "silent"
  | "user_speaking"
  | "unanswered"
  | "waiting"
  | "cancelled"
  | "check_in"
  | "control"
  | "assistant_audio"
  | "ready";

/** In-process only: never part of `status`, the event feed or the control socket. */
export interface ConversationPause {
  readonly kind: ConversationPauseKind;
  /** `ready` or `resting`. */
  readonly safe: boolean;
  /**
   * Fresh process-local identity of the connected conversation, or `null`. Created once per
   * session and retired synchronously when it ends; never derived from the session number.
   */
  readonly conversation: symbol | null;
}

const MAX_LISTENERS = 16;
const MAX_SESSION_END_HOOKS = 8;
/** How long shutdown waits for local voice to close: one second past the Linux adapter's own 3 s bound. */
const VOICE_CLOSE_MS = 4_000;

/**
 * Per-session host state. Created when the engine starts connecting a session and closed,
 * finally, when the engine invalidates it. Every delayed or callback-driven action names its
 * owner and runs only while that owner is still the current session.
 */
interface HostSession {
  readonly id: number;
  /** Process-local identity, never reused, persisted or transferred to another session. */
  readonly origin: symbol;
  readonly controls: PhraseControls;
  readonly wait: ReplyWait;
  readonly actions: ActionTurn | undefined;
  coach?: { readonly connection: CoachConnection; readonly detach: () => void };
  /** This session reported a typed end of local speech. */
  speechBoundaries: boolean;
  /** When the engine's one local check-in began; only a later fresh turn may answer it. */
  checkInAt: number | undefined;
  /** Assistant audio for the latest user turn: none yet, audible, or drained. */
  replyAudio: "none" | "playing" | "drained";
  /** A spoken control is being published and applied. */
  applyingControl: boolean;
  /** Incremented by each confirmed local speech segment; repeated text in a new segment is fresh. */
  speechGeneration: number;
  /** Last accepted user transcript, to ignore an exact provider replay in the same turn. */
  lastUserTranscript: { readonly text: string; readonly at: number; readonly speechGeneration: number } | undefined;
  /** Actual assistant audio was audible when this local speech segment began. */
  assistantOverlap: boolean;
}

/**
 * Voice conversation with zero modules: one profile, one voice route, local consent and
 * the session engine. An optional trusted owner callback reviews exact local-turn proposals.
 * A separate explicit start may use one reviewed installed Coach selection. No reasoning
 * model, catalog, tool or job takes part in that selection.
 *
 * Terminal, sockets, persistent configuration and key setup belong to the client (U1).
 */
export class ConversationHost {
  /** Trusted local consent. The client grants or revokes destinations through it. */
  readonly consent: ConsentPolicy;
  readonly #engine: SessionEngine;
  readonly #clock: MonotonicClock;
  readonly #clientAction: ConversationActionHandler | undefined;
  readonly #localProposal: LocalProposalHandler | undefined;
  readonly #incompleteSpeech: ((text: string) => boolean) | undefined;
  readonly #ambiguousSpeech: ((request: { readonly session: number; readonly input: string; readonly reason: "overlap" | "noSpeech" | "blocked" }) => void) | undefined;
  readonly #capabilityDiagnostics: (() => Readonly<Record<string, number>>) | undefined;
  readonly #liveProviders: boolean;
  readonly #voiceDestination: ProviderDestination | null;
  #startingCoach = false;
  #pendingCoach: CoachConnection | undefined;
  readonly #diagnosticsEnabled: boolean;
  readonly #closeVoice: (() => Promise<void>) | undefined;
  readonly #voiceMetrics: (() => VoiceMetrics) | undefined;
  readonly #voiceConversationMetrics: (() => ConversationVoiceMetrics | null) | undefined;
  readonly #voiceCues: CueVoice | undefined;
  readonly #localVoice: LinuxVoice | undefined;
  readonly #listeners = new Set<ConversationListener>();
  readonly #hooks = new Set<SessionEndHook>();
  readonly #feed = new EventFeed<ConversationEvent>();
  readonly #controlCounters: ControlCounters = emptyControlCounters();
  readonly #waitCounters: WaitCounters = { notices: 0 };
  readonly #turnRejects: Record<"closed" | "overlap" | "blocked" | "noSpeech" | "control" | "invalid" | "stale", number> = {
    closed: 0, overlap: 0, blocked: 0, noSpeech: 0, control: 0, invalid: 0, stale: 0,
  };
  readonly #unsubscribe: () => void;
  #live: HostSession | undefined;
  #endCueSession: number | undefined;
  #providerAttempt: Readonly<LiveAttemptDiagnostics> | null = null;
  #shutdown: Promise<void> | undefined;
  #hookFaults = 0;
  #listenerFaults = 0;
  #voiceFaults = 0;

  constructor(options: ConversationHostOptions) {
    const profile = parseProfile(options.profile);
    if (!profile.ok) {
      throw new TypeError("ConversationHost requires a valid profile");
    }
    effectiveVoiceLimits(profile.value, options);
    const clock = options.clock ?? systemClock;
    this.#clock = clock;
    if (options.clientAction !== undefined && typeof options.clientAction !== "function") {
      throw new TypeError("clientAction must be a trusted host callback");
    }
    this.#clientAction = options.providers.kind === "live" ? options.clientAction : undefined;
    if (options.localProposal !== undefined && typeof options.localProposal !== "function") {
      throw new TypeError("localProposal must be a trusted host callback");
    }
    this.#localProposal = options.providers.kind === "live" ? options.localProposal : undefined;
    if (options.incompleteSpeech !== undefined && typeof options.incompleteSpeech !== "function") {
      throw new TypeError("incompleteSpeech must be a trusted host callback");
    }
    this.#incompleteSpeech = options.providers.kind === "live" ? options.incompleteSpeech : undefined;
    if (options.ambiguousSpeech !== undefined && typeof options.ambiguousSpeech !== "function") {
      throw new TypeError("ambiguousSpeech must be a trusted host callback");
    }
    this.#ambiguousSpeech = options.providers.kind === "live" ? options.ambiguousSpeech : undefined;
    if (options.capabilityDiagnostics !== undefined && typeof options.capabilityDiagnostics !== "function") {
      throw new TypeError("capabilityDiagnostics must be a trusted host callback");
    }
    this.#capabilityDiagnostics = options.capabilityDiagnostics;
    this.#liveProviders = options.providers.kind === "live";
    this.#voiceDestination = destinationOf(profile.value, "voice");
    this.#diagnosticsEnabled = profile.value.diagnostics.enabled;
    this.consent = new ConsentPolicy({
      ...(options.consentPrompt === undefined ? {} : { prompt: options.consentPrompt }),
      saved: options.savedConnections ?? [],
    });

    let voice: LocalVoice;
    if (options.voice.kind === "linux") {
      const linux = createLinuxVoice({
        ...options.voice.options,
        onFault: (fault) => {
          this.#onVoiceFault(fault);
        },
      });
      voice = linux;
      this.#localVoice = linux;
      this.#closeVoice = () => linux.close();
      this.#voiceMetrics = () => linux.metrics();
      this.#voiceConversationMetrics = () => linux.conversationMetrics();
      if (options.voice.options.wake.mode === "hey-jarvis") {
        this.#voiceCues = linux;
      }
    } else {
      voice = options.voice.voice;
      this.#closeVoice = options.voice.close;
      this.#voiceMetrics = options.voice.metrics;
      this.#voiceConversationMetrics = options.voice.conversationMetrics;
    }

    let providers: VoiceProviderResolver;
    if (options.providers.kind === "live") {
      const settings = {
        readSecret: options.providers.credentials.reader(this.consent),
        clock,
        ...(options.providers.fetch === undefined ? {} : { fetch: options.providers.fetch }),
      };
      let nextAttempt = 0;
      providers = (destination) => {
        const coach = this.#pendingCoach;
        this.#pendingCoach = undefined;
        let owner: HostSession | undefined;
        let attemptId = 0;
        const resolver = createVoiceProviderResolver({
          ...settings,
          ...(this.#localProposal === undefined ? {} : {
            localCapabilities: typeof options.localCapabilities === "function"
              ? options.localCapabilities() : options.localCapabilities ?? { timer: false, coach: false },
          }),
          ...(coach === undefined ? {} : { coach }),
          ...(this.#clientAction === undefined ? {} : {
            clientAction: (request) => {
              if (owner === undefined || !this.#isCurrent(owner) || this.#engine.state !== "active" ||
                  owner.checkInAt !== undefined || request.signal.aborted) return { status: "unavailable" };
              return owner.actions?.propose(request) ?? { status: "unavailable" };
            },
          }),
          ...(this.#diagnosticsEnabled ? {
            diagnostics: (attempt: Readonly<LiveAttemptDiagnostics>) => {
              if (attemptId > (this.#providerAttempt?.attempt ?? 0)) {
                this.#providerAttempt = Object.freeze({ ...attempt, attempt: attemptId });
              }
            },
          } : {}),
        });
        const provider = resolver(destination);
        return provider === undefined ? undefined : {
          connect: (request) => {
            owner = this.#live;
            attemptId = ++nextAttempt;
            return provider.connect(request);
          },
        };
      };
    } else {
      providers = options.providers.resolver;
    }

    this.#engine = new SessionEngine({
      profile: profile.value,
      voice: gateWakeConversation(
        voice,
        options.authorizeWakeConversation,
        this.#voiceCues,
        () => !this.#engine.startsExhausted,
        () => {
          // Truthful disarm: the spent detector is released once and never reported as listening.
          void this.leaveStandby();
        },
      ),
      providers,
      policy: this.consent,
      clock,
      checkIn: options.checkIn ?? false,
      ...(options.maxStarts === undefined ? {} : { maxStarts: options.maxStarts }),
      ...(options.maxSessionSeconds === undefined ? {} : { maxSessionSeconds: options.maxSessionSeconds }),
    });
    this.#unsubscribe = this.#engine.subscribe((event) => {
      this.#onEngineEvent(event);
    });
  }

  /** Open a session now. Progress arrives as events. */
  start(): HostStartResult {
    this.#localVoice?.cancelCue();
    return this.#shutdown === undefined ? this.#engine.start() : { accepted: false, reason: "shut_down" };
  }

  /** Consume a fresh installed Coach selection for this start only, including any refusal. */
  startCoach(selection: CoachSession): CoachStartResult {
    if (!(selection instanceof CoachSession)) return { accepted: false, reason: "coach_unavailable" };
    const coach = selection.claim();
    if (coach === null) return { accepted: false, reason: "coach_unavailable" };
    let retained = false;
    if (this.#startingCoach || !this.#liveProviders || this.#voiceDestination === null ||
        !sameDestination(coach.destination, this.#voiceDestination)) {
      coach.close();
      return { accepted: false, reason: "coach_unavailable" };
    }
    this.#startingCoach = true;
    try {
      this.#localVoice?.cancelCue();
      if (this.#shutdown !== undefined) return { accepted: false, reason: "shut_down" };
      this.#pendingCoach = coach;
      const result = this.#engine.start();
      const owner = this.#live;
      if (result.accepted && owner?.id === result.session) {
        const withdraw = (): void => {
          if (this.#isCurrent(owner)) void this.#engine.stop();
        };
        owner.coach = { connection: coach, detach: () => { coach.signal.removeEventListener("abort", withdraw); } };
        coach.signal.addEventListener("abort", withdraw, { once: true });
        retained = true;
        if (coach.signal.aborted || !coach.isCurrent()) withdraw();
      }
      return result;
    } finally {
      if (this.#pendingCoach === coach) this.#pendingCoach = undefined;
      this.#startingCoach = false;
      if (!retained) coach.close();
    }
  }

  get startsExhausted(): boolean {
    return this.#engine.startsExhausted;
  }

  /** Read-only run-local usage, independent of diagnostics and provider work. */
  usage(): VoiceUsage {
    return this.#engine.usage();
  }

  /** Enter local standby: wake detection only (none with manual wake), nothing leaves the device. */
  standby(): boolean {
    this.#localVoice?.cancelCue();
    return this.#shutdown === undefined && this.#engine.arm();
  }

  /** Leave local standby and end any session. */
  leaveStandby(): Promise<void> {
    this.#revokeCues();
    return this.#engine.disarm();
  }

  /** End the session (also the spoken "sleep"). Standby stays as it was. Repeated calls share one end. */
  stop(): Promise<void> {
    this.#localVoice?.cancelCue();
    return this.#engine.stop();
  }

  /** Close capture, wake detection included, and end any session. */
  mute(): Promise<void> {
    this.#revokeCues();
    return this.#engine.mute();
  }

  unmute(): void {
    if (this.#shutdown === undefined) {
      this.#engine.unmute();
    }
  }

  /** Stop the reply that is playing (also the spoken "stop talking"). The session continues. */
  stopTalking(): boolean {
    const owner = this.#live;
    return owner !== undefined && this.#stopTalking(owner);
  }

  /** Record a genuine client interaction as activity; status and polling commands must not call this. */
  interact(): void {
    this.#engine.interact();
  }

  status(): ConversationStatus {
    const snapshot = this.#engine.snapshot();
    return Object.freeze({
      state: snapshot.state,
      session: this.#live?.id ?? null,
      standby: snapshot.armed,
      muted: snapshot.muted,
      userSpeaking: snapshot.userSpeaking,
      assistantAudible: snapshot.playbackPending,
      waitingForReply: this.#live?.wait.waiting ?? false,
      openWork: snapshot.openWork,
      lastEnd: this.#engine.lastEnd,
      shutDown: this.#shutdown !== undefined,
    });
  }

  /** In-process turn observation for local notice routing. No text; status is unchanged. */
  pause(): ConversationPause {
    const snapshot = this.#engine.snapshot();
    const owner = this.#live;
    const kind: ConversationPauseKind =
      this.#shutdown !== undefined
        ? "shut_down"
        : snapshot.muted || snapshot.state === "muted"
          ? "muted"
          : snapshot.state === "active"
            ? owner === undefined
              ? "revoking"
              : turnKind(owner, snapshot.userSpeaking, snapshot.playbackPending)
            : snapshot.state === "disarmed" || snapshot.state === "standby"
              ? "resting"
              : snapshot.state;
    return Object.freeze({
      kind,
      safe: kind === "ready" || kind === "resting",
      conversation: snapshot.state === "active" ? (owner?.origin ?? null) : null,
    });
  }

  /**
   * Trusted in-process request for one fixed Timer cue. Only a
   * current safe pause on Linux may accept it, including manual mode after a conversation.
   * The caller claims once and validates opt-in, expiry and privacy before calling, then
   * aborts authority synchronously on lock or revocation. `true` never proves delivery.
   */
  timerAlert(authority: AbortSignal, cue: TimerCue = "timer-expired", localFallback = false): boolean {
    const pause = this.pause();
    const allowed = pause.safe || (localFallback && pause.conversation !== null &&
      (pause.kind === "unanswered" || pause.kind === "waiting" || pause.kind === "silent" || pause.kind === "cancelled"));
    const completion = cue === "timer-expired" || cue === "timer-complete";
    const accepted = allowed && (completion || pause.conversation !== null) &&
      (this.#localVoice?.timerAlert?.(authority, cue) ?? false);
    // A local reply takes the place of the provider reply. An independent alarm
    // must not dismiss a pending wait for an unrelated conversation turn.
    if (accepted && !completion && this.#live?.origin === pause.conversation) this.#live.wait.cancel();
    return accepted;
  }

  /** A new capture would cancel the alarm. Wait for the bounded outside player first. */
  outsideCueDone(): Promise<void> {
    return this.#localVoice?.outsideCueDone?.() ?? Promise.resolve();
  }

  /** Numeric diagnostics, or `null` while the profile has diagnostics off. */
  diagnostics(): ConversationDiagnostics | null {
    if (!this.#diagnosticsEnabled) {
      return null;
    }
    const snapshot = this.#engine.snapshot();
    let voice: VoiceMetrics | null = null;
    let voiceConversation: ConversationDiagnostics["host"]["voiceConversation"] = { scope: 0 };
    try {
      voice = this.#voiceMetrics === undefined ? null : { ...this.#voiceMetrics() };
    } catch {
      voice = null;
    }
    try {
      const conversation = this.#voiceConversationMetrics?.() ?? null;
      if (conversation !== null) {
        voiceConversation = { scope: conversation.scope === "active" ? 1 : 2, ...conversation.metrics };
      }
    } catch {
      voiceConversation = { scope: 0 };
    }
    return Object.freeze({
      engine: Object.freeze({
        generation: snapshot.generation,
        openWork: snapshot.openWork,
        transcriptBytes: snapshot.transcriptBytes,
        transcriptEntries: snapshot.transcriptEntries,
        staleEvents: snapshot.staleEvents,
        lateConnections: snapshot.lateConnections,
        faults: snapshot.faults,
      }),
      voice,
      provider: this.#providerAttempt,
      host: Object.freeze({
        controls: Object.freeze({ ...this.#controlCounters }),
        voiceConversation: Object.freeze(voiceConversation),
        waitNotices: this.#waitCounters.notices,
        eventsDropped: this.#feed.dropped,
        sessionEndHookFaults: this.#hookFaults,
        listenerFaults: this.#listenerFaults,
        voiceFaults: this.#voiceFaults,
        turnRejects: Object.freeze({ ...this.#turnRejects }),
        capabilities: this.#capabilityCounters(),
      }),
    });
  }

  /** Numeric, bounded capability diagnostics only; malformed values are omitted, never text. */
  #capabilityCounters(): Readonly<Record<string, number>> {
    if (this.#capabilityDiagnostics === undefined) return Object.freeze({});
    try {
      const value: unknown = this.#capabilityDiagnostics();
      if (typeof value !== "object" || value === null || Array.isArray(value)) return Object.freeze({});
      const counters: Record<string, number> = {};
      let count = 0;
      for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
        if (count >= 64 || !/^[A-Za-z]{1,48}$/u.test(name)) continue;
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) continue;
        counters[name] = Math.floor(raw);
        count++;
      }
      return Object.freeze(counters);
    } catch {
      return Object.freeze({});
    }
  }

  /** Synchronous listener. It must return quickly; exceptions are contained and counted. */
  subscribe(listener: ConversationListener): () => void {
    if (this.#listeners.size >= MAX_LISTENERS) {
      throw new RangeError("too many conversation listeners");
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * The bounded event feed for a nonblocking client: one reader, oldest events dropped and
   * counted when it falls behind. Read `status()` for the current state at any time.
   */
  events(): AsyncIterable<ConversationEvent> {
    return this.#feed;
  }

  /**
   * Run `hook` synchronously whenever a session is invalidated, for example
   * `executor.endSession`. It runs before provider close completes and must not block.
   */
  onSessionEnd(hook: SessionEndHook): () => void {
    if (this.#hooks.size >= MAX_SESSION_END_HOOKS) {
      throw new RangeError("too many session end hooks");
    }
    this.#hooks.add(hook);
    return () => {
      this.#hooks.delete(hook);
    };
  }

  /**
   * Leave standby, end any session within the close deadlines, then close local voice once
   * (waiting at most 4 s). Idempotent: the shared completion is published before any callback
   * runs, so a nested call from a listener or session-end hook returns the same promise. Later
   * commands are refused.
   */
  shutdown(): Promise<void> {
    if (this.#shutdown === undefined) {
      let settle: () => void = () => undefined;
      this.#shutdown = new Promise<void>((resolve) => {
        settle = resolve;
      });
      // Runs synchronously up to its first await: session revocation is not deferred.
      void this.#shutDown().finally(settle);
    }
    return this.#shutdown;
  }

  #revokeCues(): void {
    this.#endCueSession = undefined;
    this.#localVoice?.cancelCue();
  }

  async #shutDown(): Promise<void> {
    this.#revokeCues();
    this.consent.revokeAll();
    try {
      await this.#engine.disarm();
    } finally {
      await this.#closeVoiceOnce();
      this.#unsubscribe();
      this.#feed.close();
      this.#listeners.clear();
      this.#hooks.clear();
    }
  }

  /** Close local voice once; a close that fails or does not settle in time is counted. */
  #closeVoiceOnce(): Promise<void> {
    const close = this.#closeVoice;
    if (close === undefined) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const fault = (): void => {
        this.#voiceFaults++;
        resolve();
      };
      const timer = this.#clock.setTimer(VOICE_CLOSE_MS, fault);
      const settle = (closed: boolean): void => {
        timer.cancel();
        if (closed) {
          resolve();
        } else {
          fault();
        }
      };
      try {
        close().then(
          () => {
            settle(true);
          },
          () => {
            settle(false);
          },
        );
      } catch {
        settle(false);
      }
    });
  }

  #onEngineEvent(event: SessionEvent): void {
    switch (event.type) {
      case "state":
        if (event.state === "connecting" && event.session !== null) {
          if (this.#voiceCues === undefined) {
            this.#localVoice?.cancelCue();
          }
          this.#endCueSession = event.session;
          this.#live = this.#openSession(event.session);
        } else if (event.state === "active" && event.session !== null) {
          if (this.#owner(event.session) !== undefined) {
            this.#voiceCues?.cue("connected");
          }
        } else if (event.state === "revoking" && event.session !== null) {
          this.#sessionInvalidated(event.session, event.reason);
        }
        this.#emit({ type: "state", state: event.state, reason: event.reason, session: event.session });
        return;
      case "transcript": {
        const owner = this.#owner(event.session);
        if (owner === undefined) {
          return;
        }
        // Session state first, publication last: a listener may end this session, and nothing
        // of it may run after that.
        if (event.speaker === "assistant") {
          owner.actions?.assistantOutput();
          this.#localVoice?.cancelCue();
          owner.wait.assistantOutput();
        } else {
          if (event.text.length > 0) {
            const now = this.#clock.now();
            const last = owner.lastUserTranscript;
            const lastAt = last?.at ?? 0;
            const sameSpeech = last?.speechGeneration === owner.speechGeneration;
            const duplicateWindow = owner.speechBoundaries ? 800 : 100;
            if (last?.text === event.text && sameSpeech && now - lastAt < duplicateWindow) {
              this.#controlCounters.duplicates++;
              return;
            }
            owner.lastUserTranscript = { text: event.text, at: now, speechGeneration: owner.speechGeneration };
            owner.actions?.userActivity();
          }
          owner.controls.userText(event.text);
          this.#userTextTurn(owner);
        }
        if (this.#isCurrent(owner)) {
          this.#emit({ type: "transcript", session: owner.id, speaker: event.speaker, text: event.text }, owner);
        }
        return;
      }
      case "activity": {
        const owner = this.#owner(event.session);
        if (owner === undefined) {
          return;
        }
        this.#onActivity(owner, event.activity);
        if (this.#isCurrent(owner)) {
          this.#emit({ type: "activity", session: owner.id, activity: event.activity }, owner);
        }
        return;
      }
      case "check-in": {
        const owner = this.#owner(event.session);
        if (owner !== undefined) {
          owner.checkInAt = this.#clock.now();
          owner.actions?.invalidate();
          this.#localVoice?.cancelCue();
          this.#voiceCues?.cue("check-in");
          this.#emit({ type: "check-in", session: owner.id }, owner);
        }
        return;
      }
      case "ended":
        this.#emit({ ...event });
        if (this.#endCueSession !== event.session) {
          return;
        }
        this.#endCueSession = undefined;
        const cue = endCue(event.reason);
        if (cue !== undefined) {
          this.#voiceCues?.cue(cue);
        }
        return;
    }
  }

  #openSession(id: number): HostSession {
    const owner: HostSession = {
      id,
      origin: Symbol("conversation"),
      speechBoundaries: false,
      checkInAt: undefined,
      replyAudio: "none",
      applyingControl: false,
      speechGeneration: 0,
      assistantOverlap: false,
      lastUserTranscript: undefined,
      actions: this.#clientAction === undefined && this.#localProposal === undefined ? undefined :
        new ActionTurn(this.#clock, id, this.#clientAction, this.#localProposal, (turn, reason) => {
          this.#turnRejects[reason]++;
          if ((reason === "overlap" || reason === "noSpeech" || reason === "blocked") && !turn.control && this.#isCurrent(owner)) {
            this.#ambiguousSpeech?.({ session: owner.id, input: turn.phrase, reason });
          }
        }),
      controls: new PhraseControls(
        this.#clock,
        this.#controlCounters,
        (control) => {
          this.#onControl(owner, control);
        },
        (turn) => {
          this.#onTurn(owner, turn);
        },
        this.#incompleteSpeech,
      ),
      wait: new ReplyWait(this.#clock, this.#waitCounters, (waiting, outcome) => {
        if (waiting || outcome === null) {
          this.#emit({ type: "waiting", session: owner.id, waiting: true }, owner);
        } else {
          // The end of a notice is a lifecycle notification: every listener that may have shown it
          // must learn that it ended, even after the session ended.
          this.#emit({ type: "waiting", session: owner.id, waiting: false, outcome });
        }
      }),
    };
    return owner;
  }

  #owner(session: number): HostSession | undefined {
    const owner = this.#live;
    return owner?.id === session ? owner : undefined;
  }

  #isCurrent(owner: HostSession): boolean {
    return this.#live === owner;
  }

  /**
   * What user text means for the turn.
   * - While a confirmed local speech segment is open, that segment is the turn: it opened the
   *   turn and its end closes it. Text, including a delayed fragment after an early answer, never
   *   changes it.
   * - Once the session has reported a typed end of local speech, local speech owns every turn.
   * - Otherwise (no local speech evidence) the text marks the turn. Text that arrives while
   *   assistant audio is audible belongs to the turn being answered, so it never opens an
   *   unanswered one.
   */
  #userTextTurn(owner: HostSession): void {
    if (owner.speechBoundaries) {
      return;
    }
    const snapshot = this.#engine.snapshot();
    if (snapshot.userSpeaking || snapshot.playbackPending) {
      return;
    }
    owner.replyAudio = "none";
    this.#localVoice?.cancelCue();
    owner.wait.userTurnStarted();
    owner.wait.userTurnEnded();
  }

  /** Only a fresh turn may answer the cue or prove text-only activity; every fresh outcome retires it. */
  #onTurn(owner: HostSession, turn: PhraseTurn): void {
    if (!this.#isCurrent(owner)) {
      return;
    }
    const freshText = !owner.speechBoundaries || turn.localSpeech;
    const checkInAt = owner.checkInAt;
    if (owner.actions !== undefined) {
      const snapshot = this.#engine.snapshot();
      if (checkInAt !== undefined || snapshot.state !== "active" ||
          (snapshot.playbackPending && this.#localProposal === undefined)) owner.actions.invalidate();
      owner.actions.complete(turn);
    }
    if (!this.#isCurrent(owner)) return;
    const freshAnswer = checkInAt !== undefined && freshText && turn.startedAt >= checkInAt;
    const freshSpeech =
      checkInAt !== undefined && turn.speechStartedAt !== undefined && turn.speechStartedAt >= checkInAt;
    let continuedCheckIn = false;
    if (freshAnswer || freshSpeech) {
      owner.checkInAt = undefined;
      if (freshAnswer && turn.control === undefined && isCheckInRefusal(turn.phrase)) {
        void this.#engine.stop();
        return;
      }
      continuedCheckIn = freshAnswer;
    }
    if (freshText && turn.control === undefined && (continuedCheckIn || !owner.speechBoundaries)) {
      if (normalizePhrase(turn.phrase).length > 0) {
        this.#engine.interact();
      }
    }
  }

  #onActivity(owner: HostSession, activity: SessionActivity): void {
    switch (activity) {
      case "user-speech-started": {
        owner.speechGeneration++;
        // Inspect actual playback at barge-in before and after opening the turn; ActionTurn's
        // speechStarted/userActivity may open a new turn and reset its blocked flag.
        const overlapAtStart = owner.assistantOverlap || this.#engine.snapshot().playbackPending;
        owner.actions?.speechStarted();
        if (overlapAtStart || this.#engine.snapshot().playbackPending) owner.actions?.overlap();
        owner.assistantOverlap = false;
        this.#localVoice?.cancelCue();
        owner.controls.speechStarted();
        owner.replyAudio = "none";
        owner.wait.userTurnStarted();
        return;
      }
      case "user-speech-ended":
        owner.actions?.speechEnded();
        owner.speechBoundaries = true;
        owner.controls.speechEnded();
        owner.wait.userTurnEnded();
        return;
      case "assistant-audible":
        owner.actions?.assistantOutput();
        this.#localVoice?.cancelCue();
        owner.replyAudio = "playing";
        owner.wait.assistantOutput();
        return;
      case "assistant-interrupted":
        owner.assistantOverlap = true;
        owner.actions?.overlap();
        return;
      case "assistant-drained":
        owner.replyAudio = "drained";
        return;
    }
  }

  /**
   * Synchronous end of every per-session state, run as the engine invalidates the session. The
   * session stops being current before any callback runs, so nothing it triggers can reach it
   * or its replacement.
   */
  #sessionInvalidated(session: number, reason: StateReason): void {
    this.#localVoice?.cancelCue();
    this.consent.endSession();
    const owner = this.#owner(session);
    this.#live = undefined;
    this.#feed.purge((queued) => queued.type === "transcript" && queued.session === session);
    if (owner !== undefined) {
      owner.coach?.detach();
      owner.coach?.connection.close();
      owner.actions?.close();
      owner.controls.clear();
      owner.wait.close(reason === "mute" ? "muted" : "ended");
    }
    for (const hook of [...this.#hooks]) {
      try {
        hook(session);
      } catch {
        this.#hookFaults++;
      }
    }
  }

  #onControl(owner: HostSession, control: SpokenControl): void {
    if (!this.#isCurrent(owner)) {
      return;
    }
    owner.applyingControl = true;
    try {
      this.#emit({ type: "control", session: owner.id, control }, owner);
      if (!this.#isCurrent(owner)) {
        return; // a listener already ended this session
      }
      if (control === "sleep") {
        void this.#engine.stop();
      } else {
        this.#stopTalking(owner);
      }
    } finally {
      owner.applyingControl = false;
    }
  }

  #stopTalking(owner: HostSession): boolean {
    owner.actions?.invalidate();
    this.#localVoice?.cancelCue();
    owner.wait.cancel();
    return this.#isCurrent(owner) && this.#engine.silenceReply();
  }

  #onVoiceFault(fault: VoiceFault): void {
    this.#localVoice?.cancelCue();
    this.#voiceFaults++;
    // Act before publishing, so a listener cannot redirect the fault to another session.
    if (fault.source === "wake") {
      // The detector stopped; leave standby so status never shows a wake that cannot fire.
      void this.#engine.disarm();
    } else {
      void this.#engine.deviceFailed();
    }
    this.#emit({ type: "fault", source: fault.source });
  }

  /**
   * Publish to the feed, then to each listener. A session-scoped event (`owner` given: transcript,
   * activity, control, a shown waiting notice) stops reaching listeners as soon as an earlier
   * listener ends its session; the feed copy of a transcript is removed by that same
   * invalidation. Lifecycle events (state, ended, the end of a notice, faults) reach every
   * listener.
   */
  #emit(event: ConversationEvent, owner?: HostSession): void {
    this.#feed.push(event);
    for (const listener of [...this.#listeners]) {
      if (owner !== undefined && !this.#isCurrent(owner)) {
        return;
      }
      try {
        listener(event);
      } catch {
        this.#listenerFaults++;
      }
    }
  }
}

/**
 * Gate only wake-initiated sessions; manual start is authorized by the client before `host.start`.
 * A detection spends its detector. When the conversation is refused, rejected or cannot start,
 * `refused` runs once while that detector is still current, so standby never outlives it.
 */
function gateWakeConversation(
  voice: LocalVoice,
  authorize: (() => Promise<boolean>) | undefined,
  cues: CueVoice | undefined,
  canStart: () => boolean,
  refused: () => void,
): LocalVoice {
  if (authorize === undefined && cues === undefined) {
    return voice;
  }
  const arm = (onWake: () => void) =>
    cues === undefined ? voice.armWake(onWake) : armWakeObserved(voice, onWake, { cues: true });
  let generation = 0;
  return {
    armWake(onWake) {
      if (authorize === undefined) {
        return arm(onWake);
      }
      const owner = ++generation;
      let pending = false;
      const requestWake = async (): Promise<void> => {
        if (pending || generation !== owner) {
          return;
        }
        pending = true;
        try {
          const allowed: unknown = canStart() && await authorize();
          if (generation !== owner) {
            return;
          }
          if (allowed === true) {
            onWake();
          } else {
            refused();
          }
        } catch {
          if (generation === owner) {
            refused();
          }
        } finally {
          pending = false;
        }
      };
      const handle = arm(() => {
        void requestWake();
      });
      return {
        release() {
          if (generation === owner) {
            generation++;
          }
          handle.release();
        },
      };
    },
    openCapture: (activity) => voice.openCapture(activity),
    openPlayback: (activity) => voice.openPlayback(activity),
  };
}

function endCue(reason: EndReason): VoiceCue | undefined {
  switch (reason) {
    case "stop":
    case "idle":
    case "max_duration":
    case "provider_closed":
      return "ended";
    case "device_failed":
    case "connect_failed":
    case "start_timeout":
    case "protocol_violation":
    case "provider_failed":
    case "transcript_limit":
      return "start-failed";
    case "mute":
    case "disarm":
    case "consent_denied":
      return undefined;
  }
}

/** The turn state of a connected session; the first matching fact wins. */
function turnKind(owner: HostSession, userSpeaking: boolean, playbackPending: boolean): ConversationPauseKind {
  if (owner.applyingControl) {
    return "control";
  }
  if (userSpeaking) {
    return "user_speaking";
  }
  if (playbackPending) {
    return "assistant_audio";
  }
  if (owner.checkInAt !== undefined) {
    return "check_in";
  }
  switch (owner.wait.phase) {
    case "none":
      return "silent";
    case "answered":
      // Answer text can precede its audio: only a drained reply makes the turn a pause.
      return owner.replyAudio === "drained" ? "ready" : "assistant_audio";
    case "unanswered":
    case "waiting":
    case "cancelled":
      return owner.wait.phase;
  }
}
