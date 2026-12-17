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
  return settledVoid(await writeVerified(snapshot, volume, snapshot.volume, options, signal));
}

/** Restore only on the same source and only over Jarvis's own still-current level. */
export async function restoreInputVolume(
  snapshot: InputVolumeSnapshot,
  applied: number,
  options: InputVolumeOptions = {},
  signal?: AbortSignal,
): Promise<InputVolumeResult<void>> {
  return settledVoid(await restoreLevel(snapshot, applied, options, signal));
}

/** `written` when a verified write happened; `unchanged` when the level was already the target. */
type WriteOutcome = "written" | "unchanged";

/**
 * Internal write result. When `set-volume` succeeded but verification did not, `observed` keeps
 * what the readback saw; the public functions still report only `readback_mismatch`.
 */
type WriteResult =
  | InputVolumeResult<WriteOutcome>
  | { readonly ok: false; readonly error: "readback_mismatch"; readonly observed: InputVolumeErrorCode };

function settledVoid(result: WriteResult): InputVolumeResult<void> {
  return result.ok ? { ok: true, value: undefined } : failure(result.error);
}

/**
 * The one ownership rule for applying and restoring. The same source at another level, whether
 * seen before the write or by its readback, is the user's change. A different device at that id
 * ends the claim without a hold. A failed write or a cancelled, timed-out or unavailable read
 * proves neither, so the claim stays for a rechecked retry.
 */
function observedChange(result: WriteResult): "manual_change" | "device_changed" | undefined {
  if (result.ok) {
    return undefined;
  }
  const error = "observed" in result ? result.observed : result.error;
  return error === "manual_change" || error === "device_changed" ? error : undefined;
}

/** `issued` runs just before the actual `set-volume` child starts, so callers know a write may have landed. */
async function restoreLevel(
  snapshot: InputVolumeSnapshot,
  applied: number,
  options: InputVolumeOptions,
  signal?: AbortSignal,
  issued?: () => void,
): Promise<WriteResult> {
  const current = await snapshotAtId(snapshot.id, options, signal);
  if (!current.ok) {
    return current;
  }
  if (!sameCapture(current.value, snapshot)) {
    return failure("device_changed");
  }
  // An uncertain cancelled write may never have happened. Already-original is a safe no-op.
  if (nearlyEqual(current.value.volume, snapshot.volume)) {
    return { ok: true, value: "unchanged" };
  }
  if (!nearlyEqual(current.value.volume, applied)) {
    return failure("manual_change");
  }
  return writeVerified(snapshot, snapshot.volume, applied, options, signal, issued);
}

