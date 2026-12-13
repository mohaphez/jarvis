import { AUDIO_FORMAT, type ActivitySink, type AudioCapture, type AudioFrame, type AudioPlayback } from "@jarvis/core";

import { EchoCanceller } from "./echo.js";
import { VoiceError, type VoiceFaultCode } from "./errors.js";
import type { VoiceMetrics } from "./metrics.js";
import { FRAME_SAMPLES, SILENCE, isSilent } from "./pcm.js";
import { PLAYOUT, PlayoutBuffer } from "./playout.js";
import { PwCatPlayer, PwCatRecorder, type PwCatSpec } from "./pw-cat.js";
import { SpeechDetector } from "./speech.js";

/** Captured frames waiting for the consumer: 100 ms. Older frames are dropped first. */
const CAPTURE_QUEUE_FRAMES = 5;
/**
 * After a local interruption, incoming audio is the stale reply until local speech has ended
 * and no audible frame has arrived for this long. Silent frames never extend it.
 */
const INTERRUPTION_GAP_MS = 500;
/** Rendered silence after the last audible sample that counts as the end of audible playback: 200 ms. */
const DRAIN_TAIL_TICKS = PLAYOUT.maxReserveFrames;

type FrameResult = IteratorResult<AudioFrame, undefined>;
const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

export interface SessionDevices {
  readonly capture: PwCatSpec;
  readonly playback: PwCatSpec;
  readonly metrics: VoiceMetrics;
  /** Reports a device fault to the host once. */
  readonly fault: (source: "capture" | "playback", code: VoiceFaultCode) => void;
  /** Called once when both directions are released. */
  readonly onClosed: (session: SessionAudio) => void;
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
  readonly #recorder: PwCatRecorder;
  readonly #echo = new EchoCanceller();
  readonly #speech = new SpeechDetector();
  readonly #queue: Int16Array[] = [];
  readonly #openedAt = performance.now();
  #waiting: { resolve: (result: FrameResult) => void; reject: (error: Error) => void } | undefined;
  #iterating = false;
  #captureReleased = false;
  #failed: VoiceError | undefined;
  #playback: SessionPlayback | undefined;
  #speechEndedAt: number | undefined;

