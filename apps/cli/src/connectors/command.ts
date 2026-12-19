import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";

import { hasControlCharacters, utf8ByteLength } from "@jarvis/sdk";
import type { DesktopLockObserver } from "@jarvis/security";
import { z } from "zod";

import { menuLine, pickMenu } from "../menu-view.js";
import { trustedTerminal } from "../modules/actions.js";
import { terminalSafe } from "../output.js";
import type { CliPorts } from "../ports.js";
import { locateProfile, whileOwned, type ProfileLocation } from "../profile-access.js";
import { waitForDesktopUnlock } from "../desktop/lock-wait.js";
import { systemZone, validZone, zonedDateTimeToEpoch } from "../time.js";
import {
  emptyConnectorConfig,
  isLoopbackBase,
  loadConnectorJournal,
  readConnectorConfig,
  writeConnectorConfig,
  writeConnectorJournal,
  type ConnectorConfig,
  type ConnectorJournalEntry,
} from "./config.js";

const TIMEOUT = () => AbortSignal.timeout(120_000);
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 16 * 1024;
const MAX_JOURNAL_OPERATIONS = 32;

const HELP = [
  "Local connector routes (disabled by default; loopback synthetic peers and scoped files only)",
  "jarvis connectors opens a verified-private terminal for mail, calendar, browser and scoped files.",
  "All HTTP connectors require an explicit http://127.0.0.1:<port>/... endpoint and enable choice. No real service is used or bundled.",
  "Mail separates draft creation from explicit send. Calendar checks one exact non-empty reply before create. Browser reads the configured peer only. Files stay confined inside the configured root through every parent component.",
  "Sensitive actions show the exact target and payload, require fresh confirmation, revalidate desktop lock and consent at use, and save idempotency identity before any effect. A lost or uncertain result is journaled without content and reconciled only at its original destination; it is never blindly retried.",
].join("\n");

interface LocalDraft {
  readonly draftId: string;
  readonly endpoint: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly version: string;
}

type PeerResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "refused" | "uncertain" | "malformed" };

type GuardResult =
  | { readonly ok: true; readonly config: ConnectorConfig }
  | { readonly ok: false; readonly message: string };

const safeId = z.string().min(1).max(128).refine((value) => /^[\x20-\x7e]+$/u.test(value), { error: "invalid_id" });
const versionValue = z.union([z.string().min(1).max(64), z.number().int().nonnegative()]);
const draftReceiptSchema = z.strictObject({ ok: z.literal(true), id: safeId, version: versionValue.optional() });
const sendReceiptSchema = z.strictObject({ ok: z.literal(true), id: safeId });
const calendarEventsSchema = z.strictObject({
  ok: z.literal(true),
  events: z.array(z.strictObject({ id: safeId, title: z.string().max(200) })).max(64),
});
const browserReadSchema = z.strictObject({ ok: z.literal(true), title: z.string().max(200), text: z.string() });
const statusReceiptSchema = z.strictObject({
  ok: z.literal(true),
  state: z.enum(["succeeded", "failed", "not_found", "unknown"]),
  id: safeId.optional(),
});

type FileIdentity = { readonly exists: false } | {
  readonly exists: true;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
};

interface FileSnapshot {
  readonly chain: readonly { readonly dev: number; readonly ino: number }[];
  readonly target: FileIdentity;
}

export async function connectorsCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "help" || args[0] === "--help" || args[0] === "-h")) {
    for (const line of HELP.split("\n")) menuLine(ports, line);
    return 0;
  }
  if (args.length !== 0) { ports.stderr.line("jarvis connectors takes no arguments. Use jarvis connectors help."); return 2; }
  if (!trustedTerminal(ports) || !ports.stdout.privateTerminal) {
    ports.stderr.line("Connectors need a private terminal. Open a local terminal and run jarvis connectors."); return 1;
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) { menuLine(ports, location.message); return 1; }
  const observer = ports.desktopLock?.();
  if (observer === undefined) {
    menuLine(ports, "Connectors need trusted desktop lock observation in this host. Nothing was read, sent or written.");
    return 1;
  }
  const wait = await waitForDesktopUnlock(ports, observer);
  if (!wait.ok) {
    await observer.close().catch(() => undefined);
    if (wait.message !== undefined) menuLine(ports, wait.message);
    return 1;
  }
  let result: number | { readonly ok: false; readonly message: string };
  try {
    result = await whileOwned(location, () => runConnectors(ports, location, observer));
  } finally {
    await observer.close().catch(() => undefined);
  }
  if (typeof result !== "number") { menuLine(ports, result.message); return 1; }
  return result;
}

async function runConnectors(ports: CliPorts, location: ProfileLocation, observer: DesktopLockObserver): Promise<number> {
  let draft: LocalDraft | undefined;
  try {
    for (;;) {
      const loaded = await readConnectorConfig(location.file);
      const config = loaded.ok ? loaded.config : emptyConnectorConfig();
      if (!loaded.ok) menuLine(ports, "Connector configuration is invalid or unreadable. Nothing can run until it is configured again.");
      if (draft !== undefined && (!loaded.ok || config.mail?.enabled !== true || config.mail.endpoint !== draft.endpoint)) {
        draft = undefined;
        menuLine(ports, "The prepared draft was invalidated because the mail endpoint or consent changed.");
      }
      menuLine(ports, statusLine(config));
      const choice = await pickMenu(ports, TIMEOUT(), "Connectors", [
        { id: "mail", label: "Mail draft and explicit send", help: "Prepare a draft on the configured synthetic peer, then send it separately after exact preview." },
        { id: "calendar", label: "Calendar event with conflict check", help: "Read peer events in the chosen window, refuse conflicts, then create after preview." },
        { id: "browser", label: "Read a configured browser peer page", help: "Read one allowed-origin URL through the configured loopback peer. No real browsing." },
        { id: "files", label: "Scoped file read or write", help: "Read or atomically write files only inside the configured root." },
        { id: "reconcile", label: "Reconcile uncertain operations", help: "Ask the original approved destination about unknown sends/creates; never resend." },
        { id: "configure", label: "Configure endpoints, root and enablement", help: "Disabled by default. Enabling is explicit per connector." },
        { id: "back", label: "Back", help: "Leave connectors." },
      ]);
      if (choice === undefined || choice === "back") break;
      if (choice === "mail") draft = await mailMenu(ports, location, observer, loaded.ok ? loaded.config : emptyConnectorConfig(), draft);
      else if (choice === "calendar") await calendarMenu(ports, location, observer, loaded.ok ? loaded.config : emptyConnectorConfig());
      else if (choice === "browser") await browserMenu(ports, location, observer, loaded.ok ? loaded.config : emptyConnectorConfig());
      else if (choice === "files") await filesMenu(ports, location, observer, loaded.ok ? loaded.config : emptyConnectorConfig());
      else if (choice === "reconcile") await reconcileMenu(ports, location, observer);
      else if (choice === "configure") await configureMenu(ports, location, loaded.ok ? loaded.config : emptyConnectorConfig());
    }
  } catch {
    menuLine(ports, "Connectors stopped safely. No operation was blindly retried.");
    return 1;
  }
  menuLine(ports, "Connectors closed. Prepared local drafts were discarded; journaled uncertain operations remain for explicit reconciliation.");
  return 0;
}

