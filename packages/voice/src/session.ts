import { AUDIO_FORMAT, type ActivitySink, type AudioCapture, type AudioFrame, type AudioPlayback } from "@jarvis/core";

import { EchoCanceller } from "./echo.js";
import { VoiceError, type VoiceFaultCode } from "./errors.js";
import { addVoiceMetric, incrementVoiceMetric, setVoiceMetric, type VoiceMetrics } from "./metrics.js";
import { FRAME_SAMPLES, SILENCE, isSilent } from "./pcm.js";
import { PLAYOUT, PlayoutBuffer } from "./playout.js";
import { type CaptureRecorder, createRecorder, PwCatPlayer, type PwCatSpec, type RecorderSpec } from "./pw-cat.js";
import { SpeechDetector } from "./speech.js";

/** Captured frames waiting for the consumer: 100 ms. Older frames are dropped first. */
const CAPTURE_QUEUE_FRAMES = 5;
/** Rendered silence after the last audible sample that counts as the end of audible playback: 200 ms. */
const DRAIN_TAIL_TICKS = PLAYOUT.maxReserveFrames;
/**
 * Incoming quiet that ends a reply stream: the same 200 ms of silence that ends audible playback.
 * Used after an interruption when the interrupted reply had already stopped by the time local
 * speech ended (see {@link SessionPlayback}).
 */
const REPLY_END_QUIET_MS = DRAIN_TAIL_TICKS * AUDIO_FORMAT.frameMs;
/**
 * After an interruption whose reply kept arriving past the end of local speech, incoming audio
 * is that stale reply until no audible frame has arrived for this long. Silent frames never
 * extend it.
 */
const INTERRUPTION_GAP_MS = 500;
/** Actual silent provider frames required before an interrupted old stream can yield to a new burst. */
const INTERRUPTED_REPLY_QUIET_FRAMES = INTERRUPTION_GAP_MS / AUDIO_FORMAT.frameMs;
/**
 * Local speech counts as the user actually voicing for 60 ms after the latest confirmed speech
 * frame: the onset length, so brief dips inside a word still count. The rest of the detector's
 * 200 ms quiet hangover does not, so a reply that starts just after the user stopped plays.
 */
const VOICING_WINDOW_MS = 3 * AUDIO_FORMAT.frameMs;

type FrameResult = IteratorResult<AudioFrame, undefined>;
const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

export interface SessionDevices {
  readonly capture: RecorderSpec;
  readonly playback: PwCatSpec;
  /** Metrics for this conversation only. */
  readonly metrics: VoiceMetrics;
  /** Cumulative adapter metrics, updated by the same operations as the conversation metrics. */
  readonly lifetimeMetrics: VoiceMetrics;
  /** Reports a device fault to the host once. */
  readonly fault: (source: "capture" | "playback", code: VoiceFaultCode) => void;
  /** Called once when both directions are released. */
  readonly onClosed: (session: SessionAudio) => void;
  /** Earlier outside output must exit before this session creates its player. Capture never waits. */
  readonly outputWait?: Promise<void>;
  /** Audible provider media revokes any older outside cue before its output can delay a reply. */
  readonly onProviderAudio?: () => void;
}

/**
 * One session's duplex audio. A fresh pw-cat recorder starts at `openCapture`, so no standby
 * or earlier-session audio can reach it. Each captured frame is one device tick: it renders
 * one playback frame, writes it to the output, removes its echo from the capture using that
 * rendered PCM, detects speech and queues the capture for the single consumer.
 */
export class SessionAudio {
  readonly capture: AudioCapture;
  readonly #devices: SessionDevices;
  readonly #activity: ActivitySink;
  readonly #recorder: CaptureRecorder;
  readonly #echo = new EchoCanceller();
  readonly #speech = new SpeechDetector();
  readonly #queue: Int16Array[] = [];
  readonly #openedAt = performance.now();
  #waiting: { resolve: (result: FrameResult) => void; reject: (error: Error) => void } | undefined;
  #iterating = false;
  #captureReleased = false;
  #failed: VoiceError | undefined;
  #playback: SessionPlayback | undefined;
  /** For the reply-delay metric only: cleared at the first audible frame after speech. */
  #speechEndedAt: number | undefined;
  #cueGeneration = 0;
  #cueSettlement: { readonly generation: number; readonly resolve: () => void } | undefined;

