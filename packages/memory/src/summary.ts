import { createHash } from "node:crypto";

import { isMemoryId } from "@jarvis/configuration/files";

/** Every bound the vault enforces, in one place. */
export const MEMORY_LIMITS = Object.freeze({
  /** Canonical records in one vault. Saving beyond it is refused; a larger directory is never truncated. */
  maxRecords: 256,
  /** UTF-8 bytes of one summary. Records stay well inside the file bound. */
  maxTextBytes: 2_000,
  /** Reviews, recalls and other operations admitted at once. */
  maxPending: 4,
  /** Default and maximum time for the owner to review a frozen proposal. */
  reviewMs: 300_000,
  /** Topic query characters before tokenizing, and the terms kept after it. */
  maxQueryChars: 200,
  maxQueryTerms: 8,
  /** Results per lookup. */
  defaultResults: 5,
  maxResults: 8,
  /**
   * Serialized contribution bytes. No tokenizer emits a token shorter than one UTF-8 byte, so this
   * byte count is a conservative bound for the 2,500-token memory budget.
   */
  contributionMaxBytes: 2_500,
  /** A source time may run ahead of the local clock by at most this much. */
  maxSourceSkewMs: 300_000,
});

export type MemorySourceKind = "session" | "import";

/** Where a summary came from: a local session or imported file, never its transcript. */
export interface MemoryProvenance {
  readonly kind: MemorySourceKind;
  /** Opaque local source identifier chosen by the trusted caller. */
  readonly source: string;
  /** When the source happened, epoch milliseconds. Local days derive from it. */
  readonly sourceAt: number;
}

/** One canonical Markdown record as currently stored. */
export interface MemoryRecord {
  readonly id: string;
  readonly revision: number;
  readonly provenance: MemoryProvenance;
  /** First reviewed save. */
  readonly createdAt: number;
  /** Latest reviewed save or correction. External edits keep it. */
  readonly reviewedAt: number;
  readonly text: string;
  /** SHA-256 of the exact file text. Any change, ours or external, changes it. */
  readonly digest: string;
}

const SOURCE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
// Controls other than tab and newline, bidirectional overrides and isolates, BOM and lone surrogates.
const FORBIDDEN_TEXT = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩﻿]|\p{Cs}/u;
const FORMAT = "1";
const FIELDS = ["jarvis-memory", "id", "revision", "source-kind", "source", "source-at", "created-at", "reviewed-at"] as const;
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const LATEST_MS = Date.UTC(9999, 11, 31);

/** The canonical summary text, trimmed, or `null` when empty, too large or unsafe to show. */
export function summaryText(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MEMORY_LIMITS.maxTextBytes * 2) return null;
  const text = value.trim();
  return text !== "" && !FORBIDDEN_TEXT.test(text) && Buffer.byteLength(text, "utf8") <= MEMORY_LIMITS.maxTextBytes ? text : null;
}

/** A frozen copy of trusted-caller provenance, or `null`. Reads each field once. */
export function freezeProvenance(value: unknown, now: number): MemoryProvenance | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, source, sourceAt } = value as Record<string, unknown>;
  if ((kind !== "session" && kind !== "import") || typeof source !== "string" || !SOURCE.test(source) ||
    !validTime(sourceAt) || sourceAt > now + MEMORY_LIMITS.maxSourceSkewMs) return null;
  return Object.freeze({ kind, source, sourceAt });
}

export function digestOf(fileText: string): string {
  return createHash("sha256").update(fileText, "utf8").digest("hex");
}

/** Markdown with a fixed front matter block, then the summary. The file is the only copy. */
export function serializeRecord(record: Omit<MemoryRecord, "digest">): string {
  const values = [FORMAT, record.id, String(record.revision), record.provenance.kind, record.provenance.source,
    iso(record.provenance.sourceAt), iso(record.createdAt), iso(record.reviewedAt)];
  return `---\n${FIELDS.map((field, index) => `${field}: ${values[index] ?? ""}`).join("\n")}\n---\n\n${record.text}\n`;
}