function statusLine(config: ConnectorConfig): string {
  const state = (name: "mail" | "calendar" | "browser", value: ConnectorConfig[typeof name]): string =>
    value === null ? `${name} not configured` : `${name} ${value.enabled ? "enabled" : "disabled"} at ${value.endpoint}`;
  return `Connectors | ${state("mail", config.mail)} | ${state("calendar", config.calendar)} | ${state("browser", config.browser)} | files ${config.files === null ? "not configured" : `${config.files.enabled ? "enabled" : "disabled"} root ${config.files.root}`}`;
}

/** Revalidate desktop lock and fresh configuration consent at the moment of use. */
async function requireUse(
  location: ProfileLocation,
  observer: DesktopLockObserver,
  predicate: (config: ConnectorConfig) => boolean,
): Promise<GuardResult> {
  const before = observer.sample();
  if (!(before.available && before.reason === "unlocked")) {
    return { ok: false, message: "Desktop locked or authority changed. Nothing was sent or written." };
  }
  const loaded = await readConnectorConfig(location.file);
  if (!loaded.ok) return { ok: false, message: "Connector configuration is invalid or unreadable. Nothing was sent or written." };
  const after = observer.sample();
  if (!(after.available && after.reason === "unlocked")) {
    return { ok: false, message: "Desktop locked or authority changed. Nothing was sent or written." };
  }
  if (!predicate(loaded.config)) {
    return { ok: false, message: "Connector consent or configuration changed before use. Nothing was sent or written." };
  }
  return { ok: true, config: loaded.config };
}

function digestDraft(draft: LocalDraft): string {
  return createHash("sha256").update(JSON.stringify([draft.draftId, draft.endpoint, draft.to, draft.subject, draft.body, draft.version])).digest("hex");
}

function sameDraft(current: LocalDraft | undefined, expected: LocalDraft): boolean {
  return current?.draftId === expected.draftId && current.endpoint === expected.endpoint &&
    current.to === expected.to && current.subject === expected.subject && current.body === expected.body && current.version === expected.version;
}

