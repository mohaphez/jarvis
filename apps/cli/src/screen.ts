import type { ProviderSelection } from "@jarvis/configuration";
import type { ConversationEvent } from "@jarvis/conversation";
import type { Speaker } from "@jarvis/core";

import { FAULT_TEXT, REFUSAL_TEXT } from "./copy.js";
import { type DirectWrite, type TerminalOutput, terminalSafe } from "./output.js";
import { endLines, routeLabel } from "./render.js";

const WAITING_TEXT = "Still waiting for a reply…";
const SPEAKER_LABEL: Readonly<Record<Speaker, string>> = { user: "You: ", assistant: "Jarvis: " };
/** Move to the previous line and clear it: removes a waiting notice that is still the last line. */
const ERASE_PREVIOUS_LINE = "\u001b[1A\u001b[2K";
/** Lines held back while a question waits for its typed answer. */
const MAX_HELD_LINES = 16;

export type CheckInCue = "terminal-bell" | "local-hands-free";

/**
 * The running Jarvis terminal. Writes go to the bounded, nonblocking output only.
 *
 * Conversation text is shown only when standard output is a terminal, and only as it
 * arrives; it is never written to a file, a pipe or a log, and nothing keeps it after it was
 * written. Provider text is made terminal-safe first.
 */
export class Screen {
  readonly #out: TerminalOutput;
  readonly #voice: ProviderSelection;
  readonly #checkInCue: CheckInCue;
  readonly #manualReady: () => boolean;
  /** The speaker whose transcript line is open (no newline yet). */
  #speaker: Speaker | null = null;
  /** A question is on screen without its newline; other lines wait until it is answered. */
  #question: { readonly prompt: string; readonly direct: boolean; visible: boolean } | undefined;
  readonly #held: string[] = [];
  /** The waiting notice is the last line on screen. */
  #notice = false;

  constructor(out: TerminalOutput, voice: ProviderSelection, checkInCue: CheckInCue, manualReady: () => boolean = () => true) {
    this.#out = out;
    this.#voice = voice;
    this.#checkInCue = checkInCue;
    this.#manualReady = manualReady;
  }

  line(text: string): void {
    if (this.#question !== undefined) {
      if (this.#held.length >= MAX_HELD_LINES) {
        this.#held.shift();
      }
      this.#held.push(text);
      return;
    }
    this.#breakLine();
    this.#out.line(text);
    this.#notice = false;
  }

  lines(texts: readonly string[]): void {
    for (const text of texts) {
      this.line(text);
    }
  }

  /**
   * Private job text: one direct attempt now, never held for a question and never queued
   * for retry. Refused while a question is on screen.
   */
  showPrivate(texts: readonly string[], prompt?: string): DirectWrite {
    if (this.#question !== undefined) {
      return "refused";
    }
    const outcome = this.#out.writeNow(`${this.#speaker === null ? "" : "\n"}${texts.join("\n")}\n${prompt ?? ""}`);
    if (outcome === "written" && prompt !== undefined) {
      this.#question = { prompt, direct: true, visible: true };
    }
    if (outcome !== "refused") {
      this.#speaker = null;
      this.#notice = false;
    }
    return outcome;
  }

  /** Wait at most `ms` for ordinary queued lines to reach the terminal. */
  drained(ms: number): Promise<boolean> {
    return this.#out.drain(ms);
  }

  /** A question whose answer is typed on the same line. */
  prompt(text: string): void {
    this.#breakLine();
    this.#question = { prompt: text, direct: false, visible: true };
    this.#out.write(text);
    this.#notice = false;
  }

