/**
 * WebRTC peer child process. Started by the provider with an empty environment, no inherited
 * Node options and Node's permission model, so it holds no credential and can neither write
 * files nor start processes. It talks only to the parent over stdin/stdout framing
 * (see peer-link.ts) and to the remote peer named in the validated answer.
 *
 * Media, Opus 48 kHz in both directions:
 * - Outbound engine frames go through {@link OutboundPacer}: one packet per frame slot on
 *   this process's clock, a bounded queue, stale and stalled audio dropped.
 * - Revocation is checked synchronously before every send: the sender first drains any
 *   control bytes the parent has already written (a non-blocking read of stdin through the
 *   same frame reader). A `revoke` written before a send therefore always wins, even if this
 *   process was frozen and resumes inside a timer, before the event loop reads stdin.
 * - Inbound packets go through {@link ReorderBuffer} before decoding, so packets reordered
 *   within the hold time are recovered in order. Lost packets become silence of the missing
 *   duration (bounded), then audio of any Opus duration is re-chunked into engine frames.
 *
 * Everything written to the parent shares one output budget. Decoded audio is dropped above
 * its share; any other message that would exceed the budget fails the peer (events are never
 * dropped silently).
 */
import { randomInt } from "node:crypto";
import { readSync } from "node:fs";

import OpusScript from "opusscript";
import {
  type MediaStreamTrack,
  RTCPeerConnection,
  type RTCDataChannel,
  RTCRtpCodecParameters,
  type RTCRtpTransceiver,
  RtpHeader,
  RtpPacket,
} from "werift";

import { OutboundPacer } from "./pacer.js";
import { AUDIO_STAMP_BYTES, encodeFrame, FROM_PEER, FrameReader, monotonicMs, type PeerStart, TO_PEER } from "./peer-link.js";
import { ReorderBuffer } from "./reorder.js";
import { SDP_MAX_BYTES } from "./sdp.js";

const SAMPLE_RATE = 48_000;
/** Longest Opus packet duration, 120 ms, in samples. */
const MAX_DECODED_SAMPLES = 5_760;
/** Frame sizes Opus can encode at 48 kHz (2.5 to 60 ms). */
const OPUS_FRAME_SAMPLES: ReadonlySet<number> = new Set([120, 240, 480, 960, 1_920, 2_880]);
const MAX_RTP_PAYLOAD = 1_500;
/** Total bytes this process may have waiting to reach the parent. */
const MAX_OUTPUT_BACKLOG = 256 * 1024;
/** Share of the output budget decoded audio may use before frames are dropped. */
const MAX_AUDIO_BACKLOG = 64 * 1024;
/** Data-channel send backlog above which the peer fails instead of queueing more. */
const MAX_CHANNEL_BACKLOG = 64 * 1024;
/** How long a packet ahead of a gap waits for the missing one (within the 100 ms playback reserve). */
const REORDER_HOLD_MS = 60;
const REORDER_CAPACITY = 16;
/** Longest gap filled with silence; longer gaps are skipped as a discontinuity. */
const MAX_GAP_SAMPLES = 5_760;
/** Outbound queue: 240 ms, the playback ceiling, so a capture burst is paced, not dropped. */
const PACER_CAPACITY = 12;
/** Outbound frames older than this, measured from capture, are dropped instead of sent. */
const PACER_MAX_AGE_MS = 300;
/** Consecutive outbound packets are never closer than this fraction of a frame. */
const PACER_MIN_SPACING = 0.9;
/** Scratch buffer for the synchronous control drain. */
const CONTROL_READ = Buffer.alloc(64 * 1024);
/** After failing, exit even if the parent stopped reading. */
const EXIT_GRACE_MS = 500;

let peer: RTCPeerConnection | undefined;
let transceiver: RTCRtpTransceiver | undefined;
let channel: RTCDataChannel | undefined;
let encoder: OpusScript | undefined;
let decoder: OpusScript | undefined;
let pacer: OutboundPacer | undefined;
let reorderTimer: NodeJS.Timeout | undefined;
let maxMessageBytes = 0;
let samplesPerFrame = 0;
let ending = false;
let revoked = false;

/**
 * Shared-clock time at which the last RTP packet had been written to the socket, reported at
 * revocation. Set only after Node's `sendmsg` tick has run, so a send interrupted by a freeze
 * and completed after a revocation is reported as such, never as an earlier send.
 */