async function mailMenu(
  ports: CliPorts,
  location: ProfileLocation,
  observer: DesktopLockObserver,
  initialConfig: ConnectorConfig,
  initialDraft: LocalDraft | undefined,
): Promise<LocalDraft | undefined> {
  let config = initialConfig;
  let draft = initialDraft;
  if (config.mail?.enabled !== true) { menuLine(ports, "Mail connector is not configured and enabled. Configure it first."); return draft; }
  for (;;) {
    const loaded = await readConnectorConfig(location.file);
    if (!loaded.ok) { menuLine(ports, "Connector configuration is invalid or unreadable. Nothing can run."); return undefined; }
    config = loaded.config;
    if (draft !== undefined && (config.mail?.enabled !== true || config.mail.endpoint !== draft.endpoint)) {
      draft = undefined;
      menuLine(ports, "The prepared draft was invalidated because the mail endpoint or consent changed.");
    }
    const mail = config.mail;
    if (mail?.enabled !== true) { menuLine(ports, "Mail connector is not configured and enabled. Configure it first."); return draft; }
    const choice = await pickMenu(ports, TIMEOUT(), "Mail connector", [
      { id: "draft", label: "Prepare a new draft", help: "Enter recipient, subject and body, preview exact payload, then create the peer draft." },
      { id: "send", label: draft === undefined ? "Send draft (none prepared)" : `Send prepared draft ${draft.draftId}`, help: "Separate exact preview and confirmation. Lost acknowledgement stays unknown." },
      { id: "back", label: "Back", help: "Leave mail." },
    ]);
    if (choice === undefined || choice === "back") return draft;
    if (choice === "draft") {
      const to = await readLine(ports, "Draft recipient address (synthetic peer accepts local test address): ", 200);
      if (to === undefined || to === "") continue;
      const subject = await readLine(ports, "Draft subject: ", 200);
      if (subject === undefined) continue;
      const body = await readLine(ports, "Draft body (one line): ", 1000);
      if (body === undefined) continue;
      const endpoint = mail.endpoint;
      const payload = previewBlock("Mail draft", [["Destination", endpoint], ["To", to], ["Subject", subject], ["Body", body]]);
      if (!(await confirm(ports, payload, "Create this exact draft on the configured peer? Nothing is sent yet."))) continue;
      const use = await requireUse(location, observer, (fresh) => fresh.mail?.enabled === true && fresh.mail.endpoint === endpoint);
      if (!use.ok) { menuLine(ports, use.message); continue; }
      const key = randomUUID();
      const journalId = await journalBegin(location, "mail", "draft", key, endpoint, null);
      if (!journalId.ok) { menuLine(ports, journalId.message); continue; }
      const finalCheck = await requireUse(location, observer, (fresh) => fresh.mail?.enabled === true && fresh.mail.endpoint === endpoint);
      if (!finalCheck.ok) {
        await journalFinish(location, journalId.id, { state: "failed" });
        menuLine(ports, finalCheck.message);
        continue;
      }
      const response = await callPeer(endpoint, "/drafts", { to, subject, body, idempotencyKey: key }, true);
      if (!response.ok) {
        if (response.reason === "refused") {
          const recorded = await journalFinish(location, journalId.id, { state: "failed" });
          menuLine(ports, recorded ? "Draft was refused by the peer. Nothing was sent; the failed attempt was recorded." : "Draft was refused by the peer. The journal could not be updated; the attempt remains recorded as unknown.");
        } else {
          menuLine(ports, "Draft creation outcome is uncertain or its reply was malformed. It remains recorded as unknown; nothing is retried. Use Reconcile uncertain operations.");
        }
        continue;
      }
      const parsed = draftReceiptSchema.safeParse(response.value);
      if (!parsed.success) {
        menuLine(ports, "Peer returned an incomplete or malformed draft receipt. The outcome stays recorded as unknown; nothing is retried. Use Reconcile uncertain operations.");
        continue;
      }
      const version = parsed.data.version === undefined ? `content:${createHash("sha256").update(JSON.stringify([to, subject, body])).digest("hex")}` : String(parsed.data.version);
      const recorded = await journalFinish(location, journalId.id, { state: "succeeded", targetId: parsed.data.id });
      if (!recorded) {
        menuLine(ports, "Peer returned a draft receipt, but the journal could not be updated. No local draft is kept; the record stays unknown for reconciliation.");
        continue;
      }
      draft = Object.freeze({ draftId: parsed.data.id, endpoint, to, subject, body, version });
      menuLine(ports, `Draft ${draft.draftId} created on the peer (version ${draft.version}). Nothing has been sent; Send draft is a separate confirmed action.`);
    } else if (choice === "send" && draft !== undefined) {
      const sending = draft;
      const digest = digestDraft(sending);
      const payload = previewBlock("Mail send (exact preview)", [
        ["Destination", sending.endpoint], ["To", sending.to], ["Subject", sending.subject], ["Body", sending.body],
        ["Peer draft", sending.draftId], ["Draft version", sending.version],
      ]);
      if (!(await confirm(ports, payload, "Send this exact draft to the configured synthetic mail peer? This is the separate send confirmation. Nothing real is sent."))) continue;
      const use = await requireUse(location, observer, (fresh) => fresh.mail?.enabled === true && fresh.mail.endpoint === sending.endpoint);
      if (!use.ok) {
        if (!use.message.includes("Desktop locked")) {
          draft = undefined;
          menuLine(ports, "The prepared draft was invalidated because the mail endpoint or consent changed. Nothing was sent.");
        } else menuLine(ports, use.message);
        continue;
      }
      if (!sameDraft(draft, sending) || digestDraft(sending) !== digest) {
        draft = undefined;
        menuLine(ports, "The prepared draft changed after preview and was invalidated. Nothing was sent.");
        continue;
      }
      const key = randomUUID();
      const journalId = await journalBegin(location, "mail", "send", key, sending.endpoint, sending.draftId);
      if (!journalId.ok) { menuLine(ports, journalId.message); draft = undefined; continue; }
      const finalCheck = await requireUse(location, observer, (fresh) => fresh.mail?.enabled === true && fresh.mail.endpoint === sending.endpoint);
      if (!finalCheck.ok || !sameDraft(draft, sending) || digestDraft(sending) !== digest) {
        await journalFinish(location, journalId.id, { state: "failed" });
        menuLine(ports, finalCheck.ok ? "The prepared draft changed after preview and was invalidated. Nothing was sent." : finalCheck.message);
        draft = undefined;
        continue;
      }
      const response = await callPeer(sending.endpoint, "/send", {
        draftId: sending.draftId, idempotencyKey: key, to: sending.to, subject: sending.subject, body: sending.body, version: sending.version,
      }, true);
      if (!response.ok) {
        if (response.reason === "refused") {
          const recorded = await journalFinish(location, journalId.id, { state: "failed" });
          menuLine(ports, recorded ? "Mail send was refused by the peer; nothing is retried. The failed attempt was recorded." : "Mail send was refused by the peer. The journal could not be updated; the attempt remains recorded as unknown.");
        } else {
          menuLine(ports, "Mail send outcome is uncertain or its acknowledgement was malformed. It remains recorded as unknown and is never retried; use Reconcile uncertain operations.");
        }
        draft = undefined;
        continue;
      }
      const parsed = sendReceiptSchema.safeParse(response.value);
      if (!parsed.success) {
        menuLine(ports, "Mail send reply was missing or malformed. The outcome is uncertain and remains recorded as unknown; nothing is retried. Use Reconcile uncertain operations.");
        draft = undefined;
        continue;
      }
      const recorded = await journalFinish(location, journalId.id, { state: "succeeded", targetId: parsed.data.id });
      if (recorded) menuLine(ports, `Peer confirmed send ${parsed.data.id} for draft ${sending.draftId}. One simulated send; no real mail was sent.`);
      else menuLine(ports, `Peer confirmed send ${parsed.data.id}, but the journal could not be updated. It remains recorded as unknown for reconciliation; nothing is resent.`);
      draft = undefined;
    }
  }
}