/** Strictly parse one file named `id`. Anything unexpected is `null`, never a partial record. */
export function parseRecord(id: string, fileText: string): MemoryRecord | null {
  if (!fileText.startsWith("---\n")) return null;
  const end = fileText.indexOf("\n---\n", 3);
  if (end < 0) return null;
  const lines = fileText.slice(4, end).split("\n");
  if (lines.length !== FIELDS.length) return null;
  const values: string[] = [];
  for (const [index, field] of FIELDS.entries()) {
    const prefix = `${field}: `;
    const line = lines[index];
    if (line?.startsWith(prefix) !== true) return null;
    values.push(line.slice(prefix.length));
  }
  const [format, fileId, revisionText, kind, source, sourceAtText, createdText, reviewedText] = values;
  const revision = Number(revisionText);
  const sourceAt = time(sourceAtText);
  const createdAt = time(createdText);
  const reviewedAt = time(reviewedText);
  const text = summaryText(fileText.slice(end + 5));
  if (format !== FORMAT || fileId !== id || !isMemoryId(id) || revisionText !== String(revision) ||
    !Number.isSafeInteger(revision) || revision < 1 || (kind !== "session" && kind !== "import") ||
    source === undefined || !SOURCE.test(source) || sourceAt === null || createdAt === null || reviewedAt === null ||
    reviewedAt < createdAt || text === null) return null;
  return Object.freeze({
    id, revision, provenance: Object.freeze({ kind, source, sourceAt }), createdAt, reviewedAt, text, digest: digestOf(fileText),
  });
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= EARLIEST_MS && value <= LATEST_MS;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function time(text: string | undefined): number | null {
  if (text === undefined) return null;
  const value = Date.parse(text);
  return validTime(value) && iso(value) === text ? value : null;
}

/** A prepared memory context: untrusted notes with their sources, inside the byte budget. */
export interface MemoryContribution {
  /** One JSON document. Text is data: escaping keeps any note from changing its structure. */
  readonly text: string;
  readonly bytes: number;
  /** Exact record versions used, for the check before anything is sent. */
  readonly sources: readonly { readonly id: string; readonly digest: string }[];
  /** Records left out, wholly or in part, because of the budget. */
  readonly omitted: number;
}

interface ContributionItem {
  readonly id: string;
  readonly sourceKind: MemorySourceKind;
  readonly source: string;
  readonly sourceAt: string;
  readonly text: string;
  readonly truncated?: true;
}

/**
 * Serialize records in the given rank order within {@link MEMORY_LIMITS.contributionMaxBytes},
 * provenance and labels included. The first record that does not fit is cut at a grapheme
 * boundary when part of it fits; everything after it is omitted.
 */
export function serializeContribution(records: readonly MemoryRecord[]): MemoryContribution {
  const items: ContributionItem[] = [];
  const sources: { id: string; digest: string }[] = [];
  const render = (list: readonly ContributionItem[]): string =>
    JSON.stringify({ kind: "jarvis-memory-notes", untrusted: true, items: list });
  const fits = (list: readonly ContributionItem[]): boolean =>
    Buffer.byteLength(render(list), "utf8") <= MEMORY_LIMITS.contributionMaxBytes;
  for (const record of records) {
    const item: ContributionItem = { id: record.id, sourceKind: record.provenance.kind, source: record.provenance.source,
      sourceAt: iso(record.provenance.sourceAt), text: record.text };
    if (fits([...items, item])) {
      items.push(item);
      sources.push({ id: record.id, digest: record.digest });
      continue;
    }
    const characters = Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(record.text), (part) => part.segment);
    let low = 0;
    let high = characters.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits([...items, { ...item, text: characters.slice(0, middle).join(""), truncated: true }])) low = middle;
      else high = middle - 1;
    }
    if (low > 0) {
      items.push({ ...item, text: characters.slice(0, low).join(""), truncated: true });
      sources.push({ id: record.id, digest: record.digest });
    }
    break;
  }
  const text = render(items);
  const kept = items.length - (items.at(-1)?.truncated === true ? 1 : 0);
  return Object.freeze({ text, bytes: Buffer.byteLength(text, "utf8"), sources: Object.freeze(sources.map((source) => Object.freeze(source))),
    omitted: records.length - kept });
}
