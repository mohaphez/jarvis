import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import type { Releasable } from "@jarvis/core";

import { childEnvironment, type PwCatSpec, type SourceEnvironment } from "./pw-cat.js";

const DEFAULT_WP_CTL = "/usr/bin/wpctl";
const COMMAND_TIMEOUT_MS = 1_500;
const KILL_GRACE_MS = 200;
const MAX_OUTPUT_BYTES = 64 * 1024;
const VOLUME_TOLERANCE = 0.005;
const MAX_SOURCE_ID = 2_147_483_647;

export interface InputIdentity {
  /** Opaque SHA-256 of stable source metadata. Raw names remain in memory only. */
  readonly identity: string;
}

export interface InputVolumeProfile extends InputIdentity {
  readonly volume: number;
}

export interface InputVolumeOptions {
  /** Explicit PipeWire node name, or the selected default source when omitted. */
  readonly inputTarget?: string;
  readonly wpCtl?: string;
  readonly environment?: SourceEnvironment;
}

export interface InputVolumeSnapshot extends InputIdentity {
  /** Transient, revalidated before every write and never persisted. */
  readonly id: number;
  /** Raw names are used only to bind/revalidate capture, never displayed or persisted. */
  readonly nodeName: string;
  readonly deviceName: string;
  readonly volume: number;
}

export type InputVolumeErrorCode =
  | "cancelled"
  | "unavailable"
  | "timeout"
  | "malformed_output"
  | "ambiguous_input"
  | "not_microphone"
  | "unsafe_volume"
  | "device_changed"
  | "manual_change"
  | "write_failed"
  | "readback_mismatch";

export type InputVolumeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: InputVolumeErrorCode };

export type InputVolumeStatus =
  | { readonly kind: "applied" }
  | { readonly kind: "restored" }
  | { readonly kind: "skipped"; readonly reason: InputVolumeErrorCode }
  | { readonly kind: "restore_skipped"; readonly reason: "device_changed" | "manual_change" | "write_failed" | "readback_mismatch" };

export async function readInputVolume(options: InputVolumeOptions = {}, signal?: AbortSignal): Promise<InputVolumeResult<InputVolumeSnapshot>> {
  const source = await selectedSource(options, signal);
  if (!source.ok) {
    return source;
  }
  return snapshot(source.value, options, signal);
}

export async function setInputVolume(
  snapshot: InputVolumeSnapshot,
  volume: number,
  options: InputVolumeOptions = {},
  signal?: AbortSignal,
): Promise<InputVolumeResult<void>> {
  if (!safeVolume(volume)) {
    return failure("unsafe_volume");
  }
  return writeVerified(snapshot, volume, snapshot.volume, options, signal);
}

/** Restore only on the same source and only over Jarvis's own still-current level. */
export async function restoreInputVolume(
  snapshot: InputVolumeSnapshot,
  applied: number,
  options: InputVolumeOptions = {},
  signal?: AbortSignal,
): Promise<InputVolumeResult<void>> {
  const current = await snapshotAtId(snapshot.id, options, signal);
  if (!current.ok) {
    return current;
  }
  if (!sameCapture(current.value, snapshot)) {
    return failure("device_changed");
  }
  // An uncertain cancelled write may never have happened. Already-original is a safe no-op.
  if (nearlyEqual(current.value.volume, snapshot.volume)) {
    return { ok: true, value: undefined };
  }
  if (!nearlyEqual(current.value.volume, applied)) {
    return failure("manual_change");
  }
  return writeVerified(snapshot, snapshot.volume, applied, options, signal);
}

async function writeVerified(
  snapshot: InputVolumeSnapshot,
  volume: number,
  expectedCurrent: number,
  options: InputVolumeOptions,
  signal?: AbortSignal,
): Promise<InputVolumeResult<void>> {
  const current = await unchangedSnapshot(snapshot, expectedCurrent, options, signal);
  if (!current.ok) {
    return current;
  }
  if (nearlyEqual(current.value.volume, volume)) {
    return { ok: true, value: undefined };
  }
  const written = await wpctl(["set-volume", String(snapshot.id), volume.toFixed(3), "--limit", "1.0"], options, signal);
  if (!written.ok) {
    return written;
  }
  const verified = await unchangedSnapshot(snapshot, volume, options, signal);
  return verified.ok ? { ok: true, value: undefined } : failure("readback_mismatch");
}

export interface InputVolumeAutomationOptions extends InputVolumeOptions {
  readonly profiles: readonly InputVolumeProfile[];
  readonly onStatus: (status: InputVolumeStatus) => void;
}