async function writeVerified(
  snapshot: InputVolumeSnapshot,
  volume: number,
  expectedCurrent: number,
  options: InputVolumeOptions,
  signal?: AbortSignal,
  issued?: () => void,
): Promise<WriteResult> {
  const current = await unchangedSnapshot(snapshot, expectedCurrent, options, signal);
  if (!current.ok) {
    return current;
  }
  if (nearlyEqual(current.value.volume, volume)) {
    return { ok: true, value: "unchanged" };
  }
  if (signal?.aborted === true) {
    return failure("cancelled");
  }
  issued?.();
  const written = await wpctl(["set-volume", String(snapshot.id), volume.toFixed(3), "--limit", "1.0"], options, signal);
  if (!written.ok) {
    return written;
  }
  const verified = await unchangedSnapshot(snapshot, volume, options, signal);
  return verified.ok ? { ok: true, value: "written" } : { ok: false, error: "readback_mismatch", observed: verified.error };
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

/**
 * The original level Jarvis must give back on one input, and the level it wrote over it. Created
 * only once Jarvis issued a write, so equality alone never stands in for what Jarvis wrote.
 */
interface OwedVolume {
  readonly snapshot: InputVolumeSnapshot;
  readonly applied: number;
  /** The applied level was read back after Jarvis wrote it. */
  confirmed: boolean;
  /** A restore started writing the original; observing it may be Jarvis's own write. */
  restoreIssued: boolean;
}

const UNBOUND: PwCatSpec = { executable: "", target: undefined, environment: {} };

/**
 * One serialized lifecycle owner shared by capture leases and their actual bound recorder.
 * Source resolution, application and restoration run on one queue, so a new capture never
 * samples the level while an earlier release is still restoring it.
 */
export class InputVolumeAutomation {
  readonly #options: InputVolumeAutomationOptions;
  readonly #closed = new AbortController();
  #leases = 0;
  #generation = 0;
  /**
   * Unsettled restores by input identity: at most one per configured profile. A record survives an
   * interrupted or uncertain restore and an input switch, until a check settles it or close ends.
   */
  readonly #owed = new Map<string, OwedVolume>();
  /** Inputs whose level the user changed over Jarvis's; their choice holds for this run. */
  readonly #manual = new Set<string>();
  #cycle: AbortController | undefined;
  #restoring: AbortController | undefined;
  #bound: Promise<BoundSource> | undefined;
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
      return { spec: Promise.resolve(spec ?? UNBOUND), release: () => undefined };
    }
    if (this.#leases++ === 0) {
      const generation = ++this.#generation;
      const cycle = new AbortController();
      this.#cycle = cycle;
      // This capture supersedes a pending restore. It then adopts or settles that level in order.
      this.#restoring?.abort();
      this.#restoring = undefined;
      let deliver: (source: BoundSource) => void = () => undefined;
      this.#bound = new Promise((resolve) => {
        deliver = resolve;
      });
      this.#enqueue(() => this.#begin(spec, generation, cycle.signal, deliver));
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
          const restoring = new AbortController();
          this.#restoring = restoring;
          this.#enqueue(() => this.#restoreOwed(restoring.signal));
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
      this.#enqueue(() => this.#restoreOwed());
    }
    await this.#queue;
  }

  #enqueue(operation: () => Promise<void>): void {
    this.#queue = this.#queue.then(operation, operation);
  }

  /** Deliver the bound source to the waiting recorder first, then adjust gain in queue order. */
  async #begin(
    spec: PwCatSpec | undefined,
    generation: number,
    cycle: AbortSignal,
    deliver: (source: BoundSource) => void,
  ): Promise<void> {
    let source: BoundSource = { spec: spec ?? UNBOUND };
    try {
      source = await this.#resolve(spec, generation, cycle);
    } finally {
      deliver(source);
    }
    await this.#apply(source, generation, cycle);
  }

  async #resolve(spec: PwCatSpec | undefined, generation: number, cycle: AbortSignal): Promise<BoundSource> {
    const signal = AbortSignal.any([this.#closed.signal, cycle]);
    const read = await readInputVolume(this.#options, signal);
    if (!read.ok) {
      if (this.#current(generation)) {
        this.#status({ kind: "skipped", reason: read.error });
      }
      return { spec: spec ?? UNBOUND };
    }
    if (!this.#current(generation) || spec === undefined) {
      return { spec: spec ?? UNBOUND, snapshot: read.value };
    }
    return { spec: { ...spec, target: read.value.nodeName }, snapshot: read.value };
  }

  async #apply(source: BoundSource, generation: number, cycle: AbortSignal): Promise<void> {
    const snapshot = source.snapshot;
    if (snapshot === undefined || !this.#current(generation)) {
      return;
    }
    // Inputs this capture replaced may still carry Jarvis's level. Try each once now; an unsettled
    // one stays owed for the next release or close.
    for (const [identity, owed] of [...this.#owed]) {
      if (identity !== snapshot.identity) {
        await this.#restore(identity, owed);
        if (!this.#current(generation)) {
          return;
        }
      }
    }
    const owed = this.#owed.get(snapshot.identity);
    if (owed !== undefined) {
      if (nearlyEqual(snapshot.volume, owed.applied)) {
        // A handoff on the same input: Jarvis's level still holds, so any interrupted restore did not
        // land. The original stays owed against the input's current identity.
        this.#owed.set(snapshot.identity, {
          snapshot: { ...snapshot, volume: owed.snapshot.volume },
          applied: owed.applied,
          confirmed: true,
          restoreIssued: false,
        });
        return;
      }
      this.#owed.delete(snapshot.identity);
      // The original counts as Jarvis's own restore only if Jarvis wrote it, or never confirmed its change.
      const restoredByJarvis = owed.restoreIssued || !owed.confirmed;
      if (!restoredByJarvis || !nearlyEqual(snapshot.volume, owed.snapshot.volume)) {
        this.#manual.add(snapshot.identity);
        this.#status({ kind: "skipped", reason: "manual_change" });
        return;
      }
    }
    const profile = this.#options.profiles.find((entry) => entry.identity === snapshot.identity);
    if (profile === undefined || this.#manual.has(snapshot.identity)) {
      return;
    }
    if (!safeVolume(profile.volume)) {
      this.#status({ kind: "skipped", reason: "unsafe_volume" });
      return;
    }
    const record: OwedVolume = { snapshot, applied: profile.volume, confirmed: false, restoreIssued: false };
    const signal = AbortSignal.any([this.#closed.signal, cycle]);
    const applied = await writeVerified(snapshot, profile.volume, snapshot.volume, this.#options, signal, () => {
      this.#owed.set(snapshot.identity, record);
    });
    if (applied.ok && applied.value === "written") {
      record.confirmed = true;
    }
    const change = observedChange(applied);
    if (change !== undefined) {
      // Settled even when superseded, so no later capture or restore writes over this answer.
      this.#retire(snapshot.identity, change, record);
    }
    if (!this.#current(generation)) {
      return; // Superseded: the queued restore settles whatever this write did.
    }
    if (applied.ok) {
      this.#status({ kind: "applied" });
      return;
    }
    this.#status({ kind: "skipped", reason: change ?? applied.error });
  }

  /** One bounded pass over every owed input, in insertion order. A newer capture may abort it. */
  async #restoreOwed(signal?: AbortSignal): Promise<void> {
    for (const [identity, owed] of [...this.#owed]) {
      if (signal?.aborted === true) {
        return;
      }
      await this.#restore(identity, owed, signal);
    }
  }

  /**
   * Restore only an unchanged level Jarvis wrote, rechecking identity and level first. An aborted
   * restore leaves the level owed so the capture that interrupted it can observe the outcome;
   * an inconclusive failure keeps it for a retry, while a confirmed safe skip settles it.
   */
  async #restore(identity: string, owed: OwedVolume, signal?: AbortSignal): Promise<void> {
    const attempt = { issued: false };
    const restored = await restoreLevel(owed.snapshot, owed.applied, this.#options, signal, () => {
      attempt.issued = true;
    });
    if (attempt.issued) {
      owed.restoreIssued = restored.ok || restored.error === "cancelled" || restored.error === "readback_mismatch";
    }
    if (signal?.aborted === true || this.#owed.get(identity) !== owed) {
      return;
    }
    const change = observedChange(restored);
    if (change !== undefined) {
      this.#retire(identity, change, owed);
      this.#status({ kind: "restore_skipped", reason: change });
      return;
    }
    if (restored.ok) {
      this.#owed.delete(identity);
      if (restored.value === "written" || owed.restoreIssued) {
        this.#status({ kind: "restored" });
      } else if (owed.confirmed) {
        // Jarvis's confirmed level was replaced by the original without a Jarvis write: the user's choice.
        this.#manual.add(identity);
        this.#status({ kind: "restore_skipped", reason: "manual_change" });
      }
      return;
    }
    // Inconclusive: the claim stays owed and every retry rechecks identity and level first.
    this.#status({ kind: "restore_skipped", reason: restored.error === "readback_mismatch" ? "readback_mismatch" : "write_failed" });
  }

  /** Retire only this input's claim. A user's change also holds the input for the rest of the run. */
  #retire(identity: string, change: "manual_change" | "device_changed", owed: OwedVolume): void {
    if (this.#owed.get(identity) === owed) {
      this.#owed.delete(identity);
    }
    if (change === "manual_change") {
      this.#manual.add(identity);
    }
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
    const matched = /^\s*(?:\*\s+)?([^\s=*"]+) = ("(?:[^"\\]|\\.)*")\s*$/.exec(line);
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