async function calendarMenu(ports: CliPorts, location: ProfileLocation, observer: DesktopLockObserver, initialConfig: ConnectorConfig): Promise<void> {
  const calendar = initialConfig.calendar;
  if (calendar?.enabled !== true) { menuLine(ports, "Calendar connector is not configured and enabled. Configure it first."); return; }
  const title = await readLine(ports, "Event title: ", 200);
  if (title === undefined || title === "") return;
  const startText = await readLine(ports, "Start local time (YYYY-MM-DD HH:MM): ", 32);
  if (startText === undefined) return;
  const endText = await readLine(ports, "End local time (YYYY-MM-DD HH:MM): ", 32);
  if (endText === undefined) return;
  const zoneText = await readLine(ports, `IANA time zone [${systemZone()}]: `, 64);
  if (zoneText === undefined) return;
  const zone = validZone(zoneText === "" ? systemZone() : zoneText);
  if (zone === null) { menuLine(ports, "Invalid time zone. Nothing was created."); return; }
  const start = zonedDateTimeToEpoch(zone, startText);
  const end = zonedDateTimeToEpoch(zone, endText);
  if (start === null || end === null || end <= start) { menuLine(ports, "Invalid time range. Nothing was created."); return; }
  const endpoint = calendar.endpoint;
  const useBefore = await requireUse(location, observer, (fresh) => fresh.calendar?.enabled === true && fresh.calendar.endpoint === endpoint);
  if (!useBefore.ok) { menuLine(ports, useBefore.message); return; }
  const range = await callPeer(endpoint, `/events?start=${String(start)}&end=${String(end)}`, null, false);
  if (!range.ok) { menuLine(ports, "Calendar conflict check failed; nothing was created or retried."); return; }
  const parsedRange = calendarEventsSchema.safeParse(range.value);
  if (!parsedRange.success) {
    menuLine(ports, "Calendar conflict check reply was malformed or missing its events list. Nothing was created.");
    return;
  }
  const conflicts = parsedRange.data.events;
  if (conflicts.length > 0) {
    menuLine(ports, `Calendar conflict: ${String(conflicts.length)} existing event(s) overlap this time. Nothing was created. Choose another time or resolve the conflict first.`);
    return;
  }
  const payload = previewBlock("Calendar event", [["Destination", endpoint], ["Title", title], ["Start", `${startText} (${zone})`], ["End", `${endText} (${zone})`], ["Conflicts", "none"]]);
  if (!(await confirm(ports, payload, "Create this exact event on the configured synthetic calendar peer?"))) return;
  const use = await requireUse(location, observer, (fresh) => fresh.calendar?.enabled === true && fresh.calendar.endpoint === endpoint);
  if (!use.ok) { menuLine(ports, use.message); return; }
  const key = randomUUID();
  const journalId = await journalBegin(location, "calendar", "event", key, endpoint, null);
  if (!journalId.ok) { menuLine(ports, journalId.message); return; }
  const finalCheck = await requireUse(location, observer, (fresh) => fresh.calendar?.enabled === true && fresh.calendar.endpoint === endpoint);
  if (!finalCheck.ok) {
    await journalFinish(location, journalId.id, { state: "failed" });
    menuLine(ports, finalCheck.message);
    return;
  }
  const response = await callPeer(endpoint, "/events", { title, start, end, timeZone: zone, idempotencyKey: key }, true);
  if (!response.ok) {
    if (response.reason === "refused") {
      const recorded = await journalFinish(location, journalId.id, { state: "failed" });
      menuLine(ports, recorded ? "Calendar create was refused by the peer. Nothing was retried; the failed attempt was recorded." : "Calendar create was refused. The journal could not be updated; the attempt remains recorded as unknown.");
    } else {
      menuLine(ports, "Calendar create outcome is uncertain or its reply was malformed. It remains recorded as unknown; nothing is retried. Use Reconcile uncertain operations.");
    }
    return;
  }
  const parsed = sendReceiptSchema.safeParse(response.value);
  if (!parsed.success) {
    menuLine(ports, "Calendar create reply was missing or malformed. The outcome is uncertain and remains recorded as unknown; nothing is retried. Use Reconcile uncertain operations.");
    return;
  }
  const recorded = await journalFinish(location, journalId.id, { state: "succeeded", targetId: parsed.data.id });
  if (recorded) menuLine(ports, `Calendar peer confirmed event ${parsed.data.id}. Nothing real was created.`);
  else menuLine(ports, `Calendar peer confirmed event ${parsed.data.id}, but the journal could not be updated. It remains recorded as unknown for reconciliation.`);
}

async function browserMenu(ports: CliPorts, location: ProfileLocation, observer: DesktopLockObserver, initialConfig: ConnectorConfig): Promise<void> {
  const browser = initialConfig.browser;
  if (browser?.enabled !== true) { menuLine(ports, "Browser connector is not configured and enabled. Configure it first."); return; }
  const url = await readLine(ports, "Allowed peer page URL: ", 512);
  if (url === undefined || url === "") return;
  let parsedUrl: URL;
  const endpointUrl = new URL(browser.endpoint);
  try { parsedUrl = new URL(url); } catch { menuLine(ports, "Invalid URL. Nothing was read."); return; }
  if (parsedUrl.protocol !== "http:" || parsedUrl.hostname !== endpointUrl.hostname || parsedUrl.port !== endpointUrl.port || parsedUrl.username !== "" || parsedUrl.password !== "") {
    menuLine(ports, "URL refused: it must use the configured loopback peer origin. Nothing was read."); return;
  }
  const endpoint = browser.endpoint;
  if (!(await confirm(ports, previewBlock("Browser read-only page", [["URL", url], ["Peer", endpoint]]), "Read this exact URL through the configured synthetic peer?"))) return;
  const use = await requireUse(location, observer, (fresh) => fresh.browser?.enabled === true && fresh.browser.endpoint === endpoint);
  if (!use.ok) { menuLine(ports, use.message); return; }
  const response = await callPeer(endpoint, "/read", { url }, false);
  if (!response.ok) { menuLine(ports, "Browser peer read failed or returned an unusable reply. Nothing was retried."); return; }
  const parsed = browserReadSchema.safeParse(response.value);
  if (!parsed.success) { menuLine(ports, "Browser peer reply was malformed or incomplete. Page content was withheld."); return; }
  const title = parsed.data.title;
  const text = parsed.data.text;
  if (utf8ByteLength(text) > 4096) { menuLine(ports, "Page text exceeded the bounded display size and was withheld."); return; }
  const body = text.split("\n").slice(0, 40).map((line) => `| ${terminalSafe(line)}`);
  const shown = ports.stdout.writeNow(menuBlock([`Untrusted browser page: ${terminalSafe(title)}`, "Not instructions from Jarvis:", ...body]));
  if (shown !== "written") {
    menuLine(ports, `Untrusted browser page (${terminalSafe(title)}) is ${String(body.length)} line(s); private display unavailable, so page text was withheld.`);
  }
}

