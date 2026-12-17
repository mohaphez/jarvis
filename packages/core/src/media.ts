import type {
  AudioCapture,
  AudioFrame,
  AudioPlayback,
  InterruptionAuthority,
  SessionCapture,
  SessionPlayback,
} from "./ports.js";

type FrameResult = IteratorResult<AudioFrame, undefined>;

const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

/** Reads one capture iterator may have waiting at once. Real consumers wait for one frame. */
export const MAX_OUTSTANDING_CAPTURE_READS = 4;

/** Subscribe to session invalidation; returns an unsubscribe function. */
export type InvalidationSubscription = (listener: () => void) => () => void;

interface OutstandingRead {
  readonly resolve: (result: FrameResult) => void;
}

/**
 * Capture as the provider sees it: frames flow only while the session is current.
 *
 * Memory stays bounded by the reads currently waiting, not by audio delivered: each iterator
 * holds one invalidation subscription and a set of at most
 * {@link MAX_OUTSTANDING_CAPTURE_READS} waiting reads, and a read leaves that set as soon as it
 * settles. Nothing keeps a delivered frame. On invalidation every waiting read resolves as
 * finished at once; a frame or error the device produces later for such a read is dropped.
 */
export function bindCapture(
  capture: AudioCapture,
  isCurrent: () => boolean,
  onInvalidate: InvalidationSubscription,
): SessionCapture {
  return {
    frames: {
      [Symbol.asyncIterator]: (): AsyncIterator<AudioFrame, undefined> => {
        const source = capture.frames[Symbol.asyncIterator]();
        const outstanding = new Set<OutstandingRead>();
        let closed = false;
        let unsubscribe: (() => void) | undefined;

        const close = (): void => {
          closed = true;
          unsubscribe?.();
          unsubscribe = undefined;
          const waiting = [...outstanding];
          outstanding.clear();
          for (const read of waiting) {
            read.resolve(DONE);
          }
        };
        unsubscribe = onInvalidate(close);

        return {
          next: (): Promise<FrameResult> => {
            if (closed || !isCurrent()) {
              close();
              return Promise.resolve(DONE);
            }
            if (outstanding.size >= MAX_OUTSTANDING_CAPTURE_READS) {
              return Promise.reject(new RangeError("too many outstanding capture reads"));
            }
            return new Promise<FrameResult>((resolve, reject) => {
              const read: OutstandingRead = { resolve };
              outstanding.add(read);
              let pending: Promise<FrameResult>;
              try {
                pending = Promise.resolve(source.next());
              } catch (error) {
                outstanding.delete(read);
                reject(error instanceof Error ? error : new Error("capture read failed"));
                return;
              }
              pending.then(
                (result) => {
                  // A read already finished by invalidation or return drops its late frame.
                  if (!outstanding.delete(read)) {
                    return;
                  }
                  if (result.done === true || !isCurrent()) {
                    close();
                    resolve(DONE);
                  } else {
                    resolve(result);
                  }
                },
                (error: unknown) => {
                  if (!outstanding.delete(read)) {
                    return;
                  }
                  if (isCurrent()) {
                    reject(error instanceof Error ? error : new Error("capture read failed"));
                  } else {
                    resolve(DONE);
                  }
                },
              );
            });
          },
          return: async (): Promise<FrameResult> => {
            close();
            try {
              await source.return?.();
            } catch {
              // The engine releases capture; a failing iterator return changes nothing.
            }
            return DONE;
          },
        };
      },
    },
  };
}

/**
 * Playback as the provider sees it: refuses frames and flushes once the session is invalidated.
 * The interruption authority is read once; anything but `local-speech` means `provider`.
 */
export function bindPlayback(playback: AudioPlayback, isCurrent: () => boolean): SessionPlayback {
  const interruption: InterruptionAuthority = playback.interruption === "local-speech" ? "local-speech" : "provider";
  return {
    interruption,
    enqueue: (frame) => isCurrent() && playback.enqueue(frame),
    flush: () => {
      if (isCurrent()) {
        playback.flush();
      }
    },
  };
}