  constructor(devices: SessionDevices, activity: ActivitySink) {
    this.#devices = devices;
    this.#activity = activity;
    this.#recorder = createRecorder(
      devices.capture,
      (frame) => {
        this.#tick(frame);
      },
      (code) => {
        this.#failCapture(code);
      },
    );
    this.capture = {
      frames: { [Symbol.asyncIterator]: () => this.#iterator() },
      release: () => {
        this.#releaseCapture();
      },
    };
  }

  get captureOpen(): boolean {
    return !this.#captureReleased;
  }

  openPlayback(activity: ActivitySink): AudioPlayback {
    if (this.#captureReleased) {
      throw new VoiceError("playback_without_capture");
    }
    if (this.#playback !== undefined) {
      throw new VoiceError("playback_busy");
    }
    const playback = new SessionPlayback(this.#devices, activity, () => {
      this.#closedIfDone();
    }, () => {
      this.#cueGeneration++;
      this.#cueSettlement?.resolve();
      this.#cueSettlement = undefined;
    });
    this.#playback = playback;
    return playback;
  }

  /** Bind delayed cue rendering to this session and invalidate an older delayed render. */
  beginCue(): number {
    this.#cueGeneration++;
    this.#playback?.cancelCue();
    return this.#cueGeneration;
  }

  /** Queue a local cue on this session's only player; provider audio and user speech win. */
  playCue(frames: readonly Int16Array[], generation: number): Promise<void> | undefined {
    if (generation !== this.#cueGeneration || this.#playback?.playCue(frames) !== true) {
      return undefined;
    }
    return new Promise((resolve) => {
      this.#cueSettlement = { generation, resolve };
    });
  }

  /** Invalidate pending or playing local audio without touching provider playback state. */
  cancelCue(): void {
    this.#cueGeneration++;
    this.#cueSettlement?.resolve();
    this.#cueSettlement = undefined;
    this.#playback?.cancelCue();
  }

  #tick(captured: Int16Array): void {
    const metrics = this.#devices.metrics;
    incrementVoiceMetric(metrics, this.#devices.lifetimeMetrics, "captureFrames");
    const playback = this.#playback?.open === true ? this.#playback : undefined;
    let rendered = SILENCE;
    if (playback !== undefined) {
      const output = playback.render(this.#speechEndedAt, this.#openedAt);
      rendered = output.samples;
      if (output.provider && !isSilent(rendered)) {
        // The reply delay is measured once, at the first audible frame after speech.
        this.#speechEndedAt = undefined;
      }
    }

    const echo = this.#echo.process(captured, rendered);
    if (echo.cancelled) {
      incrementVoiceMetric(metrics, this.#devices.lifetimeMetrics, "echoFrames");
    }
    const speech = this.#speech.update(echo);
    if (speech.speech) {
      incrementVoiceMetric(metrics, this.#devices.lifetimeMetrics, "speechFrames");
      this.#speechEndedAt = undefined;
      this.#playback?.localVoice(performance.now());
      this.#activity("speech");
    } else if (speech.ended) {
      const endedAt = performance.now();
      this.#speechEndedAt = endedAt;
      this.#playback?.localSpeechEnded(endedAt);
      this.#activity("speech-ended");
    }

    const waiting = this.#waiting;
    if (waiting !== undefined) {
      this.#waiting = undefined;
      waiting.resolve({ done: false, value: { samples: echo.samples } });
      return;
    }
    if (this.#queue.length === CAPTURE_QUEUE_FRAMES) {
      this.#queue.shift();
      incrementVoiceMetric(metrics, this.#devices.lifetimeMetrics, "captureDrops");
    }
    this.#queue.push(echo.samples);
  }

  #iterator(): AsyncIterator<AudioFrame, undefined> {
    if (this.#iterating) {
      throw new VoiceError("capture_busy");
    }
    this.#iterating = true;
    return {
      next: (): Promise<FrameResult> => {
        if (this.#failed !== undefined) {
          return Promise.reject(this.#failed);
        }
        if (this.#captureReleased) {
          return Promise.resolve(DONE);
        }
        const frame = this.#queue.shift();
        if (frame !== undefined) {
          return Promise.resolve({ done: false, value: { samples: frame } });
        }
        if (this.#waiting !== undefined) {
          return Promise.reject(new VoiceError("capture_busy"));
        }
        return new Promise((resolve, reject) => {
          this.#waiting = { resolve, reject };
        });
      },
      return: (): Promise<FrameResult> => {
        this.#releaseCapture();
        return Promise.resolve(DONE);
      },
    };
  }

  #failCapture(code: VoiceFaultCode): void {
    if (this.#captureReleased) {
      return;
    }
    this.#failed = new VoiceError("device_fault", code);
    const waiting = this.#waiting;
    this.#waiting = undefined;
    this.#clearCapture();
    waiting?.reject(this.#failed);
    this.#devices.fault("capture", code);
  }

  #releaseCapture(): void {
    if (this.#captureReleased) {
      return;
    }
    this.#captureReleased = true;
    this.#recorder.release();
    const waiting = this.#waiting;
    this.#waiting = undefined;
    this.#clearCapture();
    waiting?.resolve(DONE);
    this.#closedIfDone();
  }

  #clearCapture(): void {
    for (const frame of this.#queue) {
      frame.fill(0);
    }
    this.#queue.length = 0;
    this.#echo.clear();
    this.#speech.clear();
    this.#speechEndedAt = undefined;
    this.#playback?.localSpeechCleared();
  }

  #closedIfDone(): void {
    if (this.#captureReleased && (this.#playback === undefined || !this.#playback.open)) {
      this.#devices.onClosed(this);
    }
  }

  /** Release both directions (adapter shutdown). */
  release(): void {
    this.#releaseCapture();
    this.#playback?.release();
  }

  /** Children of this session, for bounded shutdown. */
  exited(): Promise<void>[] {
    return [this.#recorder.exited, ...(this.#playback === undefined ? [] : [this.#playback.exited])];
  }
}

/**
 * Session playback, clocked by the capture tick. Queued audio is bounded by the playout
 * buffer (240 ms). `flush` discards it synchronously.
 *
 * Activity: `playback-audible` when a non-silent frame is queued. `playback-drained` once per
 * audible period, when every audible sample queued so far has been rendered and 200 ms of
 * silence followed, whether the transport keeps sending silent frames or nothing at all; or
 * at once when a flush or interruption discards queued audible audio.
 *
 * This playback is the session's interruption authority (`local-speech`): it decides from
 * confirmed local speech alone, never from transcripts.
 *
 * Interruption gate. It closes and discards the queue when the user is voicing (a confirmed
 * speech frame within the last 60 ms) while audible audio is queued, or when audible audio
 * arrives while the user is voicing, whichever comes first, so flush/onset order does not
 * matter. Silent frames never close it. While closed, every incoming frame is discarded and
 * each discarded audible frame marks the interrupted stream as still arriving. It never reopens
 * during local speech. First output that begins during that speech after old audio drained may
 * continue as soon as the speech segment ends. An actually interrupted old stream must first
 * supply 500 ms of consecutive silent provider frames before a new burst gets that recovery;
 * audible frames restart the count and stalled wall time does not advance it. Recovered audible
 * frames do not refresh the stale-stream timestamp. Other holds reopen after enough audible-free time:
 * - 200 ms (the playback drain tail) when the interrupted stream had already gone quiet by the
 *   end of local speech. The provider stopped the old reply while the user spoke, so audio that
 *   resumes after the user finished is taken as the new reply.
 * - 500 ms when the interrupted stream was still arriving after local speech ended. That is the
 *   old reply carrying on, and it stays suppressed until it pauses that long.
 * A provider `flush` discards the queue but never reopens the gate. Explicit `silence()` never
 * enables continuous-burst recovery. Residual: an old reply that pauses for 200 ms or more across
 * the end of local speech and then resumes is played as if new; raw audio carries no reply identity.
 */
class SessionPlayback implements AudioPlayback {
  readonly exited: Promise<void>;
  readonly #devices: SessionDevices;
  readonly #activity: ActivitySink;
  readonly #playout = new PlayoutBuffer();
  #player: PwCatPlayer | undefined;
  readonly #onReleased: () => void;
  readonly #onCueInvalidated: () => void;
  #open = true;
  #audiblePending = false;
  /** Samples pushed and consumed (rendered or discarded) since open; never reset. */
  #pushedSamples = 0;
  #consumedSamples = 0;
  /** `#pushedSamples` at the end of the newest audible frame queued. */
  #audibleUntil = 0;
  /** Silent renders since the last audible one. */
  #silentTicks = 0;
  readonly interruption = "local-speech";
  #gateClosed = false;
  #lastStaleAudibleAt = 0;
  /** A distinct held burst started during local speech and may continue after its end. */
  #continuousReplyHeld = false;
  /** Consecutive silent provider frames observed while an interrupted old stream is held. */
  #heldSilentFrames = 0;
  /** The hold began with old audible output pending, rather than with first output during speech. */
  #interruptedStreamHeld = false;
  /** Explicit stop never turns a later held burst into a continuous-reply recovery. */
  #stopHeld = false;
  /** A confirmed local speech segment is in progress, hangover included. */
  #localSpeech = false;
  #voicedAt = Number.NEGATIVE_INFINITY;
  #localSpeechEndedAt: number | undefined;
  #localCue: { readonly frames: readonly Int16Array[]; index: number } | undefined;

  constructor(devices: SessionDevices, activity: ActivitySink, onReleased: () => void, onCueInvalidated: () => void) {
    this.#devices = devices;
    this.#activity = activity;
    this.#onReleased = onReleased;
    this.#onCueInvalidated = onCueInvalidated;
    this.exited = this.#openPlayer(devices);
    setVoiceMetric(
      devices.metrics,
      devices.lifetimeMetrics,
      "targetMs",
      this.#playout.targetFrames * AUDIO_FORMAT.frameMs,
    );
  }

  async #openPlayer(devices: SessionDevices): Promise<void> {
    try {
      await devices.outputWait;
    } catch {
      // An earlier advisory output cannot prevent the real session output from opening.
    }
    if (!this.#open) {
      return;
    }
    const player = new PwCatPlayer(devices.playback, (code) => {
      if (this.#open) {
        this.#discard();
        devices.fault("playback", code);
      }
    });
    this.#player = player;
    await player.exited;
  }

  get open(): boolean {
    return this.#open;
  }

  /** Audible audio is queued or playing. */
  get audible(): boolean {
    return this.#audiblePending;
  }

  /** Local cues bypass provider activity, reply timing, interruption and drop accounting. */
  playCue(frames: readonly Int16Array[]): boolean {
    if (
      !this.#open ||
      frames.length === 0 ||
      frames.length > 100 ||
      frames.some((frame) => !(frame instanceof Int16Array) || frame.length !== FRAME_SAMPLES) ||
      this.#localSpeech ||
      this.#audiblePending ||
      this.#gateClosed
    ) {
      return false;
    }
    if (this.#pushedSamples !== this.#consumedSamples) {
      // Only silent transport can be pending here. Drop that backlog without a drop/activity metric.
      this.#playout.clear();
      this.#consumedSamples = this.#pushedSamples;
      setVoiceMetric(this.#devices.metrics, this.#devices.lifetimeMetrics, "bufferedMs", 0);
    }
    this.#localCue = { frames, index: 0 };
    return true;
  }

  cancelCue(): void {
    this.#onCueInvalidated();
    this.#clearLocalCue();
  }

  enqueue(frame: AudioFrame): boolean {
    if (!this.#open || !(frame.samples instanceof Int16Array) || frame.samples.length === 0) {
      return false;
    }
    const metrics = this.#devices.metrics;
    const lifetime = this.#devices.lifetimeMetrics;
    const audible = !isSilent(frame.samples);
    if (audible) {
      this.#devices.onProviderAudio?.();
      this.#onCueInvalidated();
      this.#clearLocalCue();
    } else if (this.#localCue !== undefined) {
      // Silent transport keeps its real-time cadence without displacing or queuing behind a cue.
      this.#pushedSamples += frame.samples.length;
      this.#consumedSamples += frame.samples.length;
      return true;
    }
    if (audible && !this.#gateClosed && this.#localSpeech) {
      const now = performance.now();
      if (this.#voicing(now)) {
        // A new output burst starts while the user is voicing and no old audio is pending. Hold
        // it now, but let that same burst continue once the speech segment has ended.
        this.interrupt(now);
        this.#continuousReplyHeld = true;
      }
    }
    if (this.#gateClosed) {
      const now = performance.now();
      if (
        this.#localSpeech &&
        audible &&
        this.#interruptedStreamHeld &&
        this.#heldSilentFrames >= INTERRUPTED_REPLY_QUIET_FRAMES &&
        !this.#stopHeld
      ) {
        // Only sustained provider quiet separates a new burst from an actually interrupted old
        // stream. One silent frame, including one in the detector hangover, is not a boundary.
        this.#continuousReplyHeld = true;
      }
      if (!this.#reopens(now)) {
        // A continuous fresh burst keeps its original boundary. Other audible rejects prove that
        // the interrupted stream is still arriving and restart its observed quiet-frame count.
        if (audible) {
          this.#heldSilentFrames = 0;
          if (!this.#continuousReplyHeld) {
            this.#lastStaleAudibleAt = now;
          }
        } else if (this.#interruptedStreamHeld && !this.#stopHeld) {
          this.#heldSilentFrames++;
        }
        incrementVoiceMetric(metrics, lifetime, "interruptedDrops");
        const key = this.#localSpeech
          ? audible
            ? "interruptedAudibleDuringSpeech"
            : "interruptedSilentDuringSpeech"
          : audible
            ? "interruptedAudibleAfterSpeech"
            : "interruptedSilentAfterSpeech";
        incrementVoiceMetric(metrics, lifetime, key);
        return false;
      }
      this.#gateClosed = false;
      this.#continuousReplyHeld = false;
      this.#heldSilentFrames = 0;
      this.#interruptedStreamHeld = false;
      this.#stopHeld = false;
      incrementVoiceMetric(metrics, lifetime, "gateRecoveries");
    }
    if (!this.#playout.push(frame.samples)) {
      incrementVoiceMetric(metrics, lifetime, "playbackDrops");
      return false;
    }
    this.#pushedSamples += frame.samples.length;
    if (audible) {
      this.#audibleUntil = this.#pushedSamples;
      this.#audiblePending = true;
      this.#activity("playback-audible");
    }
    return true;
  }

  flush(): void {
    this.#discard();
  }

  /** A confirmed local speech frame (from the capture tick). */
  localVoice(now: number): void {
    this.#onCueInvalidated();
    this.#clearLocalCue();
    this.#localSpeech = true;
    this.#voicedAt = now;
    if (!this.#gateClosed && this.#audiblePending) {
      this.#activity("playback-interrupted");
      this.interrupt(now);
      this.#interruptedStreamHeld = true;
    }
  }

  /** The local speech segment ended (from the capture tick). */
  localSpeechEnded(now: number): void {
    this.#localSpeech = false;
    this.#localSpeechEndedAt = now;
  }

  /** Capture closed or failed: no local speech evidence remains. */
  localSpeechCleared(): void {
    this.#onCueInvalidated();
    this.#clearLocalCue();
    this.#localSpeech = false;
    this.#voicedAt = Number.NEGATIVE_INFINITY;
  }

  /** Stop the reply that is playing (spoken "stop talking"): hold it like an interruption. */
  silence(): void {
    this.#onCueInvalidated();
    this.#clearLocalCue();
    if (this.#open && (this.#audiblePending || this.#gateClosed)) {
      this.#hold(performance.now());
      this.#stopHeld = true;
    }
  }

  release(): void {
    if (!this.#open) {
      return;
    }
    this.#discard();
    this.#open = false;
    this.#player?.release();
    this.#onReleased();
  }

  /** Local barge-in: discard queued audio and the rest of the interrupted reply. */
  interrupt(now: number): void {
    incrementVoiceMetric(this.#devices.metrics, this.#devices.lifetimeMetrics, "interruptions");
    this.#hold(now);
  }

  #hold(now: number): void {
    this.#gateClosed = true;
    this.#lastStaleAudibleAt = now;
    this.#continuousReplyHeld = false;
    this.#heldSilentFrames = 0;
    this.#interruptedStreamHeld = false;
    this.#stopHeld = false;
    this.#discard();
  }

  #voicing(now: number): boolean {
    return this.#localSpeech && now - this.#voicedAt <= VOICING_WINDOW_MS;
  }

  /** Whether a closed gate reopens for a frame arriving `now`. See the class comment. */
  #reopens(now: number): boolean {
    if (this.#localSpeech) {
      return false;
    }
    if (this.#continuousReplyHeld) {
      return true;
    }
    const endedAt = this.#localSpeechEndedAt;
    const staleStoppedFirst = endedAt !== undefined && this.#lastStaleAudibleAt <= endedAt;
    return now - this.#lastStaleAudibleAt >= (staleStoppedFirst ? REPLY_END_QUIET_MS : INTERRUPTION_GAP_MS);
  }

  render(speechEndedAt: number | undefined, openedAt: number): { readonly samples: Int16Array; readonly provider: boolean } {
    const player = this.#player;
    if (player === undefined) {
      // Deferred teardown never consumes provider audio or supplies an unwritten echo reference.
      return { samples: SILENCE, provider: true };
    }
    const local = this.#renderLocalCue(player);
    if (local !== undefined) {
      return { samples: local, provider: false };
    }
    const metrics = this.#devices.metrics;
    const lifetime = this.#devices.lifetimeMetrics;
    const underrunsBefore = this.#playout.underruns;
    const rendered = this.#playout.render();
    const written = player.write(rendered.samples);
    if (!written) {
      incrementVoiceMetric(metrics, lifetime, "playbackWriteDrops");
    }
    setVoiceMetric(
      metrics,
      lifetime,
      "bufferedMs",
      Math.round((this.#playout.bufferedSamples / FRAME_SAMPLES) * AUDIO_FORMAT.frameMs),
    );
    setVoiceMetric(metrics, lifetime, "targetMs", this.#playout.targetFrames * AUDIO_FORMAT.frameMs);
    addVoiceMetric(metrics, lifetime, "underruns", this.#playout.underruns - underrunsBefore);
    this.#consumedSamples += rendered.consumed;
    if (rendered.kind === "audio") {
      incrementVoiceMetric(metrics, lifetime, "playbackFrames");
    }
    if (isSilent(rendered.samples)) {
      this.#silentTicks++;
      // Drain only when no queued audible sample remains and its silent tail has played.
      if (this.#consumedSamples >= this.#audibleUntil && this.#silentTicks >= DRAIN_TAIL_TICKS) {
        this.#drained();
      }
    } else {
      this.#silentTicks = 0;
      if (written) {
        incrementVoiceMetric(metrics, lifetime, "playbackAudibleFrames");
      }
      const now = performance.now();
      if (metrics.firstAudibleMs < 0) {
        setVoiceMetric(metrics, lifetime, "firstAudibleMs", Math.round(now - openedAt));
      }
      if (speechEndedAt !== undefined) {
        setVoiceMetric(metrics, lifetime, "lastResponseDelayMs", Math.round(now - speechEndedAt));
      }
    }
    return { samples: rendered.samples, provider: true };
  }

  #renderLocalCue(player: PwCatPlayer): Int16Array | undefined {
    const cue = this.#localCue;
    if (!this.#open || cue === undefined) {
      return undefined;
    }
    const frame = cue.frames[cue.index];
    if (frame === undefined) {
      this.#localCue = undefined;
      return undefined;
    }
    cue.index++;
    if (cue.index === cue.frames.length) {
      this.#localCue = undefined;
      this.#onCueInvalidated();
    }
    // The same player and exact returned samples feed the echo reference in SessionAudio.#tick.
    // Cue write drops are deliberately absent from provider playback diagnostics.
    // Only written PCM may become the echo reference.
    return player.write(frame) ? frame : SILENCE;
  }

  #clearLocalCue(): void {
    this.#localCue = undefined;
  }

  #discard(): void {
    this.#onCueInvalidated();
    this.#clearLocalCue();
    this.#playout.clear();
    this.#consumedSamples = this.#pushedSamples;
    setVoiceMetric(this.#devices.metrics, this.#devices.lifetimeMetrics, "bufferedMs", 0);
    this.#drained();
  }

  #drained(): void {
    if (this.#audiblePending) {
      this.#audiblePending = false;
      this.#activity("playback-drained");
    }
  }
}
