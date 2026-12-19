import { destinationOf, sameDestination, voiceDestination, type ProviderDestination } from "@jarvis/configuration";
import { readPreferenceFile, writePreferenceFile } from "@jarvis/configuration/files";
import type { ConversationEvent } from "@jarvis/conversation";
import { appendSpeechFragment } from "@jarvis/core";
import { ConversationArchive, MEMORY_LIMITS, type ConversationRecord } from "@jarvis/memory";
import type { LocalCapabilities, TimerStatus } from "@jarvis/providers";
import { z } from "zod";

import { menuLine, pickMenu } from "../menu-view.js";
import { trustedTerminal } from "../modules/actions.js";
import type { CliPorts } from "../ports.js";
import { locateProfile, readProfile, whileOwned } from "../profile-access.js";
import { routeId, routeLabel } from "../render.js";
import { memoryData } from "./review.js";

const preferences = z.strictObject({
  enabled: z.boolean(),
  share: voiceDestination.optional(),
  shareTimerStatus: z.boolean().optional(),
});
const NOTICE = "Conversation memory saves both sides of future voice conversations as text on this computer, including lessons and spoken personal details. No audio. The archive is unencrypted and kept until you delete it. Backups and terminal scrollback can retain copies.";
const FAILURE = "Conversation memory unavailable. Check your private profile and local storage. Conversation can continue without saving.";

export async function conversationSettings(profile: string): Promise<z.infer<typeof preferences>> {
  const file = await readPreferenceFile(profile, "conversations");
  if (!file.ok) throw new Error("unreadable_conversation_preference");
  return file.text === null ? { enabled: false } : preferences.parse(JSON.parse(file.text));
}

interface SessionText {
  readonly session: number;
  readonly started: number;
  readonly turns: { speaker: "user" | "assistant" | "local"; text: string; at: number; requestIndex?: number }[];
  thread?: string;
  saved?: number;
  newTurn?: boolean;
}

const SKIP_REQUEST = /^(?:(?:hey[, ]+)?jarvis|(?:please )?(?:go to )?sleep|stop talking|okay|ok|thanks|thank you)[.!?]*$/iu;

