import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { calendarDay, isCalendarDay, resolveCalendarDay } from "@jarvis/configuration";
import { conversationDatabasePath } from "@jarvis/configuration/files";

import { expandTopicTerms, searchable, topicMatch, topicTerms } from "./search.js";

export interface ConversationRecord {
  readonly id: number;
  readonly thread: string;
  readonly title: string;
  readonly started: number;
  readonly day: string;
  readonly category: string;
  readonly request: string;
}

export interface ConversationTurn {
  readonly speaker: "user" | "assistant" | "local";
  readonly text: string;
  readonly at: number;
  readonly requestIndex?: number;
}

const categories = [
  ["Timer", /\b(?:timer|countdown)\b/u],
  ["Learning", /\b(?:coach|learning|grammar|lesson|pronunciation|english|practice)\b/u],
  ["Development", /\b(?:code|programming|developer|application|software|git|api|debug|deploy(?:ment)?)\b/u],
  ["Planning", /\b(?:plan|schedule|meeting|deadline|appointment|remind)\b/u],
] as const;

function categorize(text: string): string {
  const normalized = searchable(text);
  return categories.filter(([, word]) => word.test(normalized)).map(([name]) => name).join(", ") || "Conversation";
}

function dateRange(query: string, now: number): { start: string; end: string; topic: string } | undefined {
  const match = /\b(today|yesterday|last week|(?:one|a|1) week ago|\d{1,3} days? ago|\d{4}-\d{2}-\d{2})\b/u.exec(query);
  if (match === null) return undefined;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = new Date(calendarDay(now, zone) + "T12:00:00Z");
  const ago = (days: number): string => new Date(today.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const day = match[0];
  const topic = query.replace(day, "").trim();
  if (day === "last week") {
    const monday = (today.getUTCDay() + 6) % 7;
    return { start: ago(monday + 7), end: ago(monday + 1), topic };
  }
  const start = day === "today" || day === "yesterday" ? resolveCalendarDay(day, now, zone)
    : day.endsWith("week ago") ? ago(7) : day.endsWith(" ago") ? ago(Number.parseInt(day, 10)) : day;
  if (!isCalendarDay(start)) throw new Error("invalid_date");
  return { start, end: start, topic };
}

function record(row: Record<string, unknown>): ConversationRecord {
  const { id, day, category, thread, title, started, request } = row;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || !isCalendarDay(day) ||
      typeof category !== "string" || typeof thread !== "string" || typeof title !== "string" ||
      typeof started !== "number" || typeof request !== "string") {
    throw new Error("invalid_conversation");
  }
  return { id, day, category, thread, title, started, request };
}

export class ConversationArchive {
  readonly #db: DatabaseSync;

  static async open(profile: string): Promise<ConversationArchive> {
    const file = await conversationDatabasePath(profile);
    const sqlite = process.getBuiltinModule("node:sqlite");
    const db = new sqlite.DatabaseSync(file);
    try { return new ConversationArchive(db); }
    catch (error) { db.close(); throw error; }
  }

