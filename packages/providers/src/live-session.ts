import {
  appendSpeechFragment,
  AUDIO_FORMAT,
  type CloseOutcome,
  type MonotonicClock,
  type ProviderEvent,
  type ProviderFailure,
  SESSION_BOUNDS,
  type Timer,
  type VoiceConnection,
  type VoiceConnectRequest,
} from "@jarvis/core";

import {
  ATTEMPT_OUTCOMES,
  ATTEMPT_STAGES,
  CLOSE_TERMINATIONS,
  type AttemptOutcome,
  type AttemptStage,
} from "./attempt.js";
import { type ClientActionHandler, ClientActionSession } from "./client-action.js";
import { CLIENT_ACTION_COMMENTARY, type LocalCapabilities, type TimerAnnouncement, LOCAL_PROPOSAL_COMMENTARY, NO_ACTION_COMMENTARY, timerStatusText } from "./instructions.js";
import { ReplyInterruption } from "./interruption.js";
import type { PeerProcess } from "./peer-process.js";
import type { CandidateCounts } from "./sdp.js";
import { decodeServerEvent, encodeClose, encodeCommentary, type ServerEvent } from "./wire.js";

const TIMER_ANNOUNCEMENTS: Readonly<Record<TimerAnnouncement, string>> = Object.freeze({
  started: "Verified Timer event. Your timer is running. Confirm the start naturally in one short sentence.",
  cancelled: "Verified Timer event. Your timer was cancelled. Confirm briefly.",
  finished: "Verified Timer event. Your timer has finished. Tell the user and ask what else you can help with.",
});

/** Client delegations one session records. Full means the session fails; nothing is evicted. */
export const DELEGATION_LEDGER_SIZE = 64;
/**
 * How long the peer has to confirm that outbound media stopped: a quarter frame. A running
 * peer answers in about a millisecond (it checks for revocation before every send and handles
 * it before any other input). A peer that cannot answer that fast is stalled or frozen, and
 * may resume in the middle of a send it began before stop; it is killed before it can, and the
 * provider then gets no `session.close` (unconfirmed close). Privacy outranks confirmation.
 */
const MEDIA_REVOKE_MS = AUDIO_FORMAT.frameMs / 4;

/** Numeric session diagnostics. No text, identifiers, descriptions or credentials. */
export interface LiveSessionCounters {
  outboundFramesSent: number;
  outboundFramesDropped: number;
  outboundFramesInvalid: number;
  inboundFrames: number;
  inboundFramesEarlyOrLate: number;
  playbackDropped: number;
  /** Playback flushes because timed user speech interrupted the open reply (see interruption.ts). */
  interruptionFlushes: number;
  /** Interruptions found while no assistant audio was queued, so nothing was flushed. */
  interruptionsWithoutAudio: number;
  /** Timed interruptions not acted on because local playback owns interruption (`local-speech`). */
  interruptionsLeftToLocal: number;
  /** User fragments without timing, which never count as new speech. */
  untimedUserFragments: number;
  /** Close paths where the peer did not confirm media revocation in time and was killed. */
  mediaRevokeKills: number;
  /** Close paths where the peer confirmed revocation but reported a send at or after it. */
  mediaSentAfterRevoke: number;
  /** Whether close was called; repeated calls share one close and still report `1`. */
  closeAttempts: number;
  /** `session.close` messages handed to the local peer, not proof of provider delivery. */
  closeRequestsSent: number;
  /** Whether any valid provider `session.closed` was observed (`0` or `1`). */
  closeConfirmations: number;
  /** Bounded milliseconds actually spent waiting for provider close acknowledgment. */
  closeAckWaitMs: number;
  /** {@link CLOSE_TERMINATIONS} value. */
  closeTermination: number;
  /** Local peer failure/exit notifications, including during close. */
  peerFailures: number;
  transcriptFragments: number;
  delegationsDeclined: number;
  delegationReplays: number;
  commandsRejected: number;
  uncorrelatedErrors: number;
  unknownEvents: number;
  staleEvents: number;
}

