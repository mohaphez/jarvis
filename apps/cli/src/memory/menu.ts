import { randomUUID } from "node:crypto";

import { isCalendarDayRequest } from "@jarvis/configuration";
import { isMemoryId } from "@jarvis/configuration/files";
import { MEMORY_LIMITS, type MemoryQuery, type MemoryVault } from "@jarvis/memory";

import { menuLine } from "../menu-view.js";
import type { CliPorts } from "../ports.js";
import { locateProfile, readProfile, whileOwned } from "../profile-access.js";
import { memoryData, MEMORY_REFUSAL, provenanceLines, reviewMemory } from "./review.js";
import { MemoryVisit } from "./visit.js";

const NOTICE = "Memory access is off. Enable local access for this visit only to type, find, inspect, correct or forget reviewed summaries. Only text you explicitly review is saved, with an opaque local visit ID and its timestamp. Typed notes are marked as a session source, not a recording or lesson. Records are plaintext Markdown beside your private profile in <profile>.memory/, readable by your OS user and anyone with access to that account or its backups. Jarvis does not encrypt them. Synced folders, external editors and backups may retain copies. Terminal scrollback and screen capture may keep anything displayed; Jarvis cannot erase them. Closing this visit ends access and keeps stored records. There is no recording, lesson, provider sharing, automatic saving or automatic retrieval.";

export async function memoryCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "help" || args[0] === "--help" || args[0] === "-h")) {
    menuLine(ports, "Usage: jarvis memory. No text, IDs, queries or options belong in arguments. Open Home > Memory or Settings > Access and permissions > Memory. A private terminal, exclusive profile ownership and freshly verified unlocked desktop are required. No voice model or provider key is needed.");
    menuLine(ports, NOTICE);
    return 0;
  }
  if (args.length !== 0) {
    ports.stderr.line("jarvis memory takes no text, ID, query or option arguments. Use jarvis memory help.");
    return 2;
  }
  if (!ports.stdout.privateTerminal || !ports.stderr.available || !ports.stdin().interactive) {
    ports.stderr.line("Memory needs private terminal input and safe terminal output. Open a local terminal and run jarvis memory. Pipes and files cannot display memory.");
    return ports.stdout.available && ports.stderr.available ? 1 : 4;
  }
  const visit = new MemoryVisit(ports);
  try {
    menuLine(ports, NOTICE);
    const enabled = await visit.pick("Memory | Access off", [
      { id: "back", label: "Back", help: "Leave access off. No memory is opened." },
      { id: "enable", label: "Enable local access for this visit only", help: NOTICE },
    ]);
    if (enabled !== "enable" || visit.signal.aborted) return 0;
    const location = await locateProfile(ports.environment);
    if (!location.ok) { menuLine(ports, location.message); return 1; }
    const result = await whileOwned(location, async (ownership) => {
      try {
        const profile = await readProfile(location.file);
        if (!profile.ok) { menuLine(ports, profile.message); return 1; }
        if (visit.signal.aborted) return 1;
        if (!(await visit.verify())) return 1;
        const vault = await visit.open(ownership, location.file);
        if (vault === undefined) return 1;
        await memoryMenu(ports, visit, vault);
        return 0;
      } finally {
        await visit.close();
      }
    });
    if (typeof result === "number") return result;
    menuLine(ports, `${result.message} Close the other Jarvis owner or memory visit for this profile, then open a fresh visit.`);
    return 1;
  } catch {
    menuLine(ports, "Memory is unavailable. Check your private profile, owner-only vault permissions, local graphical session and Linux gjs helper. Start a fresh visit after resolving the problem; no operation was retried.");
    return 1;
  } finally {
    await visit.close();
    menuLine(ports, "Memory access ended. Stored records remain unless a reviewed forget completed. Terminal scrollback and backups are unchanged.");
  }
}

