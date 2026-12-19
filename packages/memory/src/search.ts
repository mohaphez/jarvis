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
 * Bounded local synonym expansion for topic search. These are fixed English/domain aliases,
 * never a remote embedding or model call; unknown words keep their own prefix group.
 */
const TOPIC_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  timer: ["countdown", "alarm"],
  countdown: ["timer"],
  alarm: ["timer"],
  reminder: ["remind", "schedule", "planning"],
  remind: ["reminder", "schedule"],
  project: ["development", "software", "app", "code"],
  code: ["development", "software", "programming"],
  development: ["project", "software", "programming"],
  software: ["development", "programming", "app"],
  learning: ["lesson", "coach", "grammar", "practice", "study"],
  lesson: ["learning", "coach", "practice"],
  coach: ["learning", "lesson", "english"],
  grammar: ["learning", "english"],
  preference: ["prefer", "setting", "like"],
  prefer: ["preference", "like"],
  setting: ["preference", "config", "option"],
  schedule: ["reminder", "planning", "meeting"],
  meeting: ["schedule", "planning"],
  planning: ["schedule", "plan", "meeting"],
});

export interface TopicGroup {
  readonly term: string;
  readonly alternatives: readonly string[];
}

/** Group each normalized term with at most two fixed local aliases, preserving order and limits. */
export function expandTopicTerms(terms: readonly string[]): readonly TopicGroup[] {
  const seen = new Set<string>();
  const groups: TopicGroup[] = [];
  for (const term of terms.slice(0, MEMORY_LIMITS.maxQueryTerms)) {
    if (seen.has(term)) continue;
    seen.add(term);
    const aliases = (TOPIC_ALIASES[term] ?? []).filter((alias) => alias !== term && !seen.has(alias)).slice(0, 2);
    groups.push(Object.freeze({ term, alternatives: Object.freeze(aliases) }));
  }
  return Object.freeze(groups);
}

/** Build one FTS5 query; each group matches a term or its bounded aliases, groups joined by `join`. */
export function topicMatch(groups: readonly TopicGroup[], join: "AND" | "OR"): string {
  return groups
    .map((group) => {
      const parts = [group.term, ...group.alternatives].map((term) => `"${term}"*`);
      return parts.length === 1 ? (parts[0] ?? "") : `(${parts.join(" OR ")})`;
    })
    .join(` ${join} `);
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
