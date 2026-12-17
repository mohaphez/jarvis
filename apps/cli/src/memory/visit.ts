import { MemoryVault, type MemoryScope } from "@jarvis/memory";
import type { ProfileOwnership } from "@jarvis/security";

import { DesktopJobs } from "../desktop-jobs.js";
import { pickMenu, type MenuItem } from "../menu-view.js";
import type { CliPorts } from "../ports.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const QUESTION_MS = 300_000;
const DRAIN_MS = 250;

/** One local visit. Withdrawal is final; cleanup finishes before the profile is released. */
export class MemoryVisit implements MemoryScope {
  readonly #ports: CliPorts;
  readonly #abort = new AbortController();
  readonly signal: AbortSignal = this.#abort.signal;
  readonly startedAt = Date.now();
  #desktop: DesktopJobs | undefined;
  #unsubscribe: (() => void) | undefined;
  #idle: (() => void) | undefined;
  #vault: MemoryVault | undefined;
  #verified = false;
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(ports: CliPorts) {
    this.#ports = ports;
    for (const signal of SIGNALS) process.on(signal, this.stop);
    this.#watchInput();
    this.#timer = setInterval(() => {
      if (!this.#terminal() || (this.#verified && !this.#available())) this.stop();
    }, 50);
  }

  readonly stop = (): void => {
    this.#abort.abort();
    this.#ports.stdin().close();
  };

  isPrivate(): boolean {
    const allowed = !this.signal.aborted && this.#terminal() && this.#verified && this.#available();
    if (!allowed && this.#verified) this.stop();
    return !allowed;
  }

  async verify(): Promise<boolean> {
    const observe = this.#ports.desktopLock;
    if (observe === undefined) {
      this.#ports.stdout.line("Private memory needs a supported local graphical session and the Linux gjs lock helper. Check your desktop setup, then open a fresh visit. There is no override.");
      return false;
    }
    if (this.signal.aborted) return false;
    const observer = observe();
    try {
      this.#desktop = new DesktopJobs(observer, () => this.#terminal());
    } catch (error) {
      await observer.close();
      throw error;
    }
    this.#unsubscribe = this.#desktop.subscribe(() => {
      if (this.#verified && !this.#available()) this.stop();
    });
    while (!this.#ended()) {
      if (this.#available()) {
        this.#verified = true;
        return true;
      }
      this.#ports.stdout.line("Memory is locked. Lock then unlock this graphical desktop once while this visit stays open. Choose Check again after unlocking. No memory has been opened. If observation is unsupported, leave and check your local graphical session and Linux gjs helper, then start a new visit. There is no override.");
      if (await this.pick("Verify desktop", [
        { id: "back", label: "Back", help: "Leave without opening memory." },
        { id: "check", label: "Check again", help: "Check the observer's current verified sample." },
      ]) !== "check") return false;
    }
    return false;
  }

  async open(ownership: ProfileOwnership, profilePath: string): Promise<MemoryVault | undefined> {
    if (this.isPrivate()) return undefined;
    this.#vault = await MemoryVault.open({ ownership, profilePath, optedIn: true });
    return this.isPrivate() ? undefined : this.#vault;
  }

  async pick(title: string, items: readonly MenuItem[]): Promise<string | undefined> {
    if (!(await this.#ports.stdout.drain(DRAIN_MS)) || !this.#terminal()) {
      this.stop();
      return undefined;
    }
    this.#idle?.();
    const timeout = setTimeout(this.stop, QUESTION_MS);
    try {
      const choice = await pickMenu(this.#ports, this.signal, title, items);
      if (this.#ports.stdin().closed) this.stop();
      return this.signal.aborted || (this.#verified && this.isPrivate()) ? undefined : choice;
    } finally {
      clearTimeout(timeout);
      this.#watchInput();
    }
  }

  async display(read: string | (() => Promise<string | null>), signal: AbortSignal = this.signal): Promise<boolean> {
    const allowed = (): boolean => !signal.aborted && !this.isPrivate();
    if (!(await this.#ports.stdout.drain(DRAIN_MS)) || !allowed()) {
      this.stop();
      return false;
    }
    const text = typeof read === "string" ? read : await read();
    if (text === null) return false;
    if (!allowed() || this.#ports.stdout.writeNow(text) !== "written" || !allowed()) {
      this.stop();
      return false;
    }
    return true;
  }

  async entry(prompt: string, maxBytes: number, signal: AbortSignal = this.signal): Promise<string | null> {
    const allowed = (): boolean => !signal.aborted && !this.isPrivate();
    this.#idle?.();
    const timeout = setTimeout(this.stop, QUESTION_MS);
    try {
      this.#ports.stdout.write("\u001b[?2004h");
      if (!(await this.#ports.stdout.drain(DRAIN_MS)) || !(await this.#ports.stdin().fresh()) ||
        !allowed() || this.#ports.stdout.writeNow(`${prompt}\n`) !== "written") {
        this.stop();
        return null;
      }
      const entry = await this.#ports.stdin().secret(AbortSignal.any([signal, this.signal]), maxBytes, "strict");
      if (entry.kind !== "secret" || !allowed()) {
        this.stop();
        return null;
      }
      return entry.value;
    } finally {
      clearTimeout(timeout);
      this.#ports.stdout.write("\u001b[?2004l");
      this.#watchInput();
    }
  }

  async close(): Promise<void> {
    this.#abort.abort();
    clearInterval(this.#timer);
    this.#idle?.();
    for (const signal of SIGNALS) process.removeListener(signal, this.stop);
    await this.#vault?.close();
    this.#unsubscribe?.();
    await this.#desktop?.close();
  }

  #terminal(): boolean {
    return this.#ports.stdin().interactive && !this.#ports.stdin().closed &&
      this.#ports.stdout.privateTerminal && this.#ports.stderr.available;
  }

  #ended(): boolean {
    return this.signal.aborted;
  }

  #available(): boolean {
    try {
      return this.#desktop?.available() === true;
    } catch {
      this.stop();
      return false;
    }
  }

  #watchInput(): void {
    if (this.signal.aborted) return;
    this.#idle = this.#ports.stdin().listen((event) => {
      if (event.kind === "end") this.stop();
    });
  }
}