  private constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      PRAGMA trusted_schema = OFF;
      PRAGMA secure_delete = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL, route TEXT NOT NULL,
        day TEXT NOT NULL, started INTEGER NOT NULL, title TEXT NOT NULL,
        category TEXT NOT NULL, request TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY, session INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        at INTEGER NOT NULL, speaker TEXT NOT NULL CHECK(speaker IN ('user','assistant','local')), text TEXT NOT NULL,
        request_index INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS turns_by_session ON turns(session, id);
      CREATE INDEX IF NOT EXISTS conversations_by_thread ON conversations(thread, id);
      CREATE INDEX IF NOT EXISTS conversations_by_route ON conversations(route, id) WHERE request <> '';
      CREATE INDEX IF NOT EXISTS conversations_by_day ON conversations(day, id);
      CREATE VIRTUAL TABLE IF NOT EXISTS topics USING fts5(title, category, body);
    `);
  }

  save(session: { started: number; route: string; thread: string | undefined; turns: readonly ConversationTurn[]; request: string }): number {
    const { started, route, turns, request } = session;
    const day = calendarDay(started, Intl.DateTimeFormat().resolvedOptions().timeZone);
    const body = turns.map((turn) => turn.text).join("\n");
    const category = categorize(body);
    const subject = (request || (turns.find((turn) => turn.speaker === "user")?.text ?? category))
      .replace(/^(?:(?:hey[, ]+)?jarvis[, ]+|(?:could|can|would) you (?:please )?|please )+/iu, "").trim();
    const title = subject.replace(/\s+/gu, " ").split(/[.!?] /u, 1)[0]?.slice(0, 90) ?? category;
    return this.#transaction(() => {
      const row = this.#db.prepare("INSERT INTO conversations(thread,route,day,started,title,category,request) VALUES(?,?,?,?,?,?,?)")
        .run(session.thread ?? randomUUID(), route, day, started, title, category, request);
      const insert = this.#db.prepare("INSERT INTO turns(session,at,speaker,text,request_index) VALUES(?,?,?,?,?)");
      for (const turn of turns) insert.run(row.lastInsertRowid, turn.at, turn.speaker, turn.text, turn.requestIndex ?? null);
      this.#db.prepare("INSERT INTO topics(rowid,title,category,body) VALUES(?,?,?,?)")
        .run(row.lastInsertRowid, searchable(title), searchable(category), searchable(body));
      return Number(row.lastInsertRowid);
    });
  }

  search(query = "", options: { now?: number; offset?: number; route?: string; thread?: string } = {}): ConversationRecord[] {
    const text = searchable(query).trim();
    const range = dateRange(text, options.now ?? Date.now());
    const topic = range?.topic ?? text;
    const terms = topic === "" ? [] : topicTerms(topic);
    if (terms === null) return [];
    const filters: string[] = [];
    const parameters: string[] = [];
    if (options.route !== undefined) { filters.push("route = ?"); parameters.push(options.route); }
    if (options.thread !== undefined) { filters.push("thread = ?"); parameters.push(options.thread); }
    if (range !== undefined) {
      filters.push("day BETWEEN ? AND ?");
      parameters.push(range.start, range.end);
    }
    const groups = expandTopicTerms(terms);
    const match = groups.length > 0;
    const baseWhere = filters.length > 0 ? " WHERE " + filters.join(" AND ") : "";
    const join = match ? " JOIN topics ON topics.rowid = c.id" : "";
    const sort = match ? "bm25(topics, 6, 3, 1), c.id DESC" : "c.id DESC";
    if (!match) {
      return this.#db.prepare("SELECT c.* FROM conversations c" + baseWhere + " ORDER BY " + sort + " LIMIT 5 OFFSET ?")
        .all(...parameters, options.offset ?? 0).map(record);
    }
    // One query and one fixed semantics for every offset: a single term requires its alias
    // group; multiple terms rank any matching alias group by FTS relevance. Switching between
    // AND and OR based on an empty page would duplicate or change topics across pages.
    const joiner = groups.length > 1 ? "OR" : "AND";
    const where = (baseWhere === "" ? " WHERE " : baseWhere + " AND ") + "topics MATCH ?";
    return this.#db.prepare("SELECT c.* FROM conversations c" + join + where + " ORDER BY " + sort + " LIMIT 5 OFFSET ?")
      .all(...parameters, topicMatch(groups, joiner), options.offset ?? 0).map(record);
  }

  lastRequest(route: string): ConversationRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM conversations WHERE route = ? AND request <> '' ORDER BY id DESC LIMIT 1").get(route);
    return row === undefined ? undefined : record(row);
  }

  find(id: number, route: string): ConversationRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM conversations WHERE id=? AND route=?").get(id, route);
    return row === undefined ? undefined : record(row);
  }

  turns(id: number): ConversationTurn[] {
    return this.#db.prepare("SELECT at,speaker,text,request_index FROM turns WHERE session=? ORDER BY id").all(id).map(({ at, speaker, text, request_index }) => {
      if (typeof at !== "number" || typeof text !== "string" || (speaker !== "user" && speaker !== "assistant" && speaker !== "local")) {
        throw new Error("invalid_conversation_turn");
      }
      return { at, speaker, text, ...(typeof request_index === "number" ? { requestIndex: request_index } : {}) };
    });
  }

  /** Select one exchange around the topic or the last substantive user turn. */
  exchange(session: ConversationRecord, query: string): ConversationTurn[] {
    const turns = this.turns(session.id);
    const text = searchable(query);
    const terms = topicTerms(dateRange(text, Date.now())?.topic ?? text) ?? [];
    let anchor = turns.findLastIndex((turn) => turn.speaker === "user" && turn.text.trim() === session.request);
    let best = 0;
    if (terms.length > 0) {
      turns.forEach((turn, index) => {
        if (turn.speaker === "local") return;
        const words = searchable(turn.text).match(/[\p{L}\p{N}]+/gu) ?? [];
        const score = terms.filter((term) => words.some((word) => word.startsWith(term))).length;
        if (score > 0 && score >= best) { best = score; anchor = index; }
      });
    }
    if (anchor < 0) return turns.slice(-2);
    if (turns[anchor]?.speaker !== "user") {
      while (anchor > 0 && turns[anchor]?.speaker !== "user") anchor--;
    }
    const next = turns.findIndex((turn, index) => index > anchor && turn.speaker === "user");
    return turns.filter((turn, index) => turn.speaker === "local" ? turn.requestIndex === anchor :
      index >= anchor && (next < 0 || index < next));
  }

  appendOutcome(id: number, requestIndex: number, outcome: string): void {
    this.#transaction(() => {
      this.#db.prepare("INSERT INTO turns(session,at,speaker,text,request_index) VALUES(?,?,'local',?,?)").run(id, Date.now(), outcome, requestIndex);
      this.#db.prepare("UPDATE topics SET body=body || ' ' || ? WHERE rowid=?").run(searchable(outcome), id);
    });
  }

  forget(id: number): void {
    this.#transaction(() => {
      this.#db.prepare("DELETE FROM topics WHERE rowid=?").run(id);
      this.#db.prepare("DELETE FROM conversations WHERE id=?").run(id);
    });
  }

  #transaction<T>(change: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = change();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }

  close(): void { this.#db.close(); }
}
