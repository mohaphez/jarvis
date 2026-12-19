import { menuLine, pickMenu } from "../menu-view.js";
import { trustedTerminal } from "../modules/actions.js";
import { terminalSafe } from "../output.js";
import type { CliPorts } from "../ports.js";
import { locateProfile } from "../profile-access.js";
import { parseClock, systemZone, validZone, zonedDateTimeToEpoch } from "../time.js";
import { readReminderConfig, ReminderStore, writeReminderConfig, type ReminderRecord } from "./service.js";

const TIMEOUT = () => AbortSignal.timeout(120_000);
const HELP = [
  "Local reminders and notifications",
  "jarvis reminders opens a private terminal to add, list, cancel or reschedule explicit reminders and to choose notification consent and quiet hours.",
  "Times accept 'in N seconds' or local 'YYYY-MM-DD HH:MM' in an IANA time zone. Due reminders are delivered once as private terminal text while Jarvis runs, never by opening a hosted connection.",
  "Notifications are off by default. Enabling them is explicit consent; quiet hours defer claiming until they end. Delivery uses a durable SQLite compare-and-set claim.",
].join("\n");

export async function remindersCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "help" || args[0] === "--help" || args[0] === "-h")) {
    for (const line of HELP.split("\n")) menuLine(ports, line);
    return 0;
  }
  if (args.length !== 0) { ports.stderr.line("jarvis reminders takes no arguments. Use jarvis reminders help."); return 2; }
  if (!trustedTerminal(ports) || !ports.stdout.privateTerminal) {
    ports.stderr.line("Reminders need a private terminal. Open a local terminal and run jarvis reminders."); return 1;
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) { menuLine(ports, location.message); return 1; }
  let store: ReminderStore | undefined;
  try {
    store = await ReminderStore.open(location.file);
    for (;;) {
      const config = await readReminderConfig(location.file);
      if (config === null) { menuLine(ports, "Reminder settings are invalid or unreadable. Nothing can be delivered until configured again."); return 1; }
      menuLine(ports, `Reminders | notifications ${config.enabled ? "enabled" : "off"} | quiet hours ${config.quietStart}-${config.quietEnd} | ${String(store.count())} stored`);
      const choice = await pickMenu(ports, TIMEOUT(), "Reminders", [
        { id: "add", label: "Add a reminder", help: "Private label, wall time or 'in N seconds', and IANA time zone." },
        { id: "list", label: "List reminders", help: "Show bounded IDs, status, due UTC/local time and label." },
        { id: "cancel", label: "Cancel a reminder", help: "Stop a pending or claimed reminder from ever being delivered." },
        { id: "reschedule", label: "Reschedule a pending reminder", help: "Set a new due time and time zone." },
        { id: "enable", label: config.enabled ? "Disable notifications" : "Enable notification consent", help: "Separate explicit consent for private terminal notices." },
        { id: "quiet", label: "Set quiet hours", help: "Local wall-clock HH:MM window in each reminder's time zone." },
        { id: "back", label: "Back", help: "Leave reminders." },
      ]);
      if (choice === undefined || choice === "back") break;
      if (choice === "add") {
        const label = await readLine(ports, "Reminder label (one line, up to 200 characters): ", 200);
        if (label === undefined || label === "") continue;
        const when = await readLine(ports, "Due time: 'in N seconds' or 'YYYY-MM-DD HH:MM': ", 40);
        if (when === undefined) continue;
        const zoneText = await readLine(ports, `IANA time zone [${systemZone()}]: `, 64);
        if (zoneText === undefined) continue;
        const zone = validZone(zoneText === "" ? systemZone() : zoneText);
        if (zone === null) { menuLine(ports, "Invalid time zone. Nothing was added."); continue; }
        const dueAt = parseWhen(when, zone);
        if (dueAt === null) { menuLine(ports, "Invalid time. Nothing was added."); continue; }
        const record = store.add(label, dueAt, zone);
        menuLine(ports, `Reminder ${record.id} added as pending for ${new Date(record.dueAt).toISOString()} (${record.timeZone}).`);
      } else if (choice === "list") {
        showList(ports, store.list(), store.count());
      } else if (choice === "cancel") {
        const selected = await chooseReminder(ports, store.list().filter((reminder) => reminder.status === "pending" || reminder.status === "claimed"), "Cancel which reminder?");
        if (selected === undefined) continue;
        const confirm = await pickMenu(ports, TIMEOUT(), `Cancel reminder ${selected.id} (${selected.label})? It will never be delivered.`, [
          { id: "back", label: "Keep it", help: "Change nothing." }, { id: "cancel", label: "Cancel reminder", help: "Persist cancelled state." },
        ]);
        if (confirm !== "cancel") continue;
        menuLine(ports, store.cancel(selected.id) ? `Reminder ${selected.id} cancelled.` : "Reminder was already settled; nothing changed.");
      } else if (choice === "reschedule") {
        const selected = await chooseReminder(ports, store.list().filter((reminder) => reminder.status === "pending"), "Reschedule which pending reminder?");
        if (selected === undefined) continue;
        const when = await readLine(ports, "New due time: 'in N seconds' or 'YYYY-MM-DD HH:MM': ", 40);
        if (when === undefined) continue;
        const zoneText = await readLine(ports, `IANA time zone [${selected.timeZone}]: `, 64);
        if (zoneText === undefined) continue;
        const zone = validZone(zoneText === "" ? selected.timeZone : zoneText);
        const dueAt = zone === null ? null : parseWhen(when, zone);
        if (zone === null || dueAt === null) { menuLine(ports, "Invalid time or zone. Nothing changed."); continue; }
        const confirm = await pickMenu(ports, TIMEOUT(), `Reschedule ${selected.id} (${selected.label}) from ${new Date(selected.dueAt).toISOString()} to ${new Date(dueAt).toISOString()} in ${zone}?`, [
          { id: "back", label: "Keep old time", help: "Change nothing." }, { id: "save", label: "Save new time", help: "Pending status is kept; claim history is cleared." },
        ]);
        if (confirm !== "save") continue;
        menuLine(ports, store.reschedule(selected.id, dueAt, zone) ? `Reminder ${selected.id} rescheduled.` : "Reminder could not be rescheduled; nothing changed.");
      } else if (choice === "enable") {
        const enabled = !config.enabled;
        if (enabled) {
          const confirm = await pickMenu(ports, TIMEOUT(), "Allow due reminders to appear once as private terminal text while Jarvis runs? They never open a hosted connection or play audio. Quiet hours still defer delivery.", [
            { id: "back", label: "Cancel", help: "Keep notifications off." }, { id: "enable", label: "Enable notification consent", help: "Separate opt-in; revoke by disabling here." },
          ]);
          if (confirm !== "enable") continue;
        }
        if (!(await writeReminderConfig(location.file, { ...config, enabled }))) menuLine(ports, "Reminder settings could not be saved. Nothing changed.");
        else menuLine(ports, enabled ? "Reminder notifications enabled." : "Reminder notifications disabled.");
      } else if (choice === "quiet") {
        const start = await readLine(ports, `Quiet start HH:MM [${config.quietStart}]: `, 5);
        if (start === undefined) continue;
        const end = await readLine(ports, `Quiet end HH:MM [${config.quietEnd}]: `, 5);
        if (end === undefined) continue;
        const quietStart = start === "" ? config.quietStart : start;
        const quietEnd = end === "" ? config.quietEnd : end;
        if (parseClock(quietStart) === null || parseClock(quietEnd) === null) { menuLine(ports, "Use HH:MM for both quiet times. Nothing changed."); continue; }
        if (!(await writeReminderConfig(location.file, { ...config, quietStart, quietEnd }))) menuLine(ports, "Quiet hours could not be saved. Nothing changed.");
        else menuLine(ports, `Quiet hours saved: ${quietStart}-${quietEnd}.`);
      }
    }
  } catch {
    menuLine(ports, "Reminders failed safely. Stored reminders and claims were not reset.");
    return 1;
  } finally { store?.close(); }
  menuLine(ports, "Reminders closed. Pending reminders remain stored for the running owner.");
  return 0;
}

