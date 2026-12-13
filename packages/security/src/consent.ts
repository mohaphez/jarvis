import {
  destinationOf,
  parseProfile,
  PROFILE_VERSION,
  type ProviderDestination,
  sameDestination,
} from "@jarvis/configuration";
import type { ConnectionDecision, ConnectionPolicy } from "@jarvis/core";

/**
 * Trusted local interface that asks the person whether Jarvis may connect to one exact
 * destination (provider, endpoint environment, model and role). Implemented by the CLI and
 * later the desktop client, never by a model or a module. Must stop asking and settle
 * promptly once `signal` aborts. Only a literal `true` counts as consent.
 */
export interface ConsentPrompt {
  askConnection(destination: ProviderDestination, signal: AbortSignal): Promise<boolean>;
}

const MAX_REMEMBERED = 16;

/**
 * Consent to send session traffic to a provider destination. Implements the core
 * `ConnectionPolicy`.
 *
 * - Consent binds to the exact destination via `sameDestination`. Any change of provider,
 *   environment, model or role has no consent until the person approves it again.
 * - Consent lives in this process only. The profile stores none, so nothing carries over
 *   between runs, providers or modules.
 * - Missing consent asks the trusted prompt, when one is configured. Cancellation, abort, a
 *   thrown error, a non-`true` answer or an answer after the abort all deny.
 * - `lock` denies every request and aborts an open prompt until `unlock`; remembered consent
 *   survives a lock. `revoke` drops consent for one destination and aborts an open prompt for
 *   it, so its later answer denies; `revokeAll` (emergency stop) drops everything.
 *
 * Revoking consent does not stop a running session by itself: the caller also stops the
 * engine. The credential reader rechecks consent before releasing a key, so a revoked
 * destination cannot obtain a credential for a new connection.
 */
export class ConsentPolicy implements ConnectionPolicy {
  readonly #prompt: ConsentPrompt | undefined;
  readonly #remembered: ProviderDestination[] = [];
  #locked = false;
  /** The one open prompt and the destination it asks about. */
  #pending: { readonly destination: ProviderDestination; readonly abort: AbortController } | undefined;

  constructor(options: { readonly prompt?: ConsentPrompt } = {}) {
    this.#prompt = options.prompt;
  }

  /** Remember consent for `destination`, given through a trusted local interface. */
  grant(destination: ProviderDestination): boolean {
    const frozen = freezeDestination(destination);
    if (frozen === null || this.#locked) {
      return false;
    }
    if (this.covers(frozen)) {
      return true;
    }
    if (this.#remembered.length >= MAX_REMEMBERED) {
      return false;
    }
    this.#remembered.push(frozen);
    return true;
  }

  /** Drop consent for `destination` and abort an open prompt for it; a later answer denies. */
  revoke(destination: ProviderDestination): void {
    if (this.#pending !== undefined && sameDestination(this.#pending.destination, destination)) {
      this.#pending.abort.abort();
    }
    const index = this.#remembered.findIndex((entry) => sameDestination(entry, destination));
    if (index !== -1) {
      this.#remembered.splice(index, 1);
    }
  }

  /** Emergency stop: drop all consent and abort an open prompt. */
  revokeAll(): void {
    this.#remembered.length = 0;
    this.#pending?.abort.abort();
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

  /** Whether remembered consent covers exactly `destination`. Always false while locked. */
  covers(destination: ProviderDestination): boolean {
    return !this.#locked && this.#remembered.some((entry) => sameDestination(entry, destination));
  }

  async authorizeConnection(destination: ProviderDestination, signal: AbortSignal): Promise<ConnectionDecision> {
    const frozen = freezeDestination(destination);
    if (frozen === null || signal.aborted || this.#locked) {
      return DENY;
    }
    const known = this.#remembered.find((entry) => sameDestination(entry, frozen));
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
    if (answer !== true || pending.signal.aborted || this.isLocked()) {
      return DENY;
    }
    return this.grant(frozen) ? { allowed: true, destination: frozen } : DENY;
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
