import { INDEPENDENT_CHECKPOINT_MAX_BYTES, readIndependentCheckpoint, writeIndependentCheckpoint } from "@jarvis/configuration/files";

import {
  CODE, DIGEST, fields, INDEPENDENT_JOB_LIMITS, integer, textWithin, UUID,
  type IndependentRecord,
} from "./independent-job.js";

export class IndependentJobError extends Error {
  constructor(readonly code: "storage" | "corrupt" | "ownership" | "busy" | "closed" | "invalid") {
    super(code);
    this.name = "IndependentJobError";
  }
}

export interface Checkpoint {
  readonly schemaVersion: 2;
  readonly profile: string;
  /** Highest observed wall time; recovery never renews retention after a clock rollback. */
  readonly highWaterMs: number;
  /** Expired unresolved identity seals the whole store without retaining private metadata. */
  readonly sealed: boolean;
  readonly records: readonly IndependentRecord[];
}

const RECORD_KEYS = [
  "job", "requestId", "operationId", "fingerprint", "adapter", "adapterVersion", "label", "version", "state", "unresolved",
  "createdAt", "deadlineAt", "contentUntil", "metadataUntil", "resultBytes", "pendingResult", "text", "failure",
] as const;

/**
 * Schema 2 stores `version` implicitly and writes null optional fields by omission. Each record
 * therefore stays at least 5 bytes below its schema-1 form whenever it carries a notice, so any
 * valid legacy checkpoint can recover and record every notice transition within the same cap.
 */
const STORED_KEYS = [...RECORD_KEYS.filter((key) => key !== "version"), "notice"] as const;
const OPTIONAL_KEYS: ReadonlySet<string> = new Set(["pendingResult", "text", "failure", "notice"]);

function recordVersion(state: unknown): 1 | 2 { return state === "claimed" ? 1 : 2; }

/** Expand one schema-2 record into the schema-1 field set plus notice; explicit null is not canonical. */
function expandStored(value: unknown): Record<string, unknown> | null {
  const stored = fields(value);
  if (stored === null || Object.keys(stored).some((key) => !(STORED_KEYS as readonly string[]).includes(key))) return null;
  const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of STORED_KEYS) {
    if (!(key in stored)) {
      if (!OPTIONAL_KEYS.has(key)) return null;
      record[key] = null;
    } else if (stored[key] === null) return null;
    else record[key] = stored[key];
  }
  record["version"] = recordVersion(record["state"]);
  return record;
}

function storedRecord(record: IndependentRecord): Record<string, unknown> {
  if (record.version !== recordVersion(record.state)) throw new IndependentJobError("corrupt");
  const values: Record<string, unknown> = { ...record, notice: record.notice ?? null };
  return Object.fromEntries(STORED_KEYS.flatMap((key) => values[key] === null ? [] : [[key, values[key]]]));
}