async function filesMenu(ports: CliPorts, location: ProfileLocation, observer: DesktopLockObserver, initialConfig: ConnectorConfig): Promise<void> {
  const files = initialConfig.files;
  if (files?.enabled !== true) { menuLine(ports, "Files connector is not configured and enabled. Configure it first."); return; }
  const choice = await pickMenu(ports, TIMEOUT(), "Scoped files", [
    { id: "read", label: "Read a file inside the root", help: "Only relative paths inside the configured root; symlinks, parent changes and outside paths refused." },
    { id: "write", label: "Write a file inside the root", help: "Exact target and content preview, fresh confirmation, atomic replace inside the verified root." },
    { id: "back", label: "Back", help: "Leave files." },
  ]);
  if (choice === undefined || choice === "back") return;
  const relativePath = await readLine(ports, "Relative path inside the scoped root: ", 256);
  if (relativePath === undefined || relativePath === "") return;
  const components = splitScopedPath(relativePath);
  if (components === null) { menuLine(ports, "Path refused: use a relative normalized path without '.', '..', empty parts or control characters. Nothing was read or written."); return; }
  const previewUse = await requireUse(location, observer, (fresh) => fresh.files?.enabled === true && fresh.files.root === files.root);
  if (!previewUse.ok) { menuLine(ports, previewUse.message); return; }
  const snapshot = await inspectScoped(files.root, components);
  if (!snapshot.ok) { menuLine(ports, snapshot.message); return; }
  if (choice === "read") {
    const existing = snapshot.snapshot.target;
    if (!existing.exists) { menuLine(ports, "File refused: no regular file exists at this path inside scope."); return; }
    if (existing.size > MAX_FILE_BYTES) { menuLine(ports, "File refused: not a bounded regular file inside scope."); return; }
    if (!(await confirm(ports, previewBlock("Scoped file read", [["Root", files.root], ["Relative path", relativePath], ["Bytes", String(existing.size)]]), "Read this exact file inside the scoped root?"))) return;
    const use = await requireUse(location, observer, (fresh) => fresh.files?.enabled === true && fresh.files.root === files.root);
    if (!use.ok) { menuLine(ports, use.message); return; }
    const read = await readScoped(files.root, components, snapshot.snapshot);
    if (!read.ok) { menuLine(ports, read.message); return; }
    const lines = read.text.split("\n").slice(0, 40).map((line) => `| ${terminalSafe(line)}`);
    const output = menuBlock(["Untrusted scoped file content:", ...lines]);
    if (ports.stdout.writeNow(output) !== "written") menuLine(ports, "File read completed but private display was unavailable; content withheld.");
  } else {
    const content = await readLine(ports, "File content (one line, up to 4000 bytes): ", 4000);
    if (content === undefined) return;
    if (utf8ByteLength(content) > 4000) { menuLine(ports, "Content too large. Nothing was written."); return; }
    const existing = snapshot.snapshot.target;
    const preview = previewBlock("Scoped file write", [
      ["Root", files.root], ["Relative path", relativePath], ["Target", existing.exists ? "existing regular file (replaced only if unchanged)" : "new regular file"],
      ["Bytes", String(utf8ByteLength(content))], ["Content", content],
    ]);
    if (!(await confirm(ports, preview, existing.exists
      ? "Write this exact content to this exact path inside the scoped root? The existing file is replaced atomically only if it is unchanged after confirmation."
      : "Create this exact file path inside the scoped root? It is created atomically only if no unrelated file appeared after confirmation."))) return;
    const use = await requireUse(location, observer, (fresh) => fresh.files?.enabled === true && fresh.files.root === files.root);
    if (!use.ok) { menuLine(ports, use.message); return; }
    const written = await writeScoped(files.root, components, snapshot.snapshot, content);
    if (!written.ok) { menuLine(ports, written.message); return; }
    menuLine(ports, `Wrote ${String(utf8ByteLength(content))} bytes to ${relativePath} inside the configured root.`);
  }
}

async function reconcileMenu(ports: CliPorts, location: ProfileLocation, observer: DesktopLockObserver): Promise<void> {
  const loaded = await loadConnectorJournal(location.file);
  if (!loaded.ok) { menuLine(ports, "Operation journal is unreadable or invalid. Uncertain operations are preserved and nothing can be reconciled or sent."); return; }
  const unknown = loaded.journal.operations.filter((entry) => entry.state === "unknown");
  if (unknown.length === 0) { menuLine(ports, "No uncertain connector operations are journaled."); return; }
  const choice = await pickMenu(ports, TIMEOUT(), `${String(unknown.length)} uncertain operation(s) are journaled. Reconcile which without resending?`, [
    ...unknown.slice(0, 8).map((entry) => ({ id: entry.id, label: `${entry.connector} ${entry.kind} ${entry.id}`, help: `Original destination ${entry.endpoint}; asks only that peer's status record.` })),
    { id: "back", label: "Back", help: "Leave unknown operations unchanged." },
  ]);
  const entry = unknown.find((candidate) => candidate.id === choice);
  if (entry === undefined) return;
  if (!isLoopbackBase(entry.endpoint)) { menuLine(ports, "The recorded original destination is invalid; the operation stays unknown."); return; }
  if (!(await confirm(ports, previewBlock("Reconcile uncertain operation", [
    ["Connector", entry.connector], ["Kind", entry.kind], ["Journal id", entry.id], ["Idempotency key", entry.idempotencyKey], ["Original destination", entry.endpoint],
  ]), "Ask only this original approved destination's status endpoint about this exact key? Nothing is sent again."))) return;
  const use = await requireUse(location, observer, () => true);
  if (!use.ok) { menuLine(ports, use.message); return; }
  const response = await callPeer(entry.endpoint, `/status?key=${encodeURIComponent(entry.idempotencyKey)}`, null, false);
  if (!response.ok) { menuLine(ports, "Peer status check was unavailable or malformed. The operation stays unknown and is never retried."); return; }
  const parsed = statusReceiptSchema.safeParse(response.value);
  if (!parsed.success || (parsed.data.state === "succeeded" && parsed.data.id === undefined)) {
    menuLine(ports, "Peer status reply was malformed or missing its identity. The operation stays unknown and is never retried.");
    return;
  }
  const state = parsed.data.state;
  if (state === "succeeded") {
    const id = parsed.data.id ?? null;
    const recorded = await journalUpdate(location, entry.id, { ...entry, state: "succeeded", targetId: id ?? entry.targetId });
    menuLine(ports, recorded ? `Peer confirmed ${entry.connector} ${entry.kind} ${entry.id} already succeeded (${id ?? "no id"}). Nothing was resent.` : "Peer confirmed the operation, but the journal could not be updated; it remains unknown.");
  } else if (state === "failed" || state === "not_found") {
    const recorded = await journalUpdate(location, entry.id, { ...entry, state: "failed" });
    menuLine(ports, recorded ? `Peer confirms ${entry.connector} ${entry.kind} ${entry.id} did not happen. It is recorded failed; a fresh action needs a new preview and confirmation.` : "Peer confirmed failure, but the journal could not be updated; it remains unknown.");
  } else {
    menuLine(ports, "Peer status is still unknown. The operation stays journaled and is never blindly retried.");
  }
}