export interface BoundInputVolume {
  /** The recorder waits for this exact validated target; failure falls back without adjustment. */
  readonly spec: Promise<PwCatSpec>;
  readonly release: () => void;
}

interface BoundSource {
  readonly spec: PwCatSpec;
  readonly snapshot?: InputVolumeSnapshot;
}

/** One serialized lifecycle owner shared by capture leases and their actual bound recorder. */
export class InputVolumeAutomation {
  readonly #options: InputVolumeAutomationOptions;
  readonly #closed = new AbortController();
  #leases = 0;
  #generation = 0;
  #snapshot: InputVolumeSnapshot | undefined;
  #cycle: AbortController | undefined;
  #bound: Promise<BoundSource> | undefined;
  #applied = 0;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: InputVolumeAutomationOptions) {
    this.#options = options;
  }

  acquire(): Releasable {
    return { release: this.#lease(undefined).release };
  }

  bind(spec: PwCatSpec): BoundInputVolume {
    const lease = this.#lease(spec);
    return { spec: lease.spec, release: lease.release };
  }

  #lease(spec: PwCatSpec | undefined): BoundInputVolume {
    if (this.#closed.signal.aborted) {
      return { spec: Promise.resolve(spec ?? { executable: "", target: undefined, environment: {} }), release: () => undefined };
    }
    if (this.#leases++ === 0) {
      const generation = ++this.#generation;
      const cycle = new AbortController();
      this.#cycle = cycle;
      this.#bound = this.#resolve(spec, generation, cycle.signal);
      const bound = this.#bound;
      this.#enqueue(() => this.#apply(bound, generation, cycle.signal));
    }
    const bound = this.#bound;
    if (bound === undefined) {
      throw new Error("input-volume lease was not initialized");
    }
    let released = false;
    return {
      spec: bound.then((source) => source.spec),
      release: () => {
        if (released) {
          return;
        }
        released = true;
        if (--this.#leases === 0) {
          this.#generation++;
          this.#cycle?.abort();
          this.#enqueue(() => this.#restore());
        }
      },
    };
  }

  async close(): Promise<void> {
    if (!this.#closed.signal.aborted) {
      this.#generation++;
      this.#leases = 0;
      this.#cycle?.abort();
      this.#closed.abort();
      this.#enqueue(() => this.#restore());
    }
    await this.#queue;
  }

  #enqueue(operation: () => Promise<void>): void {
    this.#queue = this.#queue.then(operation, operation);
  }

  async #resolve(spec: PwCatSpec | undefined, generation: number, cycle: AbortSignal): Promise<BoundSource> {
    const signal = AbortSignal.any([this.#closed.signal, cycle]);
    const read = await readInputVolume(this.#options, signal);
    if (!read.ok) {
      if (read.error !== "cancelled") {
        this.#status({ kind: "skipped", reason: read.error });
      }
      return { spec: spec ?? { executable: "", target: undefined, environment: {} } };
    }
    if (!this.#current(generation) || spec === undefined) {
      return { spec: spec ?? { executable: "", target: undefined, environment: {} }, snapshot: read.value };
    }
    return { spec: { ...spec, target: read.value.nodeName }, snapshot: read.value };
  }

  async #apply(bound: Promise<BoundSource>, generation: number, cycle: AbortSignal): Promise<void> {
    const source = await bound;
    const snapshot = source.snapshot;
    if (snapshot === undefined || !this.#current(generation)) {
      return;
    }
    const profile = this.#options.profiles.find((entry) => entry.identity === snapshot.identity);
    if (profile === undefined) {
      return;
    }
    this.#snapshot = snapshot;
    this.#applied = profile.volume;
    const signal = AbortSignal.any([this.#closed.signal, cycle]);
    const applied = await setInputVolume(snapshot, profile.volume, this.#options, signal);
    if (!applied.ok) {
      if (applied.error !== "cancelled") {
        this.#status({ kind: "skipped", reason: applied.error });
      }
      return;
    }
    if (this.#current(generation)) {
      this.#status({ kind: "applied" });
    }
  }

  async #restore(): Promise<void> {
    const snapshot = this.#snapshot;
    if (snapshot === undefined) {
      return;
    }
    this.#snapshot = undefined;
    const restored = await restoreInputVolume(snapshot, this.#applied, this.#options);
    if (!restored.ok) {
      const reason = restored.error;
      this.#status({
        kind: "restore_skipped",
        reason:
          reason === "device_changed" || reason === "manual_change" || reason === "readback_mismatch"
            ? reason
            : "write_failed",
      });
      return;
    }
    this.#status({ kind: "restored" });
  }

  #current(generation: number): boolean {
    return !this.#closed.signal.aborted && this.#generation === generation && this.#leases > 0;
  }

  #status(status: InputVolumeStatus): void {
    try {
      this.#options.onStatus(status);
    } catch {
      // Reporting cannot break capture or restoration.
    }
  }
}

