import { isAbsolute, normalize } from "node:path";

import { readPreferenceFile, writePreferenceFile } from "@jarvis/configuration/files";
import { hasControlCharacters } from "@jarvis/sdk";
import { z } from "zod";

export function isLoopbackBase(value: string): boolean {
  if (value.length === 0 || value.length > 512 || hasControlCharacters(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== "" &&
      Number.isInteger(Number(url.port)) && Number(url.port) >= 1 && Number(url.port) <= 65_535 &&
      url.username === "" && url.password === "" && url.search === "" && url.hash === "" && !url.pathname.includes("..");
  } catch { return false; }
}

function rootPath(value: string): boolean {
  return value.length > 0 && value.length <= 512 && !hasControlCharacters(value) &&
    isAbsolute(value) && normalize(value) === value && !(value.length > 1 && value.endsWith("/"));
}

const httpConnector = z.strictObject({ enabled: z.boolean(), endpoint: z.string().refine(isLoopbackBase, { error: "invalid_endpoint" }) });
const configSchema = z.strictObject({
  version: z.literal(1),
  mail: httpConnector.nullable(),
  calendar: httpConnector.nullable(),
  browser: httpConnector.nullable(),
  files: z.strictObject({ enabled: z.boolean(), root: z.string().refine(rootPath, { error: "invalid_root" }) }).nullable(),
});

export type ConnectorConfig = z.output<typeof configSchema>;
export type ConnectorName = "mail" | "calendar" | "browser" | "files";

export function emptyConnectorConfig(): ConnectorConfig {
  return { version: 1, mail: null, calendar: null, browser: null, files: null };
}

export function parseConnectorConfig(value: unknown): ConnectorConfig | null {
  const parsed = configSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type ConnectorConfigResult =
  | { readonly ok: true; readonly config: ConnectorConfig }
  | { readonly ok: false; readonly reason: "unreadable" | "invalid" };

export async function readConnectorConfig(profile: string): Promise<ConnectorConfigResult> {
  const file = await readPreferenceFile(profile, "connectors");
  if (!file.ok) return { ok: false, reason: "unreadable" };
  if (file.text === null) return { ok: true, config: emptyConnectorConfig() };
  try {
    const parsed = parseConnectorConfig(JSON.parse(file.text));
    return parsed === null ? { ok: false, reason: "invalid" } : { ok: true, config: parsed };
  } catch { return { ok: false, reason: "invalid" }; }
}

export async function writeConnectorConfig(profile: string, config: ConnectorConfig): Promise<boolean> {
  const parsed = parseConnectorConfig(config);
  if (parsed === null) return false;
  return (await writePreferenceFile(profile, "connectors", JSON.stringify(parsed))).ok;
}

const journalEntry = z.strictObject({
  id: z.string().regex(/^[0-9a-f-]{36}$/u),
  connector: z.enum(["mail", "calendar"]),
  kind: z.enum(["draft", "send", "event"]),
  idempotencyKey: z.string().regex(/^[0-9a-f-]{36}$/u),
  // The exact originally approved loopback destination; reconciliation never substitutes another.
  endpoint: z.string().refine(isLoopbackBase, { error: "invalid_endpoint" }),
  targetId: z.string().max(128).nullable(),
  state: z.enum(["unknown", "succeeded", "failed"]),
  createdAt: z.int().min(0),
});

const journalSchema = z.strictObject({
  version: z.literal(1),
  operations: z.array(journalEntry).max(32),
});

export type ConnectorJournal = z.output<typeof journalSchema>;
export type ConnectorJournalEntry = z.output<typeof journalEntry>;

export type ConnectorJournalLoad =
  | { readonly ok: true; readonly journal: ConnectorJournal }
  | { readonly ok: false; readonly reason: "unreadable" | "invalid" };

/** Strict journal load: unreadable/corrupt content is never mistaken for an empty journal. */
export async function loadConnectorJournal(profile: string): Promise<ConnectorJournalLoad> {
  const file = await readPreferenceFile(profile, "connectors-journal");
  if (!file.ok) return { ok: false, reason: "unreadable" };
  if (file.text === null) return { ok: true, journal: { version: 1, operations: [] } };
  try {
    const parsed = journalSchema.safeParse(JSON.parse(file.text));
    return parsed.success ? { ok: true, journal: parsed.data } : { ok: false, reason: "invalid" };
  } catch { return { ok: false, reason: "invalid" }; }
}

/** Compatibility read for callers that only inspect records; command code uses loadConnectorJournal. */
export async function readConnectorJournal(profile: string): Promise<ConnectorJournal> {
  const loaded = await loadConnectorJournal(profile);
  return loaded.ok ? loaded.journal : { version: 1, operations: [] };
}

export async function writeConnectorJournal(profile: string, journal: ConnectorJournal): Promise<boolean> {
  const parsed = journalSchema.safeParse(journal);
  if (!parsed.success) return false;
  return (await writePreferenceFile(profile, "connectors-journal", JSON.stringify(parsed.data))).ok;
}