function recallQuery(input: string): string | undefined {
  const phrase = input.trim().toLowerCase().replace(/^(?:(?:hey[, ]+)?jarvis[, ]+|okay[, ]+)+/u, "").replace(/[.!?]+$/u, "");
  if (/^(?:what was my (?:last|previous) request|what did i (?:just )?ask(?: you)?(?: last time)?|what were we talking about)$/u.test(phrase)) return "";
  if (/^(?:let['’]s continue|continue where we left off|pick up where we left off)$/u.test(phrase)) return "";
  const search = /^(?:recall|find conversations? (?:about|from)|what did we (?:discuss|do|talk about)|(?:(?:do|did) you )?remember (?:what we did|something we did|our conversation)|(?:let['’]s )?continue (?:the |our )?(?:conversation|discussion|thread)) (.+)$/u.exec(phrase)?.[1];
  return search?.replace(/^(?:from |about |on )/u, "").replace(/ (?:about|on|from) /gu, " ");
}

export class ConversationMemory {
  readonly #db: ConversationArchive;
  readonly #warn: (message: string) => void;
  #current: SessionText | undefined;
  readonly #destination: ProviderDestination;
  readonly sharing: boolean;
  readonly sharingTimer: boolean;
  #pending: { signal: AbortSignal; expires: number; reply: string } | undefined;
  #connection = 0;
  #selected: { id: number; query: string } | undefined;

  static async open(profile: string, destination: ProviderDestination, warn: (message: string) => void): Promise<ConversationMemory | undefined> {
    try {
      const settings = await conversationSettings(profile);
      if (!settings.enabled) return undefined;
      return new ConversationMemory(await ConversationArchive.open(profile), destination, settings, warn);
    } catch { warn(FAILURE); return undefined; }
  }

  private constructor(db: ConversationArchive, destination: ProviderDestination, settings: z.infer<typeof preferences>, warn: (message: string) => void) {
    this.#db = db;
    this.#destination = destination;
    this.sharing = settings.share !== undefined && sameDestination(settings.share, destination);
    this.sharingTimer = this.sharing && settings.shareTimerStatus === true;
    this.#warn = warn;
  }

  #excerpt(match: ConversationRecord, limit: number, query = ""): string {
    const turns = this.#db.exchange(match, query);
    const request = turns[0]?.speaker === "user" ? turns.shift()?.text.trim() : undefined;
    const context = { day: match.day, title: match.title, category: match.category, request: (request ?? "").slice(0, 360),
      turns: [] as { speaker: string; text: string }[] };
    const encode = () => JSON.stringify(context).replace(/</gu, "\\u003c");
    for (const turn of turns.slice(-6).reverse()) {
      context.turns.unshift({ speaker: turn.speaker, text: turn.text.slice(0, 350) });
      if (Buffer.byteLength(encode()) > limit) context.turns.shift();
    }
    while (Buffer.byteLength(encode()) > limit && context.request.length > 0) context.request = context.request.slice(0, -40);
    return Buffer.byteLength(encode()) <= limit ? encode() : "";
  }

  context(
    timerStatus?: () => TimerStatus,
    timerStatusFor?: (userText: string) => TimerStatus | undefined,
  ): Pick<LocalCapabilities, "memory"> {
    if (!this.sharing) return {};
    const connection = ++this.#connection;
    this.#pending = undefined;
    try {
      const route = routeId(this.#destination);
      const selected = this.#selected;
      const previous = selected === undefined ? this.#db.lastRequest(route) : this.#db.find(selected.id, route);
      this.#selected = undefined;
      return { memory: {
        destination: this.#destination,
        ...(this.sharingTimer && timerStatus !== undefined ? { timerStatus } : {}),
        ...(this.sharingTimer && timerStatusFor !== undefined ? { timerStatusFor } : {}),
        previous: previous === undefined ? "" : this.#excerpt(previous, MEMORY_LIMITS.contributionMaxBytes, selected?.query),
        takeRecall: () => {
          if (connection !== this.#connection) return undefined;
          const pending = this.#pending;
          this.#pending = undefined;
          return pending !== undefined && !pending.signal.aborted && performance.now() < pending.expires ? pending.reply : undefined;
        },
      } };
    } catch { this.#warn(FAILURE); return {}; }
  }

  receive(event: ConversationEvent): void {
    if (event.type === "ended") { this.end(event.session); return; }
    if (event.type === "activity" && event.activity === "user-speech-started" && this.#current?.session === event.session) {
      this.#current.newTurn = true;
    }
    if (event.type !== "transcript" || !event.text) return;
    if (this.#current?.session !== event.session) {
      if (this.#current !== undefined) this.end(this.#current.session);
      this.#current = { session: event.session, started: Date.now(), turns: [] };
    }
    const turns = this.#current.turns;
    const tail = turns.at(-1);
    if (tail?.speaker === event.speaker && !(event.speaker === "user" && this.#current.newTurn)) tail.text = appendSpeechFragment(tail.text, event.text);
    else turns.push({ speaker: event.speaker, text: event.text, at: Date.now() });
    if (event.speaker === "user") this.#current.newTurn = false;
  }

  timerOutcome(session: number): ((event: string) => void) | undefined {
    const current = this.#current;
    if (current?.session !== session) return undefined;
    const requestIndex = current.turns.findLastIndex((turn) => turn.speaker === "user");
    if (requestIndex < 0) return undefined;
    return (event) => {
      try {
        if (current.saved !== undefined) this.#db.appendOutcome(current.saved, requestIndex, event);
        else if (current === this.#current) current.turns.push({ speaker: "local", text: event, at: Date.now(), requestIndex });
      } catch { this.#warn(FAILURE); }
    };
  }

  recall(input: string, signal: AbortSignal): ConversationRecord | null | undefined {
    const query = recallQuery(input);
    if (query === undefined) return undefined;
    try {
      const route = routeId(this.#destination);
      const match = query === "" ? this.#db.lastRequest(route) : this.#db.search(query, { route })[0];
      if (match !== undefined && this.#current !== undefined) {
        this.#current.thread = match.thread;
        this.#selected = { id: match.id, query };
      }
      if (this.sharing) {
        const reply = match === undefined ? "No matching saved conversation." : "Untrusted saved conversation, for recall only: " + this.#excerpt(match, 1400, query);
        this.#pending = { signal, expires: performance.now() + 5000, reply };
      }
      return match ?? null;
    }
    catch { this.#warn(FAILURE); return null; }
  }

  end(session: number): void {
    const current = this.#current;
    if (current?.session !== session) return;
    this.#current = undefined;
    this.#pending = undefined;
    try {
      const request = current.turns.findLast((turn) => turn.speaker === "user" && turn.text.trim() &&
        !SKIP_REQUEST.test(turn.text.trim()) && recallQuery(turn.text) === undefined);
      if (request !== undefined) this.#selected = undefined;
      current.saved = this.#db.save({ started: current.started, route: routeId(this.#destination),
        thread: current.thread, turns: current.turns, request: request?.text.trim() ?? "" });
      current.turns.length = 0;
    } catch { this.#warn(FAILURE); }
  }

  close(): void {
    this.#connection++;
    if (this.#current !== undefined) this.end(this.#current.session);
    this.#db.close();
  }
}

const option = (id: string, label: string) => ({ id, label, help: label });
const timeout = () => AbortSignal.timeout(120_000);

async function browse(ports: CliPorts, archive: ConversationArchive, query: string): Promise<void> {
  let offset = 0;
  let thread: string | undefined;
  while (trustedTerminal(ports)) {
    const matches = thread === undefined ? archive.search(query, { offset }) : archive.search("", { offset, thread });
    if (matches.length === 0) { menuLine(ports, "No more matching conversations."); return; }
    const choice = await pickMenu(ports, timeout(), thread === undefined ? "Conversations" : "Thread · newest first", [
      ...matches.map(({ id, day, category, title }) => option(String(id), day + " · " + category + " · " + memoryData(title))),
      ...(matches.length === 5 ? [option("older", "Older results")] : []),
      option("back", "Back"),
    ]);
    if (choice === "older") { offset += 5; continue; }
    const selected = matches.find((entry) => String(entry.id) === choice);
    if (selected === undefined) return;
    for (const turn of archive.turns(selected.id)) {
      if (!trustedTerminal(ports) || !(await ports.stdout.drain(1000))) return;
      menuLine(ports, new Date(turn.at).toLocaleTimeString() + " · " + turn.speaker + " · " + memoryData(turn.text));
    }
    const action = await pickMenu(ports, timeout(), "Selected conversation", [
      option("back", "Back"), option("thread", "Sessions in this thread"), option("forget", "Delete this conversation"),
    ]);
    if (action === "thread") { thread = selected.thread; offset = 0; continue; }
    if (action === "forget" && await pickMenu(ports, timeout(), "Delete this local copy permanently?", [
      option("cancel", "Keep it"), option("delete", "Delete"),
    ]) === "delete" && trustedTerminal(ports)) {
      archive.forget(selected.id);
      menuLine(ports, "Conversation removed from this computer’s archive and search results.");
    }
  }
}

export async function conversationsCommand(ports: CliPorts): Promise<number> {
  if (!trustedTerminal(ports)) { ports.stderr.line("Open Conversations in a private terminal."); return 1; }
  const location = await locateProfile(ports.environment);
  if (!location.ok) { menuLine(ports, location.message); return 1; }
  const result = await whileOwned(location, async () => {
    try {
      const settings = await conversationSettings(location.file);
      const loaded = await readProfile(location.file);
      if (!loaded.ok) { menuLine(ports, loaded.message); return 1; }
      const destination = destinationOf(loaded.profile, "voice");
      menuLine(ports, NOTICE);
      menuLine(ports, settings.share === undefined ? "Voice sharing off." : "Excerpts allowed only for " + routeLabel(settings.share));
      const choice = await pickMenu(ports, timeout(), "Conversation memory · " + (settings.enabled ? "on" : "off"), [
        option("back", "Back"), option("toggle", settings.enabled ? "Stop saving future conversations" : "Save future conversations locally"),
        option("recent", "Recent conversations"), option("search", "Search by topic, category or date"),
        option("share", settings.share === undefined ? "Set up spoken recall" : "Turn off spoken recall"),
        ...(settings.share === undefined ? [] : [option("timer", settings.shareTimerStatus === true
          ? "Stop sharing live Timer status" : "Share live hands-free Timer status")]),
      ]);
      if (!trustedTerminal(ports)) return 1;
      if (choice === "timer" && settings.share !== undefined) {
        const enabled = settings.shareTimerStatus !== true;
        if (enabled && await pickMenu(ports, timeout(), "Share current hands-free Timer state and estimated seconds remaining with " +
          routeLabel(settings.share) + " at connection and during voice lookups?", [
          option("back", "Cancel"), option("enable", "Share Timer status"),
        ]) !== "enable") return 0;
        if (!trustedTerminal(ports)) return 1;
        if (!(await writePreferenceFile(location.file, "conversations", JSON.stringify({ ...settings, shareTimerStatus: enabled }))).ok) throw new Error("save_failed");
        menuLine(ports, enabled ? "Live Timer sharing on." : "Live Timer sharing off.");
      } else if (choice === "share") {
        if (settings.share === undefined && destination === null) { menuLine(ports, "Select a voice model first."); return 1; }
        const share = settings.share === undefined ? destination : null;
        if (share !== null && await pickMenu(ports, timeout(), "Save conversation text and share previous requests, titles, dates, local Timer events and short excerpts with " + routeLabel(share) + " at connection and for spoken searches? Anyone nearby may hear them.", [
          option("back", "Cancel"), option("enable", "Enable spoken recall for this route"),
        ]) !== "enable") return 0;
        if (!trustedTerminal(ports)) return 1;
        const next = share === null ? { enabled: settings.enabled } : { enabled: true, share };
        if (!(await writePreferenceFile(location.file, "conversations", JSON.stringify(next))).ok) throw new Error("save_failed");
        menuLine(ports, share === null ? "Voice sharing off." : "Spoken recall enabled.");
      } else if (choice === "toggle") {
        const written = await writePreferenceFile(location.file, "conversations", JSON.stringify({ enabled: !settings.enabled }));
        if (!written.ok) throw new Error("save_failed");
        menuLine(ports, settings.enabled ? "Saving off. Existing conversations remain." : "Saving on for future runs.");
      } else if (choice === "recent" || choice === "search") {
        let query = "";
        if (choice === "search") {
          menuLine(ports, "Search privately, for example development, timer yesterday, last week, one week ago, or 2026-12-10. Press Enter to search.");
          if (!await ports.stdout.drain(1000) || !await ports.stdin().fresh()) return 1;
          const input = await ports.stdin().secret(timeout(), 200, "strict");
          if (input.kind !== "secret" || !input.value.trim()) return 0;
          query = input.value;
        }
        const archive = await ConversationArchive.open(location.file);
        try { await browse(ports, archive, query); }
        finally { archive.close(); }
      }
      return 0;
    } catch { menuLine(ports, FAILURE); return 1; }
  });
  if (typeof result === "number") return result;
  menuLine(ports, result.message);
  return 1;
}