  /** Show a local read immediately. Restore only this question after a fresh input barrier. */
  showReadOnly(texts: readonly string[]): () => boolean {
    const question = this.#question;
    if (question === undefined) {
      this.lines(texts);
      return () => false;
    }
    if (question.visible) {
      this.#out.line();
      question.visible = false;
    }
    for (const text of texts) {
      this.#out.line(text);
    }
    this.#notice = false;
    return () => {
      if (this.#question === question && !question.visible) {
        if (question.direct) {
          question.visible = this.#out.writeNow(question.prompt) === "written";
        } else {
          this.#out.write(question.prompt);
          question.visible = true;
        }
      }
      return this.#question === question && question.visible;
    };
  }

  /** The typed answer ended the question (the terminal echoed its newline): `reply`, then held lines. */
  answered(reply: string): void {
    this.#endQuestion(reply);
  }

  /** The question was withdrawn without an answer: end its line, `reply`, then held lines. */
  withdrawn(reply: string): void {
    if (this.#question?.visible === true) {
      this.#out.line();
    }
    this.#endQuestion(reply);
  }

  show(event: ConversationEvent): void {
    switch (event.type) {
      case "transcript":
        this.#transcript(event.speaker, event.text);
        return;
      case "waiting":
        if (event.waiting) {
          this.line(WAITING_TEXT);
          this.#notice = this.#question === undefined;
        } else {
          this.#clearNotice();
        }
        return;
      case "state":
        this.#state(event);
        return;
      case "ended":
        this.lines(endLines(event));
        return;
      case "control":
        this.line(event.control === "sleep" ? "Heard “sleep”." : "Heard “stop talking”.");
        return;
      case "fault":
        this.line(FAULT_TEXT[event.source]);
        return;
      case "activity":
        return;
      case "check-in":
        if (this.#checkInCue === "terminal-bell" && this.#out.interactive) {
          this.#out.write("\u0007");
        }
        this.line("Do you want to keep talking? Say yes to continue or no to disconnect.");
        return;
    }
  }

  #state(event: Extract<ConversationEvent, { type: "state" }>): void {
    switch (event.state) {
      case "connecting":
        this.line(`${event.reason === "wake" ? "Heard “Hey Jarvis”. " : ""}Connecting to ${routeLabel(this.#voice)}…`);
        return;
      case "active":
        this.line("Connected. Talk now. Say “sleep” to end, or “stop talking” to interrupt.");
        return;
      case "standby":
        this.line("Standby is warming up. Wait for the ready tone.");
        return;
      case "muted":
        this.line("Microphone muted. Type unmute to turn it back on.");
        return;
      case "disarmed":
        if (event.reason === "usage_exhausted") {
          this.line(REFUSAL_TEXT.usage_exhausted);
          return;
        }
        if (event.reason === "unmute") {
          this.line(this.#manualReady()
            ? "Unmuted. The microphone opens when a conversation starts. Press Enter to talk."
            : "Unmuted. The microphone opens when a conversation starts.");
        } else if (this.#manualReady()) {
          this.line("Ready. Press Enter to talk.");
        }
        return;
      case "revoking":
        return;
    }
  }

  wakeReady(): void {
    this.line("Standby ready. Say “Hey Jarvis”.");
  }

  wakeReleased(): void {
    this.line("Standby is off because your one-use wake permission ended. Type standby to choose wake permission again, or press Enter for a manual conversation.");
  }

  #transcript(speaker: Speaker, text: string): void {
    if (!this.#out.interactive) {
      return;
    }
    if (this.#speaker !== speaker) {
      this.#breakLine();
      this.#out.write(SPEAKER_LABEL[speaker]);
      this.#speaker = speaker;
    }
    this.#out.write(terminalSafe(text));
    this.#notice = false;
  }

  #clearNotice(): void {
    if (this.#notice && this.#out.interactive) {
      this.#out.write(ERASE_PREVIOUS_LINE);
    }
    this.#notice = false;
  }

  #endQuestion(reply: string): void {
    this.#question = undefined;
    this.lines([reply, ...this.#held.splice(0)]);
  }

  #breakLine(): void {
    if (this.#speaker !== null) {
      this.#out.line();
      this.#speaker = null;
    }
  }
}
