import {
  destinationOf,
  MAX_SAVED_CONNECTIONS,
  parseProfile,
  PROFILE_VERSION,
  type PermissionDuration,
  type ProviderDestination,
  sameDestination,
} from "@jarvis/configuration";
import type { ConnectionDecision, ConnectionPolicy } from "@jarvis/core";

/** A connection answer: one session, this process, or an exact saved voice destination. */
export type ConnectionConsent = PermissionDuration | false;

/**
 * Trusted local interface that asks the person whether Jarvis may connect to one exact
 * destination (provider, endpoint environment, model and role). Implemented by the CLI and
 * later the desktop client, never by a model or a module. Must stop asking and settle
 * promptly once `signal` aborts. Only a known lifetime counts as consent.
 */
export interface ConsentPrompt {
  askConnection(destination: ProviderDestination, signal: AbortSignal): Promise<ConnectionConsent>;
}

const MAX_REMEMBERED = 16;

/**
 * Consent to send session traffic to a provider destination. Implements the core
 * `ConnectionPolicy`.
 *
 * - Consent binds to the exact destination via `sameDestination`. Any change of provider,
 *   environment, model or role has no consent until the person approves it again.
 * - `once` ends with its session, including failure; `process` dies on exit. Only `always`
 *   comes from the separate saved-permissions file, and only for the voice role. Neither a
 *   microphone grant nor another route can create connection consent.
 * - Missing consent asks the trusted prompt, when one is configured. Cancellation, abort, a
 *   thrown error, an unknown answer or an answer after the abort all deny.
 * - `lock` denies every request and aborts an open prompt until `unlock`; remembered consent
 *   survives a lock. `revoke` drops consent for one destination and aborts an open prompt for
 *   it, so its later answer denies; `revokeAll` (emergency stop) drops all runtime consent.
 *
 * Revoking runtime consent does not stop a running session by itself: the caller also stops
 * the engine. The credential reader rechecks consent before releasing a key, so a revoked
 * destination cannot obtain a credential for a new connection. Persistent revocation also
 * requires removing the destination from saved permissions while holding the profile lock.
 */
export class ConsentPolicy implements ConnectionPolicy {
  readonly #prompt: ConsentPrompt | undefined;
  readonly #remembered: ProviderDestination[] = [];
  readonly #once: ProviderDestination[] = [];
  readonly #saved: ProviderDestination[] = [];
  #locked = false;
  /** The one open prompt and the destination it asks about. */
  #pending: { readonly destination: ProviderDestination; readonly abort: AbortController } | undefined;

  constructor(options: { readonly prompt?: ConsentPrompt; readonly saved?: readonly ProviderDestination[] } = {}) {
    this.#prompt = options.prompt;
    for (const destination of options.saved ?? []) {
      const frozen = freezeDestination(destination);
      if (
        frozen !== null &&
        frozen.role === "voice" &&
        this.#saved.length < MAX_SAVED_CONNECTIONS &&
        !this.#saved.some((entry) => sameDestination(entry, frozen))
      ) {
        this.#saved.push(frozen);
      }
    }
  }

  /** Remember process-lifetime consent for `destination`, given through a trusted interface. */
  grant(destination: ProviderDestination): boolean {
    const frozen = freezeDestination(destination);
    if (frozen === null || this.#locked) {
      return false;
    }
    if (this.#remembered.some((entry) => sameDestination(entry, frozen))) {
      return true;
    }
    return this.#add(this.#remembered, frozen, MAX_REMEMBERED);
  }

  /** Drop consent for `destination` and abort an open prompt for it; a later answer denies. */
  revoke(destination: ProviderDestination): void {
    if (this.#pending !== undefined && sameDestination(this.#pending.destination, destination)) {
      this.#pending.abort.abort();
    }
    for (const grants of [this.#remembered, this.#once, this.#saved]) {
      const index = grants.findIndex((entry) => sameDestination(entry, destination));
      if (index !== -1) {
        grants.splice(index, 1);
      }
    }
  }

  /** Emergency stop: drop all runtime consent and abort an open prompt. */
  revokeAll(): void {
    this.#remembered.length = 0;
    this.#once.length = 0;
    this.#saved.length = 0;
    this.#pending?.abort.abort();
  }

  /** A true once grant never survives its session, including a failed start. */
  endSession(): void {
    this.#once.length = 0;
  }

  lock(): void {
    this.#locked = true;
    this.#pending?.abort.abort();
  }

  unlock(): void {
    this.#locked = false;
  }

  isLocked(): boolean {
    return this.#locked;
  }

  /** Whether any current grant covers exactly `destination`. Always false while locked. */
  covers(destination: ProviderDestination): boolean {
    return (
      !this.#locked &&
      [this.#saved, this.#remembered, this.#once].some((grants) =>
        grants.some((entry) => sameDestination(entry, destination)),
      )
    );
  }

  async authorizeConnection(destination: ProviderDestination, signal: AbortSignal): Promise<ConnectionDecision> {
    const frozen = freezeDestination(destination);
    if (frozen === null || signal.aborted || this.#locked) {
      return DENY;
    }
    const known = [...this.#saved, ...this.#remembered, ...this.#once].find((entry) => sameDestination(entry, frozen));
    if (known !== undefined) {
      return { allowed: true, destination: known };
    }
    // One prompt at a time: a second concurrent request denies instead of queueing.
    if (this.#prompt === undefined || this.#pending !== undefined) {
      return DENY;
    }
    const pending = new AbortController();
    const onAbort = (): void => {
      pending.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.#pending = { destination: frozen, abort: pending };
    let answer: unknown;
    try {
      answer = await this.#prompt.askConnection(frozen, pending.signal);
    } catch {
      answer = false;
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.#pending = undefined;
    }
    // Revocation, lock or abort during the prompt aborted `pending`; the lock is re-read too.
    if (pending.signal.aborted || this.isLocked()) {
      return DENY;
    }
    const allowed =
      answer === "once"
        ? this.#add(this.#once, frozen, MAX_REMEMBERED)
        : answer === "process"
          ? this.grant(frozen)
          : answer === "always" && frozen.role === "voice"
            ? this.#add(this.#saved, frozen, MAX_SAVED_CONNECTIONS)
            : false;
    return allowed ? { allowed: true, destination: frozen } : DENY;
  }

  #add(grants: ProviderDestination[], destination: ProviderDestination, maximum: number): boolean {
    if (grants.some((entry) => sameDestination(entry, destination))) {
      return true;
    }
    if (grants.length >= maximum) {
      return false;
    }
    grants.push(destination);
    return true;
  }
}

const DENY: ConnectionDecision = Object.freeze({ allowed: false });

/**
 * A frozen copy of `destination` when it is a valid profile destination, else `null`. Uses
 * the profile schema so destination rules live in one place.
 */
export function freezeDestination(destination: unknown): ProviderDestination | null {
  if (typeof destination !== "object" || destination === null) {
    return null;
  }
  const { role, provider, environment, model } = destination as Partial<Record<keyof ProviderDestination, unknown>>;
  if (role !== "voice" && role !== "reasoning") {
    return null;
  }
  const parsed = parseProfile({ profileVersion: PROFILE_VERSION, [role]: { provider, environment, model } });
  return parsed.ok ? destinationOf(parsed.value, role) : null;
}