function parseRecord(value: unknown, schema: 1 | 2): IndependentRecord | null {
  const record = schema === 1 ? fields(value, RECORD_KEYS) : expandStored(value);
  if (record === null) return null;
  for (const key of ["job", "requestId", "operationId"] as const) {
    if (typeof record[key] !== "string" || !UUID.test(record[key])) return null;
  }
  if (typeof record["fingerprint"] !== "string" || !DIGEST.test(record["fingerprint"])) return null;
  for (const key of ["adapter", "adapterVersion", "label"] as const) {
    if (typeof record[key] !== "string" || !CODE.test(record[key])) return null;
  }
  const created = record["createdAt"];
  const deadline = record["deadlineAt"];
  const content = record["contentUntil"];
  const metadata = record["metadataUntil"];
  if (!integer(created, 0, Number.MAX_SAFE_INTEGER - INDEPENDENT_JOB_LIMITS.maxMetadataMs) ||
    !integer(deadline, created + 1, created + INDEPENDENT_JOB_LIMITS.maxTimeoutMs) ||
    !integer(content, created + 1, created + INDEPENDENT_JOB_LIMITS.maxContentMs) ||
    !integer(metadata, content, created + INDEPENDENT_JOB_LIMITS.maxMetadataMs) ||
    !integer(record["resultBytes"], 1, INDEPENDENT_JOB_LIMITS.maxResultBytes) ||
    typeof record["unresolved"] !== "boolean") return null;
  const state = record["state"];
  if (typeof state !== "string" || !["claimed", "succeeded", "failed", "unknown", "cancelled", "expired"].includes(state)) return null;
  if (record["version"] !== (state === "claimed" ? 1 : 2)) return null;
  if ((state === "claimed" || state === "unknown") && !record["unresolved"]) return null;
  if ((state === "succeeded" || state === "failed") && record["unresolved"]) return null;
  if (state === "succeeded") {
    if ((record["pendingResult"] === null) !== (record["text"] === null)) return null;
    if (record["pendingResult"] !== null && (typeof record["pendingResult"] !== "string" || !UUID.test(record["pendingResult"]))) return null;
    if (record["text"] !== null && (!textWithin(record["text"], record["resultBytes"]) || record["pendingResult"] === null)) return null;
  } else if (record["pendingResult"] !== null || record["text"] !== null) return null;
  if (state === "failed") {
    if (typeof record["failure"] !== "string" || !CODE.test(record["failure"])) return null;
  } else if (record["failure"] !== null) return null;
  const notice = schema === 1 ? (record["pendingResult"] === null ? null : "pending") : record["notice"];
  if (record["pendingResult"] === null ? notice !== null :
    typeof notice !== "string" || !["pending", "claimed", "delivered", "uncertain", "suppressed"].includes(notice)) return null;
  // Every field has been checked; build a fresh immutable data-only value.
  return Object.freeze({ ...Object.fromEntries(RECORD_KEYS.map((key) => [key, record[key]])), notice }) as unknown as IndependentRecord;
}

export function decodeCheckpoint(text: string, profile: string): Checkpoint {
  try {
    if (Buffer.byteLength(text) > INDEPENDENT_CHECKPOINT_MAX_BYTES) throw new Error();
    const root = fields(JSON.parse(text) as unknown, ["schemaVersion", "profile", "highWaterMs", "sealed", "records"]);
    if ((root?.["schemaVersion"] !== 1 && root?.["schemaVersion"] !== 2) || root["profile"] !== profile ||
      !integer(root["highWaterMs"], 0, Number.MAX_SAFE_INTEGER - INDEPENDENT_JOB_LIMITS.maxMetadataMs) ||
      typeof root["sealed"] !== "boolean" || !Array.isArray(root["records"]) || root["records"].length > INDEPENDENT_JOB_LIMITS.maxRecords) throw new Error();
    const records: IndependentRecord[] = [];
    const jobs = new Set<string>();
    const requests = new Set<string>();
    const operations = new Set<string>();
    const results = new Set<string>();
    for (const value of root["records"]) {
      const record = parseRecord(value, root["schemaVersion"]);
      if (record === null || jobs.has(record.job) || requests.has(record.requestId) || operations.has(record.operationId) ||
        (record.pendingResult !== null && results.has(record.pendingResult)) || record.createdAt > root["highWaterMs"]) throw new Error();
      records.push(record);
      jobs.add(record.job);
      requests.add(record.requestId);
      operations.add(record.operationId);
      if (record.pendingResult !== null) results.add(record.pendingResult);
    }
    return Object.freeze({ schemaVersion: 2, profile, highWaterMs: root["highWaterMs"], sealed: root["sealed"], records: Object.freeze(records) });
  } catch {
    throw new IndependentJobError("corrupt");
  }
}

export async function loadCheckpoint(path: string, profile: string, now: number): Promise<Checkpoint> {
  const read = await readIndependentCheckpoint(path);
  if (!read.ok) throw new IndependentJobError("storage");
  return read.text === null
    ? Object.freeze({ schemaVersion: 2, profile, highWaterMs: now, sealed: false, records: Object.freeze([]) })
    : decodeCheckpoint(read.text, profile);
}

/** Serialize only normalized compact state, then apply the same decoder before any replacement. */
export async function saveCheckpoint(path: string, checkpoint: Checkpoint): Promise<void> {
  const { profile, highWaterMs, sealed } = checkpoint;
  const text = `${JSON.stringify({ schemaVersion: 2, profile, highWaterMs, sealed, records: checkpoint.records.map(storedRecord) })}\n`;
  decodeCheckpoint(text, checkpoint.profile);
  const saved = await writeIndependentCheckpoint(path, text);
  if (!saved.ok) throw new IndependentJobError("storage");
}