interface Source {
  readonly id: number;
}

async function selectedSource(options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<Source>> {
  const listed = await wpctl(["status", "--name"], options, signal);
  if (!listed.ok) {
    return listed;
  }
  const sources = parseSources(listed.value);
  if (sources === null) {
    return failure("malformed_output");
  }
  const target = options.inputTarget;
  let candidates: Source[];
  if (target === undefined) {
    candidates = sources.filter((source) => source.default).map(({ id }) => ({ id }));
  } else {
    // pw-cat's numeric target is a PipeWire serial, not a wpctl object ID. Never coerce between
    // those namespaces; only an exact node name is safe for volume discovery here.
    candidates = sources.filter((source) => source.name === target).map(({ id }) => ({ id }));
  }
  if (candidates.length !== 1) {
    return failure("ambiguous_input");
  }
  const source = candidates[0];
  return source === undefined ? failure("ambiguous_input") : { ok: true, value: source };
}

async function snapshot(source: Source, options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<InputVolumeSnapshot>> {
  const inspected = await inspectSource(source.id, options, signal);
  if (!inspected.ok) {
    return inspected;
  }
  const volume = await currentVolume(source.id, options, signal);
  if (!volume.ok) {
    return volume;
  }
  return { ok: true, value: { id: source.id, ...inspected.value, volume: volume.value } };
}

async function snapshotAtId(id: number, options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<InputVolumeSnapshot>> {
  return snapshot({ id }, options, signal);
}

async function unchangedSnapshot(
  expected: InputVolumeSnapshot,
  volume: number,
  options: InputVolumeOptions,
  signal?: AbortSignal,
): Promise<InputVolumeResult<InputVolumeSnapshot>> {
  const current = await snapshotAtId(expected.id, options, signal);
  if (!current.ok) {
    return current;
  }
  if (!sameCapture(current.value, expected)) {
    return failure("device_changed");
  }
  if (!nearlyEqual(current.value.volume, volume)) {
    return failure("manual_change");
  }
  return current;
}

interface CaptureIdentity extends InputIdentity {
  readonly nodeName: string;
  readonly deviceName: string;
}

async function inspectSource(id: number, options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<CaptureIdentity>> {
  const properties = await inspect(id, options, signal);
  if (!properties.ok) {
    return properties;
  }
  const mediaClass = properties.value.get("media.class");
  const nodeName = properties.value.get("node.name");
  if (mediaClass !== "Audio/Source" || nodeName === undefined) {
    return failure("not_microphone");
  }
  if (properties.value.get("stream.capture.sink") === "true" || nodeName.endsWith(".monitor")) {
    return failure("not_microphone");
  }
  const parentId = parseObjectId(properties.value.get("device.id"));
  if (parentId === -1) {
    return failure("malformed_output");
  }
  let deviceName = properties.value.get("device.name");
  if (parentId !== null) {
    const parent = await inspect(parentId, options, signal);
    if (!parent.ok) {
      return parent;
    }
    if (parent.value.get("media.class") !== "Audio/Device") {
      return failure("not_microphone");
    }
    deviceName = parent.value.get("device.name");
  }
  if (deviceName === undefined) {
    return failure("not_microphone");
  }
  const identity = createHash("sha256").update(nodeName, "utf8").update("\0").update(deviceName, "utf8").digest("hex");
  return { ok: true, value: { identity, nodeName, deviceName } };
}

async function inspect(id: number, options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<Map<string, string>>> {
  const inspected = await wpctl(["inspect", String(id)], options, signal);
  if (!inspected.ok) {
    return inspected;
  }
  const properties = parseProperties(inspected.value, id);
  return properties === null ? failure("malformed_output") : { ok: true, value: properties };
}

async function currentVolume(id: number, options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<number>> {
  const read = await wpctl(["get-volume", String(id)], options, signal);
  if (!read.ok) {
    return read;
  }
  const matched = /^Volume: (\d+(?:\.\d+)?)(?: \[MUTED\])?\s*$/.exec(read.value.trim());
  const volume = matched?.[1] === undefined ? Number.NaN : Number(matched[1]);
  return safeVolume(volume) ? { ok: true, value: volume } : failure("unsafe_volume");
}

interface ListedSource extends Source {
  readonly name: string;
  readonly default: boolean;
}

function parseSources(output: string): ListedSource[] | null {
  const sources: ListedSource[] = [];
  let inAudio = false;
  let inSources = false;
  let foundSources = false;
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "Audio") {
      inAudio = true;
      continue;
    }
    if (trimmed === "Video") {
      break;
    }
    if (inAudio && /[├└]─ Sources:/.test(line)) {
      inSources = true;
      foundSources = true;
      continue;
    }
    if (inSources && /[├└]─\s*[^:]+:/.test(line)) {
      break;
    }
    if (!inSources || !trimmed || /^[│\s]+$/.test(line)) {
      continue;
    }
    const matched = /^\s*[│ ]*\s*(\*)?\s*(\d+)\.\s+(.+?)\s*$/.exec(line);
    const name = matched?.[3]?.replace(/\s+\[vol:[^\]]*\]\s*$/, "").trim();
    const id = Number(matched?.[2]);
    if (name === undefined || !Number.isSafeInteger(id) || id < 0 || id > MAX_SOURCE_ID) {
      return null;
    }
    sources.push({ id, name, default: matched?.[1] === "*" });
  }
  return foundSources ? sources : null;
}

function parseProperties(output: string, id: number): Map<string, string> | null {
  const lines = output.split("\n");
  if (!new RegExp(`^id ${String(id)},`).test(lines[0] ?? "")) {
    return null;
  }
  const properties = new Map<string, string>();
  for (const line of lines.slice(1)) {
    if (!line.trim()) {
      continue;
    }
    const matched = /^\s*(?:\*\s+)?([a-z][a-z0-9._-]+) = ("(?:[^"\\]|\\.)*")\s*$/.exec(line);
    if (matched?.[1] === undefined || matched[2] === undefined || properties.has(matched[1])) {
      return null;
    }
    try {
      const value: unknown = JSON.parse(matched[2]);
      if (typeof value !== "string") {
        return null;
      }
      properties.set(matched[1], value);
    } catch {
      return null;
    }
  }
  return properties;
}

function parseObjectId(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  if (!/^\d+$/.test(value)) {
    return -1;
  }
  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 0 && id <= MAX_SOURCE_ID ? id : -1;
}

/** Settles only after process exit/close, with SIGTERM then SIGKILL on every failure path. */
async function wpctl(args: readonly string[], options: InputVolumeOptions, signal?: AbortSignal): Promise<InputVolumeResult<string>> {
  if (signal?.aborted === true) {
    return failure("cancelled");
  }
  const executable = options.wpCtl ?? DEFAULT_WP_CTL;
  return new Promise<InputVolumeResult<string>>((resolve) => {
    let output = Buffer.alloc(0);
    let outcome: InputVolumeResult<string> | undefined;
    let terminated = false;
    let kill: NodeJS.Timeout | undefined;
    const child = spawn(executable, [...args], {
      env: childEnvironment(options.environment ?? process.env),
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
    const finish = (result: InputVolumeResult<string>): void => {
      clearTimeout(timeout);
      if (kill !== undefined) {
        clearTimeout(kill);
      }
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    const terminate = (result: InputVolumeResult<string>): void => {
      outcome ??= result;
      if (terminated) {
        return;
      }
      terminated = true;
      child.kill("SIGTERM");
      kill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, KILL_GRACE_MS);
    };
    const cancel = (): void => {
      terminate(failure("cancelled"));
    };
    const timeout = setTimeout(() => {
      terminate(failure("timeout"));
    }, COMMAND_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (output.length + chunk.length <= MAX_OUTPUT_BYTES) {
        output = Buffer.concat([output, chunk]);
      } else {
        terminate(failure("malformed_output"));
      }
    });
    child.stdout.on("error", () => {
      terminate(failure("unavailable"));
    });
    child.once("error", () => {
      outcome ??= failure("unavailable");
      if (child.pid === undefined) {
        finish(outcome);
      } else {
        terminate(outcome);
      }
    });
    child.once("close", (code) => {
      if (outcome !== undefined) {
        finish(outcome);
      } else if (code === 0) {
        finish({ ok: true, value: output.toString("utf8") });
      } else {
        finish(failure("write_failed"));
      }
    });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted === true) {
      cancel();
    }
  });
}

function sameCapture(left: InputVolumeSnapshot, right: InputVolumeSnapshot): boolean {
  return left.identity === right.identity && left.nodeName === right.nodeName && left.deviceName === right.deviceName;
}

function safeVolume(volume: number): boolean {
  return Number.isFinite(volume) && volume > 0 && volume <= 1;
}

function nearlyEqual(left: number, right: number): boolean {
  return Math.abs(left - right) <= VOLUME_TOLERANCE;
}

function failure<T>(error: InputVolumeErrorCode): InputVolumeResult<T> {
  return { ok: false, error };
}