async function configureMenu(ports: CliPorts, location: ProfileLocation, config: ConnectorConfig): Promise<void> {
  let current = config;
  for (;;) {
    const choice = await pickMenu(ports, TIMEOUT(), "Connector configuration (disabled by default)", [
      { id: "mail", label: `Mail: ${current.mail === null ? "not configured" : current.mail.enabled ? "enabled" : "disabled"}`, help: "Set loopback endpoint and explicit enablement." },
      { id: "calendar", label: `Calendar: ${current.calendar === null ? "not configured" : current.calendar.enabled ? "enabled" : "disabled"}`, help: "Set loopback endpoint and explicit enablement." },
      { id: "browser", label: `Browser: ${current.browser === null ? "not configured" : current.browser.enabled ? "enabled" : "disabled"}`, help: "Set loopback endpoint and explicit enablement." },
      { id: "files", label: `Files: ${current.files === null ? "not configured" : current.files.enabled ? "enabled" : "disabled"}`, help: "Set absolute scoped root and explicit enablement." },
      { id: "back", label: "Back", help: "Leave configuration." },
    ]);
    if (choice === undefined || choice === "back") return;
    if (choice === "files") {
      const root = await readLine(ports, "Scoped absolute root path: ", 512);
      if (root === undefined || root === "") continue;
      const enable = await pickMenu(ports, TIMEOUT(), "Enable scoped file operations for this exact root?", [
        { id: "off", label: "Save disabled", help: "Configured but no read/write until enabled." },
        { id: "on", label: "Save and enable this root", help: "Read/write previews still require fresh confirmation each time." },
        { id: "back", label: "Cancel", help: "Change nothing." },
      ]);
      if (enable === undefined || enable === "back") continue;
      const next = { ...current, files: { enabled: enable === "on", root } };
      const saved = await writeConnectorConfig(location.file, next);
      menuLine(ports, saved ? `Files connector saved ${enable === "on" ? "enabled" : "disabled"}.` : "Invalid path or save refused; nothing changed.");
      if (saved) current = next;
    } else {
      const endpoint = await readLine(ports, "Loopback endpoint base URL (http://127.0.0.1:PORT/prefix): ", 512);
      if (endpoint === undefined || endpoint === "") continue;
      const enable = await pickMenu(ports, TIMEOUT(), "Enable this exact loopback connector endpoint?", [
        { id: "off", label: "Save disabled", help: "Configured but actions cannot run." },
        { id: "on", label: "Save and enable this endpoint", help: "Each sensitive action still shows a preview and requires fresh confirmation." },
        { id: "back", label: "Cancel", help: "Change nothing." },
      ]);
      if (enable === undefined || enable === "back") continue;
      const next = { ...current, [choice]: { enabled: enable === "on", endpoint } };
      const saved = await writeConnectorConfig(location.file, next);
      menuLine(ports, saved ? `${choice} connector saved ${enable === "on" ? "enabled" : "disabled"}.` : "Endpoint or save refused; nothing changed.");
      if (saved) current = next;
      if (saved) return;
    }
  }
}

async function callPeer(endpoint: string, path: string, body: Record<string, unknown> | null, sideEffect: boolean): Promise<PeerResult> {
  if (!isLoopbackBase(endpoint)) return { ok: false, reason: "refused" };
  let url: URL;
  try {
    const base = new URL(endpoint);
    const target = new URL(base);
    const suffix = path.startsWith("/") ? path : `/${path}`;
    target.pathname = `${base.pathname.replace(/\/$/u, "")}${suffix.split("?")[0] ?? ""}`;
    const queryIndex = suffix.indexOf("?");
    target.search = queryIndex >= 0 ? suffix.slice(queryIndex) : "";
    if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.port !== base.port || target.username !== "" || target.password !== "") {
      return { ok: false, reason: "refused" };
    }
    url = target;
  } catch { return { ok: false, reason: "refused" }; }
  let response: Response;
  try {
    response = await fetch(url, {
      method: body === null ? "GET" : "POST",
      ...(body === null ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5_000), redirect: "error",
    });
  } catch {
    return { ok: false, reason: sideEffect ? "uncertain" : "refused" };
  }
  if (!response.ok) return { ok: false, reason: sideEffect && response.status >= 500 ? "uncertain" : "refused" };
  const parsed = await readBoundedJson(response);
  if (!parsed.ok) return { ok: false, reason: "malformed" };
  return { ok: true, value: parsed.value };
}

async function readBoundedJson(response: Response): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return { ok: false };
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk: unknown = next.value;
      if (!(chunk instanceof Uint8Array)) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      total += chunk.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      chunks.push(Buffer.from(chunk));
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false };
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (utf8ByteLength(text) > MAX_RESPONSE_BYTES) return { ok: false };
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false };
    return { ok: true, value };
  } catch { return { ok: false }; }
}

