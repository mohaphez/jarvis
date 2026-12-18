import { z } from "zod";

const property = z.object({ signature: z.string().max(16), value: z.unknown() }).strict();
const propertyMap = z.record(z.string().max(64), property);
const path = z.string().regex(/^\/org\/freedesktop\/login1(?:\/[A-Za-z0-9_]+)*$/).max(256);
const generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const observedAt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const baseEvent = z.object({
  kind: z.literal("event"), generation, path, observedAt,
  interface: z.string().max(128), member: z.string().max(64), signature: z.string().max(64),
});

const frame = z.union([
  z.object({ kind: z.literal("ready"), observedAt }).strict(),
  z.object({ kind: z.literal("failed"), reason: z.literal("session_unavailable").optional(), observedAt }).strict(),
  z.object({
    kind: z.literal("snapshot"), generation, observedAt,
    path: path.regex(/^\/org\/freedesktop\/login1\/session\/(?!self$|auto$)[A-Za-z0-9_]+$/),
    session: propertyMap, system: propertyMap, activeSession: property,
  }).strict(),
  baseEvent.extend({ target: z.string().max(128), changed: propertyMap, invalidated: z.array(z.string().max(64)).max(32) }).strict(),
  baseEvent.extend({ value: z.unknown() }).strict(),
]);

export type Frame = z.infer<typeof frame>;
export type Snapshot = Extract<Frame, { kind: "snapshot" }>;
export type Event = Extract<Frame, { kind: "event" }>;

export function parseFrame(line: string): Frame | null {
  try {
    const result = frame.safeParse(JSON.parse(line));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

const session = z.object({
  Id: z.object({ signature: z.literal("s"), value: z.string().regex(/^[A-Za-z0-9]+$/).max(128) }).strict(),
  User: z.object({ signature: z.literal("(uo)"), value: z.tuple([z.number().int().nonnegative().max(4294967295), z.string().regex(/^\/org\/freedesktop\/login1\/user\/[A-Za-z0-9_]+$/)]) }).strict(),
  Seat: z.object({ signature: z.literal("(so)"), value: z.tuple([z.string().regex(/^[A-Za-z0-9_]+$/).max(128), z.string().regex(/^\/org\/freedesktop\/login1\/seat\/[A-Za-z0-9_]+$/)]) }).strict(),
  Type: z.object({ signature: z.literal("s"), value: z.enum(["x11", "wayland"]) }).strict(),
  Class: z.object({ signature: z.literal("s"), value: z.literal("user") }).strict(),
  Active: z.object({ signature: z.literal("b"), value: z.boolean() }).strict(),
  State: z.object({ signature: z.literal("s"), value: z.enum(["active", "online", "closing"]) }).strict(),
  Remote: z.object({ signature: z.literal("b"), value: z.boolean() }).strict(),
  LockedHint: z.object({ signature: z.literal("b"), value: z.boolean() }).strict(),
}).strict();
const system = z.object({
  PreparingForSleep: z.object({ signature: z.literal("b"), value: z.boolean() }).strict(),
  PreparingForShutdown: z.object({ signature: z.literal("b"), value: z.boolean() }).strict(),
}).strict();
const activeSession = z.object({
  signature: z.literal("(so)"), value: z.tuple([z.string().max(128), z.string().max(256)]),
}).strict();

export function readSnapshot(input: Snapshot, uid: number) {
  const facts = session.safeParse(input.session);
  const preparation = system.safeParse(input.system);
  const seat = activeSession.safeParse(input.activeSession);
  if (!facts.success || !preparation.success || !seat.success) {
    return null;
  }
  const value = facts.data;
  if (value.User.value[0] !== uid || value.Remote.value ||
    value.Seat.value[0] === "" || !value.Active.value || value.State.value !== "active" ||
    seat.data.value[0] !== value.Id.value || seat.data.value[1] !== input.path ||
    preparation.data.PreparingForSleep.value || preparation.data.PreparingForShutdown.value) {
    return null;
  }
  return {
    locked: value.LockedHint.value,
    identity: JSON.stringify([input.path, value.Id.value, value.User.value, value.Seat.value, value.Type.value, value.Class.value]),
    seatPath: value.Seat.value[1],
  };
}

export function lockChange(event: Event): boolean | null {
  if (!("changed" in event) || event.signature !== "(sa{sv}as)" || event.invalidated.length > 0) {
    return null;
  }
  const names = Object.keys(event.changed);
  const hint = event.changed["LockedHint"];
  return names.length === 1 && names[0] === "LockedHint" && hint?.signature === "b" && typeof hint.value === "boolean"
    ? hint.value : null;
}
