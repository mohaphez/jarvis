import { createHash } from "node:crypto";

import { type ProviderDestination, sameDestination } from "@jarvis/configuration";

import { resolveRoute } from "./routes.js";

/** The only teaching artifact accepted by the installed Coach path. */
export const REVIEWED_COACH = Object.freeze({
  id: "english-coach",
  version: "0.1.0",
  sha256: "d04235442547c08ec6423c98788879408cfc97bca8b7156c1acad0710ffc7fef",
  skill: "coach",
  guidanceSha256: "7227f561fd25d60b1900572a14372cc58fca0c1d8f31e32deafb029735984102",
  guidanceBytes: 3571,
});

export interface CoachSessionOptions {
  readonly destination: ProviderDestination;
  /** Fresh trusted owner authority for this practice session, separate from connection consent. */
  readonly signal: AbortSignal;
  readonly isAllowed: () => boolean;
  /** Reverify the installed artifact and return only its active skill. No caller-supplied prose. */
  readonly readGuidance: (signal: AbortSignal) => Promise<string>;
  readonly close: () => void;
}

/** Claimed by one explicit host start. Never persist or reuse it. */
export interface CoachConnection {
  readonly destination: ProviderDestination;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  readGuidance(signal: AbortSignal): Promise<string>;
  close(): void;
}

/** One-use installed Coach selection. Refusal consumes it too; there is no queued default. */
export class CoachSession {
  readonly #options: CoachSessionOptions;
  #claimed = false;
  #closed = false;

  constructor(options: CoachSessionOptions) {
    this.#options = Object.freeze({ ...options, destination: Object.freeze({ ...options.destination }) });
  }

  claim(): CoachConnection | null {
    if (this.#claimed || this.#closed) return null;
    this.#claimed = true;
    const closed = (): boolean => this.#closed || this.#options.signal.aborted;
    const current = (): boolean => {
      if (closed()) return false;
      try {
        const allowed: unknown = this.#options.isAllowed();
        return allowed === true && !closed();
      } catch {
        return false;
      }
    };
    if (!current() || resolveRoute(this.#options.destination) === undefined) {
      this.close();
      return null;
    }
    return Object.freeze({
      destination: this.#options.destination,
      signal: this.#options.signal,
      isCurrent: current,
      readGuidance: (signal: AbortSignal) => this.#options.readGuidance(signal),
      close: () => { this.close(); },
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#options.close(); } catch { /* Retirement never exposes caller errors. */ }
  }
}

export function currentCoach(coach: CoachConnection, destination: ProviderDestination): boolean {
  try {
    const allowed: unknown = coach.isCurrent();
    return sameDestination(coach.destination, destination) && !coach.signal.aborted && allowed === true;
  } catch {
    return false;
  }
}

const connections = new WeakSet<CoachConnection>();

export function claimCoachConnection(coach: CoachConnection, destination: ProviderDestination): boolean {
  if (connections.has(coach)) return false;
  connections.add(coach);
  return currentCoach(coach, destination);
}

/** Validate exact bounded UTF-8 bytes here, regardless of what the trusted source returned. */
export function reviewedCoachGuidance(text: unknown): string {
  if (typeof text !== "string" || text.length > REVIEWED_COACH.guidanceBytes) throw new Error("Coach unavailable");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length !== REVIEWED_COACH.guidanceBytes || bytes.toString("utf8") !== text ||
      createHash("sha256").update(bytes).digest("hex") !== REVIEWED_COACH.guidanceSha256) {
    throw new Error("Coach unavailable");
  }
  return text;
}