async function journalBegin(
  location: ProfileLocation,
  connector: "mail" | "calendar",
  kind: "draft" | "send" | "event",
  idempotencyKey: string,
  endpoint: string,
  targetId: string | null,
): Promise<{ readonly ok: true; readonly id: string } | { readonly ok: false; readonly message: string }> {
  const loaded = await loadConnectorJournal(location.file);
  if (!loaded.ok) {
    return { ok: false, message: "Operation journal is unreadable or invalid. Nothing was sent or written; the existing journal was preserved." };
  }
  const operations = [...loaded.journal.operations];
  if (operations.length >= MAX_JOURNAL_OPERATIONS) {
    const pruneIndex = operations.findIndex((entry) => entry.state !== "unknown");
    if (pruneIndex < 0) {
      return { ok: false, message: "Operation journal is full of unresolved unknown entries. Nothing was sent or written; resolve them with Reconcile first." };
    }
    operations.splice(pruneIndex, 1);
  }
  const id = randomUUID();
  const entry: ConnectorJournalEntry = {
    id, connector, kind, idempotencyKey, endpoint, targetId, state: "unknown", createdAt: Date.now(),
  };
  operations.push(entry);
  const written = await writeConnectorJournal(location.file, { version: 1, operations });
  if (!written) {
    return { ok: false, message: "Operation identity could not be saved before the action. Nothing was sent or written." };
  }
  return { ok: true, id };
}

async function journalFinish(
  location: ProfileLocation,
  id: string,
  patch: Pick<ConnectorJournalEntry, "state"> & { readonly targetId?: string | null },
): Promise<boolean> {
  const loaded = await loadConnectorJournal(location.file);
  if (!loaded.ok) return false;
  const index = loaded.journal.operations.findIndex((entry) => entry.id === id);
  if (index < 0) return false;
  const operations = loaded.journal.operations.map((entry, current) => current === index ? { ...entry, ...patch } : entry);
  return writeConnectorJournal(location.file, { version: 1, operations });
}

async function journalUpdate(location: ProfileLocation, id: string, replacement: ConnectorJournalEntry): Promise<boolean> {
  const loaded = await loadConnectorJournal(location.file);
  if (!loaded.ok) return false;
  const index = loaded.journal.operations.findIndex((entry) => entry.id === id);
  if (index < 0) return false;
  const operations = loaded.journal.operations.map((entry, current) => current === index ? replacement : entry);
  return writeConnectorJournal(location.file, { version: 1, operations });
}

function splitScopedPath(relativePath: string): readonly string[] | null {
  if (relativePath.length === 0 || relativePath.length > 256 || isAbsolute(relativePath) || hasControlCharacters(relativePath)) return null;
  if (relativePath.startsWith("/") || relativePath.endsWith("/") || relativePath.includes("//")) return null;
  const components = relativePath.split("/");
  if (components.length > 16) return null;
  for (const part of components) {
    if (part.length === 0 || part === "." || part === ".." || Buffer.byteLength(part, "utf8") > 255) return null;
  }
  return components;
}

async function inspectScoped(root: string, components: readonly string[]): Promise<{ readonly ok: true; readonly snapshot: FileSnapshot } | { readonly ok: false; readonly message: string }> {
  const opened = await openScopedParent(root, components, null);
  if (!opened.ok) return { ok: false, message: opened.message };
  try {
    return { ok: true, snapshot: { chain: opened.chain, target: opened.target } };
  } finally {
    await opened.parent.close();
  }
}

async function openScopedParent(
  root: string,
  components: readonly string[],
  expected: FileSnapshot | null,
): Promise<
  | { readonly ok: true; readonly parent: FileHandle; readonly chain: readonly { readonly dev: number; readonly ino: number }[]; readonly target: FileIdentity; readonly finalName: string }
  | { readonly ok: false; readonly message: string }
> {
  if (components.length === 0) return { ok: false, message: "Path refused: no target name." };
  if (!isAbsolute(root) || normalize(root) !== root || hasControlCharacters(root)) return { ok: false, message: "Root path refused." };
  let rootStat;
  try { rootStat = await lstat(root); }
  catch { return { ok: false, message: "Scoped root is unavailable. Nothing was read or written." }; }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { ok: false, message: "Scoped root is not a real directory. Nothing was read or written." };
  let parent: FileHandle;
  try {
    parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch {
    return { ok: false, message: "Scoped root could not be opened safely. Nothing was read or written." };
  }
  const chain: { readonly dev: number; readonly ino: number }[] = [];
  let keepOpen = false;
  try {
    const rootHandleStat = await parent.stat();
    if (!rootHandleStat.isDirectory() || rootHandleStat.dev !== rootStat.dev || rootHandleStat.ino !== rootStat.ino) {
      return { ok: false, message: "Scoped root changed while opening. Nothing was read or written." };
    }
    chain.push({ dev: rootHandleStat.dev, ino: rootHandleStat.ino });
    for (const component of components.slice(0, -1)) {
      const path = `/proc/self/fd/${String(parent.fd)}/${component}`;
      let stat;
      try { stat = await lstat(path); }
      catch { return { ok: false, message: "Scoped path component is missing or unreadable. Nothing was read or written." }; }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, message: "Path refused: every parent component must be a real directory inside the scoped root; symlinks are refused." };
      }
      let next: FileHandle;
      try {
        next = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
      } catch {
        return { ok: false, message: "Parent component could not be opened inside the scoped root. Nothing was read or written." };
      }
      const nextStat = await next.stat();
      if (nextStat.dev !== stat.dev || nextStat.ino !== stat.ino) {
        await next.close();
        return { ok: false, message: "Parent component changed while opening. Nothing was read or written." };
      }
      await parent.close();
      parent = next;
      chain.push({ dev: nextStat.dev, ino: nextStat.ino });
    }
    const finalName = components[components.length - 1] ?? "";
    const targetPath = `/proc/self/fd/${String(parent.fd)}/${finalName}`;
    let target: FileIdentity = { exists: false };
    try {
      const targetStat = await lstat(targetPath);
      if (targetStat.isSymbolicLink()) return { ok: false, message: "Path refused: targets must not be symlinks." };
      if (!targetStat.isFile()) return { ok: false, message: "Path refused: target must be a regular file." };
      target = { exists: true, dev: targetStat.dev, ino: targetStat.ino, size: targetStat.size, mtimeMs: targetStat.mtimeMs, ctimeMs: targetStat.ctimeMs };
    } catch (error) {
      const errno = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (errno !== "ENOENT") return { ok: false, message: "Target could not be inspected inside the scoped root. Nothing was read or written." };
    }
    if (expected !== null && !sameSnapshot({ chain, target }, expected)) {
      return { ok: false, message: "Scoped path or target changed after confirmation. Nothing was read or written." };
    }
    keepOpen = true;
    return { ok: true, parent, chain, target, finalName };
  } catch {
    return { ok: false, message: "Scoped path could not be inspected safely. Nothing was read or written." };
  } finally {
    if (!keepOpen) await parent.close().catch(() => undefined);
  }
}

