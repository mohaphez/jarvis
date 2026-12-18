import { MEMORY_LIMITS, type MemoryRecord } from "./summary.js";

/**
 * Derived topic search. Each lookup builds a private in-memory SQLite FTS5 index from the records
 * just read, queries it once and closes it. No index outlives the lookup, so a deleted, edited or
 * unreadable file can never answer from an old copy, and there is nothing to rebuild or protect.
 */

const MAX_TERM_CHARS = 64;

/**
 * One spelling for indexing and querying: compatibility forms, lower case, Arabic yeh and kaf as
 * their Persian forms, no Arabic diacritics or tatweel, Persian and Arabic digits as ASCII, and a
 * zero-width joiner or non-joiner as a word break, so mixed Persian and English match either way.
 */
export function searchable(text: string): string {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[يى]/g, "ی").replace(/ك/g, "ک")
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06F0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[‌‍]/g, " ");
}

/** Letter and number runs of a topic, or `null` when it has none or too many. Never FTS syntax. */
export function topicTerms(topic: unknown): readonly string[] | null {
  if (typeof topic !== "string" || topic.length > MEMORY_LIMITS.maxQueryChars) return null;
  const terms = [...new Set(searchable(topic).match(/[\p{L}\p{N}]+/gu) ?? [])];
  return terms.length === 0 || terms.length > MEMORY_LIMITS.maxQueryTerms || terms.some((term) => term.length > MAX_TERM_CHARS)
    ? null : Object.freeze(terms);
}

/**
 * Records matching every term as a word prefix, best first, at most `limit + 1` so the caller can
 * tell whether more matched. Throws when the runtime has no FTS5.
 */
export function rankByTopic(records: readonly MemoryRecord[], terms: readonly string[], limit: number): MemoryRecord[] {
  if (records.length === 0) return [];
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE VIRTUAL TABLE notes USING fts5(body, tokenize = 'unicode61 remove_diacritics 2')");
    const insert = database.prepare("INSERT INTO notes(rowid, body) VALUES (?, ?)");
    records.forEach((record, index) => insert.run(index + 1, searchable(record.text)));
    // Terms hold only letters and digits, so quoting each one cannot change the query's shape.
    const match = terms.map((term) => `"${term}"*`).join(" ");
    const rows = database.prepare("SELECT rowid FROM notes WHERE notes MATCH ? ORDER BY rank LIMIT ?").all(match, limit + 1);
    return rows.flatMap((row) => {
      const record = typeof row["rowid"] === "number" ? records[row["rowid"] - 1] : undefined;
      return record === undefined ? [] : [record];
    });
  } finally {
    database.close();
  }
}