  constructor(devices: SessionDevices, activity: ActivitySink) {
    this.#devices = devices;
    this.#activity = activity;
    this.#recorder = new PwCatRecorder(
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
    });
    this.#playback = playback;
    return playback;
  }

  #tick(captured: Int16Array): void {
    const metrics = this.#devices.metrics;
    metrics.captureFrames++;
    const playback = this.#playback?.open === true ? this.#playback : undefined;
    let rendered = SILENCE;
    if (playback !== undefined) {
      rendered = playback.render(this.#speechEndedAt, this.#openedAt);
      if (!isSilent(rendered)) {
        // The reply delay is measured once, at the first audible frame after speech.
        this.#speechEndedAt = undefined;
      }
    }

    const echo = this.#echo.process(captured, rendered);
    if (echo.cancelled) {
      metrics.echoFrames++;
    }
    const speech = this.#speech.update(echo);
    if (speech.speech) {
      metrics.speechFrames++;
      this.#speechEndedAt = undefined;
      if (speech.onset) {
        this.#playback?.localSpeech(true);
        if (playback?.audible === true) {
          playback.interrupt();
        }
      }
      this.#activity("speech");
    } else if (speech.ended) {
      this.#speechEndedAt = performance.now();
      this.#playback?.localSpeech(false);
    }

    const waiting = this.#waiting;
    if (waiting !== undefined) {
      this.#waiting = undefined;
      waiting.resolve({ done: false, value: { samples: echo.samples } });
      return;
    }
    if (this.#queue.length === CAPTURE_QUEUE_FRAMES) {
      this.#queue.shift();
      metrics.captureDrops++;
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
    this.#playback?.localSpeech(false);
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
 * Interruption gate: the gate closes, once per local speech segment, when speech onset finds
 * audible audio queued, or when audible audio arrives while confirmed speech is in progress
 * (for example after a flush emptied the queue before onset); it discards the queue. While
 * closed, every incoming frame is discarded. Silent frames alone never close it. It reopens on
 * the first frame after local speech has ended and no audible frame has arrived for 500 ms;
 * silent frames do not extend that wait. A provider `flush` discards the queue but does not
 * reopen the gate: it does not show that the user stopped speaking or that the stale reply
 * stopped.
 */
class SessionPlayback implements AudioPlayback {
  readonly exited: Promise<void>;
  readonly #devices: SessionDevices;
  readonly #activity: ActivitySink;
  readonly #playout = new PlayoutBuffer();
  readonly #player: PwCatPlayer;
  readonly #onReleased: () => void;
  #open = true;
  #audiblePending = false;
  /** Samples pushed and consumed (rendered or discarded) since open; never reset. */
  #pushedSamples = 0;
  #consumedSamples = 0;
  /** `#pushedSamples` at the end of the newest audible frame queued. */
  #audibleUntil = 0;
  /** Silent renders since the last audible one. */
  #silentTicks = 0;
  #gateClosed = false;
  #lastStaleAudibleAt = 0;
  #localSpeech = false;

  constructor(devices: SessionDevices, activity: ActivitySink, onReleased: () => void) {
    this.#devices = devices;
    this.#activity = activity;
    this.#onReleased = onReleased;
    this.#player = new PwCatPlayer(devices.playback, (code) => {
      if (this.#open) {
        this.#discard();
        devices.fault("playback", code);
      }
    });
    this.exited = this.#player.exited;
    devices.metrics.targetMs = this.#playout.targetFrames * AUDIO_FORMAT.frameMs;
  }

  get open(): boolean {
    return this.#open;
  }

  /** Audible audio is queued or playing. */
  get audible(): boolean {
    return this.#audiblePending;
  }

  enqueue(frame: AudioFrame): boolean {
    if (!this.#open || !(frame.samples instanceof Int16Array) || frame.samples.length === 0) {
      return false;
    }
    const metrics = this.#devices.metrics;
    const audible = !isSilent(frame.samples);
    if (!this.#gateClosed && this.#localSpeech && audible) {
      // Audible output while the user is already speaking: the onset found nothing audible
      // queued (for example after a flush), so the hold starts here, once per speech segment.
      this.interrupt();
    }
    if (this.#gateClosed) {
      const now = performance.now();
      if (this.#localSpeech || now - this.#lastStaleAudibleAt < INTERRUPTION_GAP_MS) {
        // Still the interrupted reply, or the user is still talking. Silence never extends it.
        if (audible) {
          this.#lastStaleAudibleAt = now;
        }
        metrics.interruptedDrops++;
        return false;
      }
      this.#gateClosed = false;
    }
    if (!this.#playout.push(frame.samples)) {
      metrics.playbackDrops++;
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

  /** Local speech segment started or ended (from the capture tick). */
  localSpeech(active: boolean): void {
    this.#localSpeech = active;
  }

  release(): void {
    if (!this.#open) {
      return;
    }
    this.#discard();
    this.#open = false;
    this.#player.release();
    this.#onReleased();
  }

  /** Local barge-in: discard queued audio and the rest of the interrupted reply. */
  interrupt(): void {
    this.#devices.metrics.interruptions++;
    this.#gateClosed = true;
    this.#lastStaleAudibleAt = performance.now();
    this.#discard();
  }

  render(speechEndedAt: number | undefined, openedAt: number): Int16Array {
    const metrics = this.#devices.metrics;
    const underrunsBefore = this.#playout.underruns;
    const rendered = this.#playout.render();
    if (!this.#player.write(rendered.samples)) {
      metrics.playbackWriteDrops++;
    }
    metrics.bufferedMs = Math.round((this.#playout.bufferedSamples / FRAME_SAMPLES) * AUDIO_FORMAT.frameMs);
    metrics.targetMs = this.#playout.targetFrames * AUDIO_FORMAT.frameMs;
    metrics.underruns += this.#playout.underruns - underrunsBefore;
    this.#consumedSamples += rendered.consumed;
    if (rendered.kind === "audio") {
      metrics.playbackFrames++;
    }
    if (isSilent(rendered.samples)) {
      this.#silentTicks++;
      // Drain only when no queued audible sample remains and its silent tail has played.
      if (this.#consumedSamples >= this.#audibleUntil && this.#silentTicks >= DRAIN_TAIL_TICKS) {
        this.#drained();
      }
    } else {
      this.#silentTicks = 0;
      const now = performance.now();
      if (metrics.firstAudibleMs < 0) {
        metrics.firstAudibleMs = Math.round(now - openedAt);
      }
      if (speechEndedAt !== undefined) {
        metrics.lastResponseDelayMs = Math.round(now - speechEndedAt);
      }
    }
    return rendered.samples;
  }

  #discard(): void {
    this.#playout.clear();
    this.#consumedSamples = this.#pushedSamples;
    this.#devices.metrics.bufferedMs = 0;
    this.#drained();
  }

  #drained(): void {
    if (this.#audiblePending) {
      this.#audiblePending = false;
      this.#activity("playback-drained");
    }
  }
}
