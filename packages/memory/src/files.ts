import {
  listMemoryRecords,
  type PrivateFileError,
  readMemoryRecord,
  removeMemoryRecord,
  scanMemoryRecords,
  writeMemoryRecord,
} from "@jarvis/configuration/files";

import { digestOf, MEMORY_LIMITS, type MemoryRecord, parseRecord, serializeRecord } from "./summary.js";

/** Why stored memory could not be used. Codes only, never file text. */
export type VaultFileError = PrivateFileError | { readonly code: "invalid_record" };

/** One stored file: absent, a valid record, or readable text that is not a valid record. */
export type StoredRecord =
  | { readonly ok: true; readonly state: "absent" }
  | { readonly ok: true; readonly state: "valid"; readonly record: MemoryRecord }
  | { readonly ok: true; readonly state: "invalid"; readonly digest: string }
  | { readonly ok: false; readonly error: PrivateFileError };

export interface VaultSnapshot {
  readonly records: readonly MemoryRecord[];
  /** Files that exist but could not be read or are not valid records. They supply no text. */
  readonly unreadable: number;
}

export type LoadVaultResult = { readonly ok: true; readonly vault: VaultSnapshot } | { readonly ok: false; readonly error: VaultFileError };

export async function loadStored(profile: string, id: string): Promise<StoredRecord> {
  const read = await readMemoryRecord(profile, id);
  if (!read.ok) return read;
  if (read.text === null) return { ok: true, state: "absent" };
  const record = parseRecord(id, read.text);
  return record === null ? { ok: true, state: "invalid", digest: digestOf(read.text) } : { ok: true, state: "valid", record };
}

/** Current digest of a stored file, `null` when absent. The compare-and-set key for every change. */
export function storedDigest(stored: Exclude<StoredRecord, { ok: false }>): string | null {
  return stored.state === "absent" ? null : stored.state === "valid" ? stored.record.digest : stored.digest;
}

/**
 * Read every current record once, in ID order. One bounded scan: more records than the vault bound
 * is `too_large`, never a truncated answer. No index or cache survives it.
 */
export async function loadVault(profile: string): Promise<LoadVaultResult> {
  const scanned = await scanMemoryRecords(profile, MEMORY_LIMITS.maxRecords);
  if (!scanned.ok) return scanned;
  const records: MemoryRecord[] = [];
  let unreadable = 0;
  for (const { id, read } of scanned.records) {
    // Absent means removed during the scan: nothing to report.
    if (read.ok && read.text === null) continue;
    const record = read.ok && read.text !== null ? parseRecord(id, read.text) : null;
    if (record === null) unreadable++;
    else records.push(record);
  }
  return { ok: true, vault: Object.freeze({ records: Object.freeze(records), unreadable }) };
}

export async function countRecords(profile: string): Promise<{ readonly ok: true; readonly count: number } | { readonly ok: false; readonly error: PrivateFileError }> {
  const listed = await listMemoryRecords(profile);
  return listed.ok ? { ok: true, count: listed.ids.length } : listed;
}

export async function storeRecord(profile: string, record: Omit<MemoryRecord, "digest">): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: PrivateFileError }> {
  return writeMemoryRecord(profile, record.id, serializeRecord(record));
}

export async function dropRecord(profile: string, id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: PrivateFileError }> {
  return removeMemoryRecord(profile, id);
}