let lastSendAt = -1;
let sequence = randomInt(0, 0x10000);
let timestamp = randomInt(0, 0x1_0000_0000);
let firstPacket = true;

const reorder = new ReorderBuffer(REORDER_HOLD_MS, REORDER_CAPACITY);
/** RTP timestamp where the next released packet should start, for gap detection. */
let expectedTimestamp: number | undefined;
let pending = new Int16Array(0);
let pendingSamples = 0;

/** Write a control or event message; fail closed when the parent is not draining output. */
function write(kind: number, payload: Uint8Array): void {
  if (ending) {
    return;
  }
  if (process.stdout.writableLength + payload.byteLength > MAX_OUTPUT_BACKLOG) {
    fail("backpressure");
    return;
  }
  process.stdout.write(encodeFrame(kind, payload));
}

function fail(code: string): void {
  if (ending) {
    return;
  }
  // Bypasses the budget: one small frame so the parent learns why.
  process.stdout.write(encodeFrame(FROM_PEER.failed, Buffer.from(code, "ascii")));
  shutdown(1);
}

function shutdown(exitCode: number): void {
  if (ending) {
    return;
  }
  ending = true;
  pacer?.revoke();
  clearTimeout(reorderTimer);
  process.stdin.pause();
  const closing = peer?.close() ?? Promise.resolve();
  encoder?.delete();
  decoder?.delete();
  encoder = undefined;
  decoder = undefined;
  // Exit once the peer closed and stdout flushed, or after a short grace if the parent stopped
  // reading. The parent also kills this process at its own deadline.
  setTimeout(() => process.exit(exitCode), EXIT_GRACE_MS);
  void closing
    .catch(() => undefined)
    .finally(() => {
      process.stdout.end(() => {
        process.exit(exitCode);
      });
    });
}

async function start(options: PeerStart): Promise<void> {
  maxMessageBytes = options.maxMessageBytes;
  samplesPerFrame = options.samplesPerFrame;
  pending = new Int16Array(samplesPerFrame);
  encoder = new OpusScript(SAMPLE_RATE, 1, OpusScript.Application.VOIP);
  decoder = new OpusScript(SAMPLE_RATE, 1);
  const frameMs = (samplesPerFrame * 1000) / SAMPLE_RATE;
  pacer = new OutboundPacer(
    { frameMs, minSpacingMs: frameMs * PACER_MIN_SPACING, capacity: PACER_CAPACITY, maxAgeMs: PACER_MAX_AGE_MS },
    monotonicMs,
    sendPacket,
  );
  const created = new RTCPeerConnection({
    // No STUN or TURN: nothing reaches a third party, and gathering finishes locally.
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseTcp: false,
    iceUseLinkLocalAddress: false,
    maxMessageSize: maxMessageBytes,
    // Write RTP straight through: no sender-side pacing queue that could hold media.
    bandwidthEstimator: "lightweight",
    codecs: {
      audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: SAMPLE_RATE, channels: 2 })],
      video: [],
    },
  });
  peer = created;
  created.connectionStateChange.subscribe((state) => {
    if (state === "failed" || state === "closed") {
      fail("transport");
    }
  });
  // Only the channel this peer created carries events. Channels the remote opens are closed.
  created.onDataChannel.subscribe((remote) => {
    remote.close();
  });

  const audio = created.addTransceiver("audio", { direction: "sendrecv" });
  transceiver = audio;
  audio.onTrack.subscribe((track) => {
    receive(track);
  });

  const events = created.createDataChannel("oai-events", { ordered: true });
  channel = events;
  events.stateChanged.subscribe((state) => {
    if (state === "open") {
      write(FROM_PEER.open, new Uint8Array(0));
    } else if (state === "closed") {
      fail("channel_closed");
    }
  });
  events.onMessage.subscribe((message) => {
    if (typeof message !== "string") {
      fail("binary_message");
      return;
    }
    const bytes = Buffer.from(message, "utf8");
    if (bytes.byteLength > maxMessageBytes) {
      fail("oversized_message");
      return;
    }
    write(FROM_PEER.message, bytes);
  });

  await created.setLocalDescription(await created.createOffer());
  if (created.iceGatheringState !== "complete") {
    await new Promise<void>((resolve) => {
      const { unSubscribe } = created.iceGatheringStateChange.subscribe((state) => {
        if (state === "complete") {
          unSubscribe();
          resolve();
        }
      });
    });
  }
  const sdp = created.localDescription?.sdp;
  if (sdp === undefined || Buffer.byteLength(sdp, "utf8") > SDP_MAX_BYTES) {
    fail("offer");
    return;
  }
  write(FROM_PEER.offer, Buffer.from(sdp, "utf8"));
}