async function memoryMenu(ports: CliPorts, visit: MemoryVisit, vault: MemoryVault): Promise<void> {
  const source = `memory-${randomUUID()}`;
  const reviewer = { review: (view: Parameters<typeof reviewMemory>[1], signal: AbortSignal) => reviewMemory(visit, view, signal) };
  const say = (text: string): void => { menuLine(ports, text); };
  const summary = (): Promise<string | null> => visit.entry(
    `Type one summary, hidden, at most ${String(MEMORY_LIMITS.maxTextBytes)} UTF-8 bytes. Enter finishes; empty goes back. Ctrl-C/D ends access. Controls and multiline paste are refused:`, MEMORY_LIMITS.maxTextBytes);

  async function inspect(id: string): Promise<void> {
    if (!(await visit.display(async () => {
      const result = await vault.inspect(visit, id);
      if (!result.ok) { say(MEMORY_REFUSAL[result.reason]); return null; }
      const { record } = result;
      return `\nMemory | Deliberately selected record\nID: ${record.id}\nRevision: ${String(record.revision)}\n${provenanceLines(record.provenance)}\nCreated: ${new Date(record.createdAt).toISOString()}\nReviewed: ${new Date(record.reviewedAt).toISOString()}\nBEGIN UNTRUSTED TEXT (JSON quoted; escapes preserve whitespace)\n${memoryData(record.text)}\nEND UNTRUSTED TEXT\n`;
    }))) return;
    const choice = await visit.pick("Selected memory", [
      { id: "back", label: "Back", help: "Keep the record unchanged." },
      { id: "correct", label: "Correct after exact review", help: "Type replacement text privately, then review the current and proposed text." },
      { id: "forget", label: "Forget after exact review", help: "Remove this local Markdown record after review. Backups and scrollback remain." },
    ]);
    if (visit.isPrivate()) return;
    if (choice === "correct") {
      const text = await summary();
      if (text === null || text === "") return;
      const changed = await vault.correct(visit, id, text, reviewer);
      say(changed.ok ? "Correction saved. Use Recent or find again to inspect the current record." : MEMORY_REFUSAL[changed.reason]);
    } else if (choice === "forget") {
      const changed = await vault.forget(visit, id, reviewer);
      say(changed.ok ? "Local record forgotten. Backups, external copies and terminal scrollback are unchanged." : MEMORY_REFUSAL[changed.reason]);
    }
  }

  async function find(query: MemoryQuery): Promise<void> {
    let ids: readonly string[] = [];
    if (!(await visit.display(async () => {
      const found = await vault.recall(visit, query);
      if (!found.ok) { say(MEMORY_REFUSAL[found.reason]); return null; }
      ids = found.hits.map((record) => record.id);
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const list = found.hits.map((record) => `ID: ${record.id}\nSource time: ${new Date(record.provenance.sourceAt).toISOString()}`).join("\n");
      return `\nMemory | ${found.status === "none" ? "No match" : found.status === "ambiguous" ? "Ambiguous: choose an exact ID" : found.status === "match" ? "One match: select deliberately" : "Recent records"}\n${list}\nUnreadable records: ${String(found.unreadable)}\n${found.more ? "More results exist. Narrow by topic or source day to find older records." : "End of these results."}\nSource-day searches use your local time zone: ${zone}. Dates above are UTC.\nNo summary text is shown in this list.\n`;
    }))) return;
    if (ids.length === 0) return;
    const id = await visit.entry("Type the full exact ID from this list to inspect, or Enter for Back. Hidden:", 32);
    if (id === null || id === "") return;
    if (!ids.includes(id)) { say("ID refused. No listed record was selected. Find again to make a fresh selection."); return; }
    await inspect(id);
  }

  while (!visit.isPrivate()) {
    const choice = await visit.pick("Memory | Local access for this visit", [
      { id: "back", label: "Back: end memory access", help: "Keep records and end this visit's access." },
      { id: "save", label: "Type a summary to review", help: "Hidden entry followed by exact review. Nothing is captured automatically." },
      { id: "recent", label: "Recent record IDs and source dates", help: "Bounded list without summary text. Find by topic or source day for older records." },
      { id: "topic", label: "Find by topic", help: "Type a private topic. Ambiguous matches require exact ID selection." },
      { id: "day", label: "Find by local source day", help: "Use today, yesterday or YYYY-MM-DD in your system time zone." },
      { id: "inspect", label: "Inspect an exact known ID", help: "For an older known record. Invalid or missing IDs disclose no earlier text." },
    ]);
    if (choice === undefined || choice === "back" || visit.isPrivate()) return;
    if (choice === "save") {
      const text = await summary();
      if (text === null || text === "") continue;
      const result = await vault.save(visit, { text, provenance: { kind: "session", source, sourceAt: visit.startedAt } }, reviewer);
      say(result.ok ? "Summary saved after review. Use Recent to inspect it." : MEMORY_REFUSAL[result.reason]);
    } else if (choice === "recent") await find({});
    else if (choice === "topic") {
      const topic = await visit.entry(`Topic, hidden, at most ${String(MEMORY_LIMITS.maxQueryChars)} characters. Empty goes back:`, MEMORY_LIMITS.maxQueryChars * 4);
      if (topic !== null && topic !== "") await find({ topic });
    } else if (choice === "day") {
      const day = await visit.entry("Source day, hidden: today, yesterday or YYYY-MM-DD. Empty goes back:", 10);
      if (day === null || day === "") continue;
      if (!isCalendarDayRequest(day)) { say(MEMORY_REFUSAL.invalid); continue; }
      await find({ day, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } else if (choice === "inspect") {
      const id = await visit.entry("Full exact memory ID, hidden. Empty goes back:", 32);
      if (id === null || id === "") continue;
      if (!isMemoryId(id)) { say(MEMORY_REFUSAL.invalid); continue; }
      await inspect(id);
    }
  }
}