/**
 * One connection attempt's numeric diagnostics, reported exactly once when the attempt ends:
 * at release for a connection the engine received, or when `connect` rejects. Codes are
 * documented in attempt.ts and docs/providers/typescript-live.md.
 */
export interface LiveAttemptDiagnostics extends LiveSessionCounters {
  /** Increases with every `connect` call of one resolver; a lower number is an older attempt. */
  readonly attempt: number;
  /** {@link ATTEMPT_STAGES} value of the furthest step reached, `0` for none. */
  readonly stage: number;
  /** {@link ATTEMPT_OUTCOMES} value. */
  readonly outcome: number;
  /** Create-session HTTP status, `0` when no response arrived. */
  readonly httpStatus: number;
  /** ICE candidates the answer carried, and how many of them the peer received. */
  readonly answerCandidates: number;
  readonly answerCandidatesUsed: number;
}

export type DiagnosticsSink = (diagnostics: Readonly<LiveAttemptDiagnostics>) => void;

type Phase = "connecting" | "active" | "closing" | "ended";

/**
 * Wire-level state of one GPT-Live session. Owns identity checks, the delegation ledger,
 * error correlation, outbound gating and the close handshake. Everything it reports goes to
 * the engine as typed events. Only an explicitly installed trusted host can review an action
 * proposal; this adapter never executes modules or authorizes actions.
 *
 * - Before `session.started` the only event that advances the session is `session.started`
 *   naming the session the answer created; anything else ends the attempt.
 * - No capture frame is read or sent before `started`, and none after close begins.
 * - Remote audio is played only while active; earlier or later frames are dropped.
 * - When the session playback is the interruption authority (`local-speech`), transcripts never
 *   flush it: a delayed user transcript can arrive after a newer answer was queued. Otherwise
 *   interruption is decided from transcript timing by {@link ReplyInterruption}; queued
 *   assistant audio is flushed only then, and untimed fragments never flush.
 */
export class LiveSession implements VoiceConnection {
  readonly counters: LiveSessionCounters = {
    outboundFramesSent: 0,
    outboundFramesDropped: 0,
    outboundFramesInvalid: 0,
    inboundFrames: 0,
    inboundFramesEarlyOrLate: 0,
    playbackDropped: 0,
    interruptionFlushes: 0,
    interruptionsWithoutAudio: 0,
    interruptionsLeftToLocal: 0,
    untimedUserFragments: 0,
    mediaRevokeKills: 0,
    mediaSentAfterRevoke: 0,
    closeAttempts: 0,
    closeRequestsSent: 0,
    closeConfirmations: 0,
    closeAckWaitMs: 0,
    closeTermination: CLOSE_TERMINATIONS.not_requested,
    peerFailures: 0,
    transcriptFragments: 0,
    delegationsDeclined: 0,
    delegationReplays: 0,
    commandsRejected: 0,
    uncorrelatedErrors: 0,
    unknownEvents: 0,
    staleEvents: 0,
  };
  readonly #request: VoiceConnectRequest;
  readonly #clock: MonotonicClock;
  readonly #onFailure: () => void;
  readonly #delegations = new Set<string>();
  /** Client events sent and not yet answered, by event ID, for error correlation. */
  readonly #pendingCommands = new Set<string>();
  readonly #diagnostics: DiagnosticsSink | undefined;
  readonly #attempt: number;
  readonly #actions: ClientActionSession | undefined;
  readonly #noActionCommentary: string;
  readonly #suppressAssistant: (() => boolean) | undefined;
  readonly #localActionCandidate: ((text: string) => boolean) | undefined;
  readonly #localActionEpoch: (() => number) | undefined;
  readonly #recall: (() => string | undefined) | undefined;
  #earlyActionGate = false;
  #earlyCandidate = "";
  #earlyEpoch = 0;
  #lastUserTranscriptAt = Number.NEGATIVE_INFINITY;
  readonly #timerStatusFor: NonNullable<LocalCapabilities["memory"]>["timerStatusFor"];
  #waitingRecall: Timer | undefined;
  /** Bounded user transcript fragments, for correlating one Timer-status lookup. */
  #userFragments: string[] = [];
  /** Exact recent wire transcript identities, to ignore duplicate provider final events. */
  #recentTranscripts: { readonly key: string; readonly at: number }[] = [];
  #stage = 0;
  #outcome: AttemptOutcome | undefined;
  #httpStatus = 0;
  #candidates: CandidateCounts | null = null;
  #reported = false;
  #peer: PeerProcess | undefined;
  #sessionId: string | undefined;
  #phase: Phase = "connecting";
  #channelOpen = false;
  /** Set once the session failed or the provider closed it: later input is stale. */
  #halted = false;
  #confirmed = false;
  #assistantAudioQueued = false;
  readonly #interruption = new ReplyInterruption();
  #nextEventId = 0;
  #acknowledged: (() => void) | undefined;
  #closing: Promise<CloseOutcome> | undefined;