function parseWhen(text: string, zone: string): number | null {
  const relative = /^in\s+(\d{1,5})\s+seconds?$/iu.exec(text.trim());
  if (relative !== null) {
    const seconds = Number(relative[1]);
    return Number.isFinite(seconds) && seconds >= 0 ? Date.now() + seconds * 1000 : null;
  }
  return zonedDateTimeToEpoch(zone, text);
}

function showList(ports: CliPorts, reminders: readonly ReminderRecord[], total: number): void {
  if (reminders.length === 0) { menuLine(ports, "No reminders are stored."); return; }
  for (const reminder of reminders.slice(0, 16)) {
    const status = reminder.status === "claimed" ? "claimed (not delivered)" : reminder.status;
    menuLine(ports, `${reminder.id} · ${status} · ${new Date(reminder.dueAt).toISOString()} (${reminder.timeZone}) · ${terminalSafe(reminder.label)}`);
  }
  if (total > 16) menuLine(ports, `${String(total - 16)} more stored; cancel by newer ID or inspect the SQLite profile record.`);
}

async function chooseReminder(ports: CliPorts, reminders: readonly ReminderRecord[], title: string): Promise<ReminderRecord | undefined> {
  if (reminders.length === 0) { menuLine(ports, "No matching reminders."); return undefined; }
  const shown = reminders.slice(0, 8);
  const choice = await pickMenu(ports, TIMEOUT(), title, [
    ...shown.map((reminder) => ({ id: reminder.id, label: `${reminder.label} · ${new Date(reminder.dueAt).toISOString()} · ${reminder.status}`, help: reminder.id })),
    { id: "back", label: "Back", help: "Select nothing." },
  ]);
  return shown.find((reminder) => reminder.id === choice);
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