function receive(track: MediaStreamTrack): void {
  track.onReceiveRtp.subscribe((rtp) => {
    const payloadType = transceiver?.sender.codec?.payloadType;
    if (ending || payloadType === undefined) {
      return;
    }
    const { header, payload } = rtp;
    if (header.payloadType !== payloadType || payload.length === 0 || payload.length > MAX_RTP_PAYLOAD) {
      return;
    }
    // Copy: the reorder buffer may hold the payload past this callback.
    const released = reorder.push(
      header.sequenceNumber,
      { timestamp: header.timestamp, payload: Buffer.from(payload) },
      monotonicMs(),
    );
    playOut(released);
  });
}

function playOut(packets: readonly { readonly timestamp: number; readonly payload: Buffer }[]): void {
  for (const packet of packets) {
    decodePacket(packet.timestamp, packet.payload);
  }
  // One timer at most, for the earliest gap that may expire.
  clearTimeout(reorderTimer);
  reorderTimer = undefined;
  const deadline = reorder.deadline();
  if (deadline !== undefined && !ending) {
    reorderTimer = setTimeout(
      () => {
        playOut(reorder.release(monotonicMs()));
      },
      Math.max(0, deadline - monotonicMs()),
    );
  }
}

function decodePacket(packetTimestamp: number, payload: Buffer): void {
  if (decoder === undefined) {
    return;
  }
  if (expectedTimestamp !== undefined) {
    const gap = (packetTimestamp - expectedTimestamp) >>> 0;
    // A missing stretch of audio is replaced by silence of the same length, so timing holds.
    if (gap > 0 && gap <= MAX_GAP_SAMPLES) {
      rechunk(new Int16Array(gap));
    }
  }
  let decoded: Buffer;
  try {
    decoded = decoder.decode(payload);
  } catch {
    return;
  }
  const samples = decoded.byteLength >> 1;
  if (samples === 0 || samples > MAX_DECODED_SAMPLES) {
    return;
  }
  expectedTimestamp = (packetTimestamp + samples) >>> 0;
  rechunk(new Int16Array(decoded.buffer, decoded.byteOffset, samples));
}

/** Re-chunk decoded audio of any packet duration into engine frames. */
function rechunk(samples: Int16Array): void {
  let offset = 0;
  while (offset < samples.length) {
    const take = Math.min(samplesPerFrame - pendingSamples, samples.length - offset);
    pending.set(samples.subarray(offset, offset + take), pendingSamples);
    pendingSamples += take;
    offset += take;
    if (pendingSamples === samplesPerFrame) {
      pendingSamples = 0;
      // Audio may be dropped when the parent falls behind; it never displaces events.
      if (process.stdout.writableLength <= MAX_AUDIO_BACKLOG) {
        write(FROM_PEER.audio, new Uint8Array(pending.buffer.slice(0)));
      }
    }
  }
}

/**
 * Read every control byte the parent has already written, without waiting, and handle it now.
 * The parent writes `revoke` synchronously when a session stops, so after this returns any
 * revocation issued before this moment has taken effect.
 */
function drainControl(): void {
  for (;;) {
    let read: number;
    try {
      read = readSync(0, CONTROL_READ, 0, CONTROL_READ.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
        return;
      }
      fail("link");
      return;
    }
    if (read === 0) {
      shutdown(0);
      return;
    }
    if (!reader.push(Buffer.from(CONTROL_READ.subarray(0, read)))) {
      fail("link");
      return;
    }
  }
}

/** Drain pending control input; `false` once media is revoked or the peer is ending. */
function drainedAndStillAllowed(): boolean {
  drainControl();
  return !revoked && !ending;
}

