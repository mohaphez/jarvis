import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { readPreferenceFile, reminderDatabasePath, writePreferenceFile } from "@jarvis/configuration/files";
import { z } from "zod";

import { localMinutes, parseClock, validZone } from "../time.js";

const clock = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u);
const configSchema = z.strictObject({ version: z.literal(1), enabled: z.boolean(), quietStart: clock, quietEnd: clock });
export type ReminderConfig = z.output<typeof configSchema>;

export const DEFAULT_REMINDER_CONFIG: ReminderConfig = Object.freeze({
  version: 1, enabled: false, quietStart: "22:00", quietEnd: "07:00",
});

export async function readReminderConfig(profile: string): Promise<ReminderConfig | null> {
  const file = await readPreferenceFile(profile, "reminders");
  if (!file.ok) return null;
  if (file.text === null) return DEFAULT_REMINDER_CONFIG;
  try {
    const parsed = configSchema.safeParse(JSON.parse(file.text));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function writeReminderConfig(profile: string, config: ReminderConfig): Promise<boolean> {
  const parsed = configSchema.safeParse(config);
  return parsed.success && (await writePreferenceFile(profile, "reminders", JSON.stringify(parsed.data))).ok;
}

export interface ReminderRecord {
  readonly id: string;
  readonly label: string;
  readonly dueAt: number;
  readonly timeZone: string;
  readonly status: "pending" | "claimed" | "delivered" | "cancelled";
  readonly claimedAt: number | null;
  readonly deliveredAt: number | null;
  readonly createdAt: number;
}

export type ReminderDeliveryReason = "delivered" | "quiet" | "not_due" | "claimed" | "display_failed" | "deferred" | "disabled";

export interface ReminderDelivery {
  readonly id: string;
  readonly delivered: boolean;
  readonly reason: ReminderDeliveryReason;
}

export type ReminderClaim =
  | { readonly kind: "none" }
  | { readonly kind: "disabled" }
  | { readonly kind: "quiet"; readonly id: string }
  | { readonly kind: "claimed"; readonly id: string; readonly record: ReminderRecord; readonly claimedAt: number };

const DEFAULT_LIST_LIMIT = 64;
const MAX_LIST_LIMIT = 128;
const CLAIM_BATCH = 32;
const CLAIM_MAX_SCAN = 128;

function toRecord(row: Record<string, unknown>): ReminderRecord {
  return {
    id: String(row["id"]), label: String(row["label"]), dueAt: Number(row["due_at"]),
    timeZone: String(row["time_zone"]), status: String(row["status"]) as ReminderRecord["status"],
    claimedAt: row["claimed_at"] === null ? null : Number(row["claimed_at"]),
    deliveredAt: row["delivered_at"] === null ? null : Number(row["delivered_at"]),
    createdAt: Number(row["created_at"]),
  };
}

/** SQLite reminder store with indexed bounded work and current-row compare-and-set claims. */
export class ReminderStore {
  readonly #db: DatabaseSync;

  static async open(profile: string): Promise<ReminderStore> {
    const file = await reminderDatabasePath(profile);
    const sqlite = process.getBuiltinModule("node:sqlite");
    const db = new sqlite.DatabaseSync(file);
    try { return new ReminderStore(db); }
    catch (error) { db.close(); throw error; }
  }

  private constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      PRAGMA trusted_schema = OFF;
      PRAGMA secure_delete = ON;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        time_zone TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','claimed','delivered','cancelled')),
        claimed_at INTEGER,
        delivered_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_at, id);
    `);
  }

  add(label: string, dueAt: number, timeZone: string, now = Date.now()): ReminderRecord {
    const valid = validZone(timeZone);
    if (label.trim().length === 0 || label.length > 200 || /[\p{Cc}\p{Cf}]/u.test(label) ||
        !Number.isSafeInteger(dueAt) || dueAt < 0 || valid === null) throw new Error("invalid_reminder");
    const id = randomUUID();
    this.#db.prepare("INSERT INTO reminders(id,label,due_at,time_zone,status,claimed_at,delivered_at,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(id, label.trim(), dueAt, valid, "pending", null, null, now);
    return { id, label: label.trim(), dueAt, timeZone: valid, status: "pending", claimedAt: null, deliveredAt: null, createdAt: now };
  }

  /** Bounded listing, ordered by due time; callers that need an exact count use count(). */
  list(limit = DEFAULT_LIST_LIMIT): readonly ReminderRecord[] {
    const bound = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(Number.isFinite(limit) ? limit : DEFAULT_LIST_LIMIT)));
    return this.#db.prepare("SELECT * FROM reminders ORDER BY due_at, id LIMIT ?").all(bound)
      .map((row) => toRecord(row as Record<string, unknown>));
  }

  count(): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS total FROM reminders").get() as Record<string, unknown> | undefined;
    return row === undefined ? 0 : Number(row["total"]);
  }

  get(id: string): ReminderRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM reminders WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  cancel(id: string, now = Date.now()): boolean {
    const result = this.#db.prepare("UPDATE reminders SET status = 'cancelled', claimed_at = NULL, delivered_at = ? WHERE id = ? AND status IN ('pending','claimed')")
      .run(now, id);
    return Number(result.changes) === 1;
  }

  reschedule(id: string, dueAt: number, timeZone: string): boolean {
    const valid = validZone(timeZone);
    if (valid === null || !Number.isSafeInteger(dueAt) || dueAt < 0) return false;
    const result = this.#db.prepare("UPDATE reminders SET due_at = ?, time_zone = ?, status = 'pending', claimed_at = NULL WHERE id = ? AND status = 'pending'")
      .run(dueAt, valid, id);
    return Number(result.changes) === 1;
  }

  /**
   * Indexed, bounded scan of due pending rows. Quiet zones are skipped rather than ending the
   * scan. The claim compare-and-set includes the exact row facts read, so a concurrent
   * reschedule or cancel cannot make an old due row claimable under new facts.
   */
  claimDue(now: number, config: ReminderConfig): ReminderClaim {
    if (!remindersEnabled(config)) return { kind: "disabled" };
    let cursorDue = -1;
    let cursorId = "";
    let scanned = 0;
    let quietId: string | undefined;
    while (scanned < CLAIM_MAX_SCAN) {
      const rows = this.#db.prepare(
        "SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ? AND (due_at > ? OR (due_at = ? AND id > ?)) ORDER BY due_at, id LIMIT ?",
      ).all(now, cursorDue, cursorDue, cursorId, CLAIM_BATCH) as Record<string, unknown>[];
      if (rows.length === 0) break;
      for (const row of rows) {
        scanned++;
        const reminder = toRecord(row);
        cursorDue = reminder.dueAt;
        cursorId = reminder.id;
        if (quietAt(now, reminder.timeZone, config)) {
          quietId ??= reminder.id;
          continue;
        }
        const result = this.#db.prepare(
          "UPDATE reminders SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'pending' AND label = ? AND due_at = ? AND time_zone = ? AND created_at = ?",
        ).run(now, reminder.id, reminder.label, reminder.dueAt, reminder.timeZone, reminder.createdAt);
        if (Number(result.changes) === 1) {
          return {
            kind: "claimed", id: reminder.id, claimedAt: now,
            record: { ...reminder, status: "claimed", claimedAt: now },
          };
        }
      }
      if (rows.length < CLAIM_BATCH) break;
    }
    return quietId === undefined ? { kind: "none" } : { kind: "quiet", id: quietId };
  }

  /** True only when the exact claimed row is still current under this claim token. */
  currentClaim(id: string, claimedAt: number): ReminderRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM reminders WHERE id = ? AND status = 'claimed' AND claimed_at = ?").get(id, claimedAt) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  /** Return an unshown claim to pending after a deferred precondition (lock or withdrawal). */
  releaseClaim(id: string, claimedAt: number): boolean {
    const result = this.#db.prepare("UPDATE reminders SET status = 'pending', claimed_at = NULL WHERE id = ? AND status = 'claimed' AND claimed_at = ?")
      .run(id, claimedAt);
    return Number(result.changes) === 1;
  }

  markDelivered(id: string, claimedAt: number, now = Date.now()): boolean {
    const result = this.#db.prepare("UPDATE reminders SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'claimed' AND claimed_at = ?")
      .run(now, id, claimedAt);
    return Number(result.changes) === 1;
  }

  close(): void { this.#db.close(); }
}

function remindersEnabled(config: ReminderConfig): boolean {
  return config.enabled;
}

export function quietAt(now: number, timeZone: string, config: ReminderConfig): boolean {
  const current = localMinutes(now, timeZone);
  const start = parseClock(config.quietStart);
  const end = parseClock(config.quietEnd);
  if (current === null || start === null || end === null || start === end) return false;
  return start < end ? current >= start && current < end : current >= start || current < end;
}

export interface DeliveryOptions {
  /** Checked after the claim and immediately before display; false releases the claim back to pending. */
  readonly beforeDisplay?: (record: ReminderRecord) => boolean;
}

/**
 * Claim at most one due reminder and attempt its private display once. Disabled consent does
 * nothing. Quiet time defers without claiming. A precondition failure before display (lock,
 * withdrawal) releases the claim to pending; an attempted display that fails leaves the row
 * claimed and never replayed, reported honestly as display_failed.
 */
export function deliverOneDue(
  store: ReminderStore,
  now: number,
  config: ReminderConfig,
  display: (record: ReminderRecord) => boolean,
  options: DeliveryOptions = {},
): ReminderDelivery {
  if (!remindersEnabled(config)) return { id: "", delivered: false, reason: "disabled" };
  const claim = store.claimDue(now, config);
  if (claim.kind === "disabled") return { id: "", delivered: false, reason: "disabled" };
  if (claim.kind === "none") return { id: "", delivered: false, reason: "not_due" };
  if (claim.kind === "quiet") return { id: claim.id, delivered: false, reason: "quiet" };
  const current = store.currentClaim(claim.id, claim.claimedAt);
  if (current === undefined) return { id: claim.id, delivered: false, reason: "claimed" };
  if (!remindersEnabled(config) || (options.beforeDisplay !== undefined && !options.beforeDisplay(current))) {
    store.releaseClaim(claim.id, claim.claimedAt);
    return { id: claim.id, delivered: false, reason: !remindersEnabled(config) ? "disabled" : "deferred" };
  }
  // Recheck the exact current row immediately before showing anything: a cancel between
  // selection and display must not show the reminder.
  if (store.currentClaim(claim.id, claim.claimedAt) === undefined) return { id: claim.id, delivered: false, reason: "claimed" };
  const shown = display(current);
  if (!shown) return { id: claim.id, delivered: false, reason: "display_failed" };
  if (!store.markDelivered(claim.id, claim.claimedAt, now)) return { id: claim.id, delivered: false, reason: "claimed" };
  return { id: claim.id, delivered: true, reason: "delivered" };
}