  constructor(
    request: VoiceConnectRequest,
    clock: MonotonicClock,
    diagnostics: DiagnosticsSink | undefined,
    onFailure: () => void,
    attempt: number,
    clientAction?: ClientActionHandler,
    localCapabilities?: LocalCapabilities,
  ) {
    this.#request = request;
    this.#clock = clock;
    this.#diagnostics = diagnostics;
    this.#onFailure = onFailure;
    this.#recall = localCapabilities?.memory?.takeRecall;
    this.#timerStatusFor = localCapabilities?.memory?.timerStatusFor;
    this.#suppressAssistant = localCapabilities?.suppressAssistant;
    this.#localActionCandidate = localCapabilities?.localActionCandidate;
    this.#localActionEpoch = localCapabilities?.localActionEpoch;
    request.signal.addEventListener("abort", () => { this.#waitingRecall?.cancel(); }, { once: true });
    localCapabilities?.timerVoice?.attach((event) => {
      if (request.signal.aborted || this.#phase !== "active" || this.#halted || !this.#channelOpen ||
          this.#peer === undefined || !Object.hasOwn(TIMER_ANNOUNCEMENTS, event) ||
          this.#pendingCommands.size >= DELEGATION_LEDGER_SIZE) return false;
      this.#send((eventId) => encodeCommentary(eventId, null, TIMER_ANNOUNCEMENTS[event]));
      return true;
    });
    this.#attempt = attempt;
    this.#noActionCommentary = localCapabilities?.timer === true || localCapabilities?.coach === true ||
      (localCapabilities?.tools ?? []).some((tool) => tool.available)
      ? LOCAL_PROPOSAL_COMMENTARY : NO_ACTION_COMMENTARY;
    this.#actions = clientAction === undefined ? undefined : new ClientActionSession({
      handler: clientAction, clock, signal: request.signal, beginWork: request.beginWork,
      report: (id, status) => {
        if (this.#phase !== "active" || this.#halted || request.signal.aborted) return;
        if (status !== "confirmed") this.counters.delegationsDeclined++;
        this.#send((eventId) => encodeCommentary(eventId, id, CLIENT_ACTION_COMMENTARY[status]));
      },
    });
  }

  /** Record that startup reached `stage`. Stages only move forward. */
  reached(stage: AttemptStage): void {
    this.#stage = Math.max(this.#stage, ATTEMPT_STAGES[stage]);
  }

  /** Record how the attempt ends. The first outcome wins. */
  settle(outcome: AttemptOutcome): void {
    this.#outcome ??= outcome;
  }

  /** Record what the create-session request returned: status and answer candidate counts. */
  signaled(httpStatus: number, candidates: CandidateCounts | null): void {
    this.#httpStatus = httpStatus;
    this.#candidates = candidates;
    if (httpStatus !== 0) {
      this.reached("response");
    }
  }

  /** The local peer failed or exited: before start that is the attempt's outcome. */
  peerFailed(): void {
    this.counters.peerFailures++;
    this.#noteCloseTermination("peer_failed");
    this.settle("peer_failed");
    this.fail("transport");
  }

  /** Bind the peer and the session identity the provider's answer named. */
  attach(peer: PeerProcess, sessionId: string): void {
    this.#peer = peer;
    this.#sessionId = sessionId;
    this.reached("answer");
  }

  /** `connect` gave up on this attempt: report it now, since the engine never closes it. */
  abandon(): void {
    this.#actions?.stop();
    this.#report();
  }

  get ended(): boolean {
    return this.#halted || this.#phase === "closing" || this.#phase === "ended";
  }

  onChannelOpen(): void {
    this.#channelOpen = true;
    this.reached("channel");
  }

  onMessage(text: string): void {
    if (this.#phase === "ended" || (this.#halted && this.#phase !== "closing")) {
      this.counters.staleEvents++;
      return;
    }
    const event = decodeServerEvent(text);
    if (event === undefined) {
      if (this.#phase === "closing") {
        this.#noteCloseTermination("provider_event_invalid");
      }
      this.settle("start_event_invalid");
      this.fail("protocol");
      return;
    }
    if (this.#phase === "closing") {
      this.#whileClosing(event);
      return;
    }
    if (this.#phase === "connecting") {
      this.#beforeStart(event);
      return;
    }
    this.#whileActive(event);
  }

  onAudio(samples: Int16Array): void {
    if (this.#phase !== "active" || this.#halted) {
      this.counters.inboundFramesEarlyOrLate++;
      return;
    }
    if (this.#assistantSuppressed()) {
      // Drop this frame before enqueue. Flushing the shared player here would also
      // erase the local confirmation, even for an incoming frame of silence.
      this.counters.playbackDropped++;
      return;
    }
    this.counters.inboundFrames++;
    if (this.#request.playback.enqueue({ samples })) {
      this.#assistantAudioQueued = true;
    } else {
      this.counters.playbackDropped++;
    }
  }

  /** End the session with `failure`. The engine then closes the connection. */
  fail(failure: ProviderFailure): void {
    if (this.ended) {
      return;
    }
    this.#halted = true;
    this.#actions?.stop();
    this.#emit({ type: "failed", failure });
    this.#onFailure();
  }

  close(signal: AbortSignal): Promise<CloseOutcome> {
    if (this.#closing === undefined) {
      let resolve: (outcome: CloseOutcome) => void = () => undefined;
      let reject: (error: unknown) => void = () => undefined;
      this.#closing = new Promise((fulfilled, rejected) => { resolve = fulfilled; reject = rejected; });
      void this.#close(signal).then(resolve, reject);
    }
    return this.#closing;
  }

  #beforeStart(event: ServerEvent): void {
    switch (event.kind) {
      case "started":
        if (this.#sessionId === undefined || event.sessionId !== this.#sessionId) {
          this.settle("start_identity_mismatch");
          this.fail("protocol");
          return;
        }
        this.#phase = "active";
        this.reached("started");
        this.settle("started");
        this.#emit({ type: "started" });
        void this.#pumpCapture();
        return;
      case "fatal":
        this.settle("start_provider_error");
        this.fail(event.failure);
        return;
      case "error":
        this.settle("start_provider_error");
        this.fail("unavailable");
        return;
      case "closed":
        this.settle("start_provider_closed");
        this.#confirmClose();
        this.#halted = true;
        this.#actions?.stop();
        this.#emit({ type: "closed" });
        this.#onFailure();
        return;
      case "transcript":
      case "delegation":
      case "responses":
      case "informational":
      case "unknown":
        // Nothing but `session.started` may advance a session that has not started.
        this.settle("start_event_invalid");
        this.fail("protocol");
        return;
    }
  }

  #whileActive(event: ServerEvent): void {
    switch (event.kind) {
      case "started":
        this.fail("protocol");
        return;
      case "transcript": {
        const now = this.#clock.now();
        const key = `${event.speaker}\u0000${event.startMs === undefined ? "\u0001" : String(event.startMs)}\u0000${event.text}`;
        if (this.#recentTranscripts.some((entry) => entry.key === key && now - entry.at < 1_000)) {
          return;
        }
        this.#recentTranscripts.push({ key, at: now });
        if (this.#recentTranscripts.length > 16) this.#recentTranscripts.shift();
        this.counters.transcriptFragments++;
        if (event.speaker === "assistant") {
          if (this.#assistantSuppressed()) {
            // Never present an ungrounded model success/status in place of trusted local feedback.
            this.#actions?.observe(event.speaker, event.text, event.startMs);
            this.#trackSpeech(event.speaker, event.startMs);
            return;
          }
          // A fresh assistant boundary ends the prior user turn for status correlation.
          this.#userFragments = [];
        } else if (event.text.length > 0) {
          this.#observeEarlyCandidate(event.text);
          this.#userFragments.push(event.text);
          this.#userFragments = this.#userFragments.slice(-16);
        }
        this.#actions?.observe(event.speaker, event.text, event.startMs);
        this.#trackSpeech(event.speaker, event.startMs);
        this.#emit({ type: "transcript", speaker: event.speaker, text: event.text });
        return;
      }
      case "delegation":
        this.#onDelegation(event.id, event.target);
        return;
      case "closed":
        this.#confirmClose();
        this.#halted = true;
        this.#actions?.stop();
        this.#emit({ type: "closed" });
        return;
      case "fatal":
        this.#noteCloseTermination("provider_fatal");
        this.fail(event.failure);
        return;
      case "error":
        this.#onError(event.clientEventId);
        return;
      case "responses":
        // Responses delegation was never requested; its events are never run or forwarded.
        this.fail("protocol");
        return;
      case "informational":
        return;
      case "unknown":
        this.counters.unknownEvents++;
        return;
    }
  }

  #actionEpoch(): number {
    if (this.#localActionEpoch === undefined) return 0;
    try { const value = this.#localActionEpoch(); return Number.isSafeInteger(value) ? value : 0; } catch { return 0; }
  }

  #observeEarlyCandidate(text: string): void {
    const epoch = this.#actionEpoch();
    const now = this.#clock.now();
    if (epoch !== this.#earlyEpoch || now - this.#lastUserTranscriptAt > 1_300) {
      this.#earlyCandidate = "";
      this.#earlyActionGate = false;
      this.#earlyEpoch = epoch;
    }
    this.#lastUserTranscriptAt = now;
    if (this.#localActionCandidate === undefined) return;
    this.#earlyCandidate = appendSpeechFragment(this.#earlyCandidate, text);
    let candidate = false;
    try { candidate = this.#localActionCandidate(this.#earlyCandidate); } catch { candidate = true; }
    if (candidate) this.#earlyActionGate = true;
  }

  #assistantSuppressed(): boolean {
    if (this.#suppressAssistant !== undefined) {
      let host = false;
      try { host = this.#suppressAssistant(); } catch { host = true; }
      if (host) {
        this.#earlyActionGate = false;
        this.#earlyCandidate = "";
        this.#earlyEpoch = this.#actionEpoch();
        return true;
      }
    }
    if (this.#earlyActionGate && this.#actionEpoch() !== this.#earlyEpoch) {
      this.#earlyActionGate = false;
      this.#earlyCandidate = "";
    }
    return this.#earlyActionGate;
  }

  #trackSpeech(speaker: "user" | "assistant", startMs: number | undefined): void {
    if (startMs === undefined) {
      if (speaker === "user") {
        this.counters.untimedUserFragments++;
      }
      return;
    }
    if (!this.#interruption.observe(speaker, startMs)) {
      return;
    }
    if (this.#request.playback.interruption === "local-speech") {
      // Confirmed local speech already decided this at the capture/playback boundary.
      this.counters.interruptionsLeftToLocal++;
      return;
    }
    if (!this.#assistantAudioQueued) {
      this.counters.interruptionsWithoutAudio++;
      return;
    }
    // User speech over the open reply: drop its queued audio rather than play it stale.
    this.#assistantAudioQueued = false;
    this.counters.interruptionFlushes++;
    this.#request.playback.flush();
  }

  #confirmClose(): void {
    this.#confirmed = true;
    this.counters.closeConfirmations = 1;
    this.counters.closeTermination = CLOSE_TERMINATIONS.provider_confirmed;
  }

  #whileClosing(event: ServerEvent): void {
    if (event.kind === "closed") {
      this.#confirmClose();
      this.#acknowledged?.();
    } else if (event.kind === "fatal") {
      this.#noteCloseTermination("provider_fatal");
      this.#acknowledged?.();
    } else {
      this.counters.staleEvents++;
    }
  }