function sendPacket(pcm: Buffer, gapSlots: number): boolean {
  const payloadType = transceiver?.sender.codec?.payloadType;
  if (revoked || ending || encoder === undefined || transceiver === undefined || payloadType === undefined) {
    return false;
  }
  const payload = encoder.encode(pcm, samplesPerFrame);
  // Last check, right before the write: a revocation already written by the parent wins.
  if (!drainedAndStillAllowed()) {
    return false;
  }
  // Silent or skipped slots advance the RTP clock; the next packet starts a talkspurt.
  timestamp = (timestamp + gapSlots * samplesPerFrame) >>> 0;
  const packet = new RtpPacket(
    new RtpHeader({
      payloadType,
      sequenceNumber: sequence,
      timestamp,
      ssrc: transceiver.sender.ssrc,
      marker: firstPacket || gapSlots > 0,
    }),
    payload,
  );
  firstPacket = false;
  sequence = (sequence + 1) & 0xffff;
  timestamp = (timestamp + samplesPerFrame) >>> 0;
  // werift writes RTP synchronously through `socket.send`, whose `sendmsg` runs on a tick
  // queued during that call. A tick queued after it therefore runs after the write.
  transceiver.sender.sendRtp(packet).then(
    () => {
      process.nextTick(() => {
        lastSendAt = monotonicMs();
      });
    },
    () => undefined,
  );
  return true;
}

function queueAudio(frame: Buffer): void {
  if (revoked || pacer === undefined || frame.byteLength !== AUDIO_STAMP_BYTES + samplesPerFrame * 2) {
    return;
  }
  pacer.enqueue(Buffer.from(frame.subarray(AUDIO_STAMP_BYTES)), frame.readDoubleBE(0));
}

function revokeMedia(): void {
  revoked = true;
  pacer?.revoke();
  // Nothing already handed to the sender may leave either.
  transceiver?.sender.stop();
  const report = Buffer.alloc(8);
  report.writeDoubleBE(lastSendAt, 0);
  write(FROM_PEER.revoked, report);
}

function sendText(text: Buffer): void {
  const events = channel;
  if (events?.readyState !== "open" || events.bufferedAmount > MAX_CHANNEL_BACKLOG) {
    fail("channel_unavailable");
    return;
  }
  events.send(text.toString("utf8"));
}

let started = false;
const reader = new FrameReader(TO_PEER, (kind, payload) => {
  if (ending) {
    return;
  }
  switch (kind) {
    case TO_PEER.start: {
      if (started) {
        fail("link");
        return;
      }
      started = true;
      const options = parseStart(payload);
      if (options === undefined) {
        fail("link");
        return;
      }
      start(options).catch(() => {
        fail("offer");
      });
      return;
    }
    case TO_PEER.answer:
      if (peer === undefined) {
        fail("link");
        return;
      }
      peer.setRemoteDescription({ type: "answer", sdp: payload.toString("utf8") }).catch(() => {
        fail("answer");
      });
      return;
    case TO_PEER.audio:
      queueAudio(payload);
      return;
    case TO_PEER.send:
      sendText(payload);
      return;
    case TO_PEER.revoke:
      revokeMedia();
      return;
    case TO_PEER.close:
      shutdown(0);
      return;
    default:
      fail("link");
  }
});

function parseStart(payload: Buffer): PeerStart | undefined {
  try {
    const value: unknown = JSON.parse(payload.toString("utf8"));
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    const { maxMessageBytes: bytes, samplesPerFrame: samples } = value as Partial<Record<keyof PeerStart, unknown>>;
    return isBounded(bytes, 64 * 1024) && isBounded(samples, MAX_DECODED_SAMPLES) && OPUS_FRAME_SAMPLES.has(samples)
      ? { maxMessageBytes: bytes, samplesPerFrame: samples }
      : undefined;
  } catch {
    return undefined;
  }
}

function isBounded(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

// Every frame already read is handled before any timer can send audio: a revoke that arrives
// in the same read as earlier audio clears that audio first.
process.stdin.on("data", (chunk: Buffer) => {
  if (!reader.push(chunk)) {
    fail("link");
  }
});
// The parent closed the link or died: nothing may outlive it.
process.stdin.on("end", () => {
  shutdown(0);
});
process.stdout.on("error", () => {
  process.exit(1);
});
process.on("uncaughtException", () => {
  fail("internal");
});
process.on("unhandledRejection", () => {
  fail("internal");
});