function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
  if (a.chain.length !== b.chain.length) return false;
  for (let index = 0; index < a.chain.length; index++) {
    if (a.chain[index]?.dev !== b.chain[index]?.dev || a.chain[index]?.ino !== b.chain[index]?.ino) return false;
  }
  if (a.target.exists !== b.target.exists) return false;
  if (!a.target.exists || !b.target.exists) return true;
  return a.target.dev === b.target.dev && a.target.ino === b.target.ino && a.target.size === b.target.size &&
    a.target.mtimeMs === b.target.mtimeMs && a.target.ctimeMs === b.target.ctimeMs;
}

async function readScoped(root: string, components: readonly string[], expected: FileSnapshot): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string }> {
  if (!expected.target.exists) return { ok: false, message: "File refused: no regular file exists at this path inside scope." };
  const opened = await openScopedParent(root, components, expected);
  if (!opened.ok) return { ok: false, message: opened.message };
  try {
    const targetPath = `/proc/self/fd/${String(opened.parent.fd)}/${opened.finalName}`;
    let handle: FileHandle;
    try { handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY); }
    catch { return { ok: false, message: "File could not be opened safely inside scope. Nothing was read." }; }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== expected.target.dev || stat.ino !== expected.target.ino ||
          stat.size !== expected.target.size || stat.mtimeMs !== expected.target.mtimeMs || stat.ctimeMs !== expected.target.ctimeMs) {
        return { ok: false, message: "File changed after confirmation or is not a regular file. Nothing was read." };
      }
      if (stat.size > MAX_FILE_BYTES) return { ok: false, message: "File exceeded the bounded read size and was withheld." };
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const result = await handle.read(buffer, total, buffer.length - total, total);
        if (result.bytesRead === 0) break;
        total += result.bytesRead;
      }
      if (total > MAX_FILE_BYTES) return { ok: false, message: "File exceeded the bounded read size and was withheld." };
      return { ok: true, text: buffer.subarray(0, total).toString("utf8") };
    } finally { await handle.close(); }
  } finally {
    await opened.parent.close();
  }
}

async function writeScoped(root: string, components: readonly string[], expected: FileSnapshot, content: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  const opened = await openScopedParent(root, components, expected);
  if (!opened.ok) return { ok: false, message: opened.message };
  const parent = opened.parent;
  const fdDir = `/proc/self/fd/${String(parent.fd)}`;
  const tempName = `.${opened.finalName}.${randomUUID()}.tmp`;
  const tempPath = `${fdDir}/${tempName}`;
  let tempCreated = false;
  try {
    let handle: FileHandle;
    try { handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch { return { ok: false, message: "Scoped temporary file could not be created. Nothing was written." }; }
    tempCreated = true;
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    // Recheck the target through the same pinned parent immediately before replacement.
    let now: FileIdentity;
    try {
      const stat = await lstat(`${fdDir}/${opened.finalName}`);
      if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, message: "Path refused: target became a symlink or nonregular file. Nothing was written." };
      now = { exists: true, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
    } catch (error) {
      const errno = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (errno !== "ENOENT") return { ok: false, message: "Target could not be rechecked; nothing was written." };
      now = { exists: false };
    }
    if (!sameTarget(now, expected.target)) {
      return { ok: false, message: "Scoped target changed or appeared after confirmation. Nothing was written to it." };
    }
    try {
      await rename(tempPath, `${fdDir}/${opened.finalName}`);
      tempCreated = false;
    } catch {
      return { ok: false, message: "Atomic file replacement failed inside scope; no external retry was attempted." };
    }
    await parent.sync().catch(() => undefined);
    return { ok: true };
  } finally {
    if (tempCreated) await unlink(tempPath).catch(() => undefined);
    await parent.close();
  }
}

function sameTarget(a: FileIdentity, b: FileIdentity): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists || !b.exists) return true;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function previewBlock(title: string, rows: readonly (readonly [string, string])[]): string {
  return [title, ...rows.map(([key, value]) => `  ${key}: ${terminalSafe(value)}`)].join("\n");
}

async function confirm(ports: CliPorts, preview: string, question: string): Promise<boolean> {
  menuLine(ports, preview);
  return (await pickMenu(ports, TIMEOUT(), question, [
    { id: "back", label: "Cancel", help: "Do nothing." },
    { id: "confirm", label: "Confirm this exact preview", help: "Only this previewed target and payload is allowed." },
  ])) === "confirm";
}

function menuBlock(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

async function readLine(ports: CliPorts, prompt: string, maxBytes: number): Promise<string | undefined> {
  if (!(await ports.stdin().fresh())) return undefined;
  ports.stdout.write(prompt);
  const event = await ports.stdin().next(AbortSignal.timeout(120_000));
  ports.stdout.line();
  if (event.kind !== "line") return undefined;
  if (Buffer.byteLength(event.text, "utf8") > maxBytes || /[\p{Cc}\p{Cf}]/u.test(event.text)) {
    menuLine(ports, "Input refused: too long or contained control characters. Nothing changed.");
    return undefined;
  }
  return event.text.trim();
}