  /**
   * Claim each identity before consulting the trusted host. No host keeps the original
   * zero-module decline. A replay can never request a second proposal.
   */
  #onDelegation(id: string, target: string): void {
    if (target !== "client") {
      this.fail("protocol");
      return;
    }
    if (this.#delegations.has(id)) {
      this.counters.delegationReplays++;
      return;
    }
    if (this.#delegations.size >= DELEGATION_LEDGER_SIZE) {
      this.fail("identity_ledger_full");
      return;
    }
    this.#delegations.add(id);
    if (this.#actions !== undefined && this.#sessionId !== undefined) {
      this.#actions.propose(this.#sessionId, id);
      return;
    }
    if ((this.#recall !== undefined || this.#timerStatusFor !== undefined) && this.#waitingRecall === undefined) {
      const fragments = this.#userFragments;
      this.#userFragments = [];
      const answer = (): void => {
        this.#waitingRecall = undefined;
        if (this.#phase !== "active" || this.#halted || this.#request.signal.aborted) return;
        let timerStatus: string | undefined;
        if (this.#timerStatusFor !== undefined) {
          // Try suffixes of the bounded recent user fragments so a status question split over
          // deltas or following an earlier user turn still correlates; unrelated text never does.
          for (let start = fragments.length - 1; start >= 0 && start >= fragments.length - 8; start--) {
            const candidate = fragments.slice(start).reduce(appendSpeechFragment, "");
            try {
              const status = this.#timerStatusFor(candidate);
              if (status !== undefined) {
                timerStatus = "Current local Timer status only. No action was performed by this lookup. " + timerStatusText(status);
                break;
              }
            } catch {
              break;
            }
          }
        }
        const excerpt = this.#recall?.() ?? timerStatus;
        const reply = excerpt !== undefined && Buffer.byteLength(excerpt) <= 1500 ? excerpt : this.#noActionCommentary;
        if (reply === this.#noActionCommentary) this.counters.delegationsDeclined++;
        this.#send((eventId) => encodeCommentary(eventId, id, reply));
      };
      this.#waitingRecall = this.#clock.setTimer(900, answer);
      return;
    }
    this.counters.delegationsDeclined++;
    this.#send((eventId) => encodeCommentary(eventId, id, this.#noActionCommentary));
  }

  #onError(clientEventId: string | undefined): void {
    if (clientEventId !== undefined && this.#pendingCommands.delete(clientEventId)) {
      this.counters.commandsRejected++;
    } else {
      this.counters.uncorrelatedErrors++;
    }
  }

  #send(encode: (eventId: string) => string): void {
    if (!this.#channelOpen || this.#peer === undefined) {
      return;
    }
    const eventId = `jarvis_${String(++this.#nextEventId)}`;
    // Delegations and unsolicited Timer events each have a bounded allowance.
    this.#pendingCommands.add(eventId);
    this.#peer.sendText(encode(eventId));
  }

  async #pumpCapture(): Promise<void> {
    const peer = this.#peer;
    if (peer === undefined) {
      return;
    }
    try {
      for await (const frame of this.#request.capture.frames) {
        if (this.#phase !== "active" || this.#halted) {
          break;
        }
        const samples: unknown = frame.samples;
        if (!(samples instanceof Int16Array) || samples.length !== AUDIO_FORMAT.samplesPerFrame) {
          this.counters.outboundFramesInvalid++;
          continue;
        }
        peer.sendAudio(samples);
      }
    } catch {
      // Capture failing ends outbound audio; the engine owns the device and its lifecycle.
    }
  }

  async #close(signal: AbortSignal): Promise<CloseOutcome> {
    this.counters.closeAttempts = 1;
    const wasActive = this.#phase === "active";
    this.#phase = "closing";
    // Media first: nothing captured before this point may be sent once close begins.
    const revoking = this.#peer?.revokeMedia(MEDIA_REVOKE_MS);
    this.#actions?.stop();
    const revoked = revoking === undefined ? "killed" : await revoking;
    if (this.#peer !== undefined && revoked === "killed") {
      this.counters.mediaRevokeKills++;
      this.#noteCloseTermination("media_revoke_killed");
    } else if (revoked === "sent_after_revoke") {
      this.counters.mediaSentAfterRevoke++;
    }
    const peerAlive = revoked !== "killed";
    if (peerAlive && wasActive && !this.#confirmed && this.#channelOpen && !signal.aborted) {
      this.#send(encodeClose);
      this.counters.closeRequestsSent++;
      await this.#waitForAcknowledgment(signal);
    } else if (!this.#confirmed) {
      if (!wasActive) {
        this.#noteCloseTermination("not_active");
      } else if (!this.#channelOpen) {
        this.#noteCloseTermination("channel_unavailable");
      }
    }
    if (!this.#confirmed && signal.aborted) {
      this.#noteCloseTermination("local_abort");
    }
    await this.#peer?.close(SESSION_BOUNDS.peerCloseMs, signal);
    this.#noteCloseTermination("local_release");
    this.#phase = "ended";
    this.#report();
    return { confirmed: this.#confirmed };
  }

  #waitForAcknowledgment(signal: AbortSignal): Promise<void> {
    if (this.#confirmed || signal.aborted) {
      return Promise.resolve();
    }
    const startedAt = this.#clock.now();
    return new Promise((resolve) => {
      const done = (): void => {
        this.counters.closeAckWaitMs = Math.min(
          SESSION_BOUNDS.closeAcknowledgeMs,
          Math.max(0, Math.round(this.#clock.now() - startedAt)),
        );
        if (!this.#confirmed) {
          this.#noteCloseTermination(signal.aborted ? "local_abort" : "acknowledge_timeout");
        }
        timer.cancel();
        signal.removeEventListener("abort", done);
        this.#acknowledged = undefined;
        resolve();
      };
      this.#acknowledged = done;
      const timer: Timer = this.#clock.setTimer(SESSION_BOUNDS.closeAcknowledgeMs, done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #noteCloseTermination(reason: keyof typeof CLOSE_TERMINATIONS): void {
    if (this.counters.closeTermination === CLOSE_TERMINATIONS.not_requested) {
      this.counters.closeTermination = CLOSE_TERMINATIONS[reason];
    }
  }

  /** Report this attempt once: at release, or when `connect` abandons it. */
  #report(): void {
    if (this.#reported) {
      return;
    }
    this.#reported = true;
    const peer = this.#peer;
    if (peer !== undefined) {
      this.counters.outboundFramesSent = peer.counters.outboundFramesSent;
      this.counters.outboundFramesDropped = peer.counters.outboundFramesDropped;
    }
    if (this.#diagnostics === undefined) {
      return;
    }
    // Attempt fields first: clients list them in this order.
    const diagnostics: LiveAttemptDiagnostics = {
      attempt: this.#attempt,
      stage: this.#stage,
      outcome: ATTEMPT_OUTCOMES[this.#outcome ?? "ended_before_start"],
      httpStatus: this.#httpStatus,
      answerCandidates: this.#candidates?.seen ?? 0,
      answerCandidatesUsed: this.#candidates?.used ?? 0,
      ...this.counters,
    };
    try {
      this.#diagnostics(Object.freeze(diagnostics));
    } catch {
      // Diagnostics are optional and never affect the session.
    }
  }

  #emit(event: ProviderEvent): void {
    try {
      this.#request.events(event);
    } catch {
      // The engine's sink contains its own faults.
    }
  }
}
