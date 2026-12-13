import type { ProviderDestination } from "@jarvis/configuration";
import { hasControlCharacters } from "@jarvis/sdk";

import { type ConsentPolicy, freezeDestination } from "./consent.js";
import { runHelper } from "./process.js";

/**
 * Reads the credential for one destination in the parent process. The signature V2 provider
 * adapters accept. Rejects with {@link CredentialError}; never returns an empty key.
 */
export type SecretReader = (destination: ProviderDestination, signal: AbortSignal) => Promise<string>;

export type CredentialErrorCode =
  /** No Secret Service session: no tool, no D-Bus session address or the tool failed to start. */
  | "unavailable"
  /** No item, a locked collection whose unlock was dismissed, or a service error. */
  | "not_found"
  /** The exact destination has no current consent. */
  | "no_consent"
  | "invalid_destination"
  | "invalid_secret"
  | "store_failed"
  | "timeout"
  | "aborted";

/** A credential failure. The message is the code only; it never carries key material. */
export class CredentialError extends Error {
  override readonly name = "CredentialError";
  constructor(readonly code: CredentialErrorCode) {
    super(code);
  }
}

/** Largest credential accepted, in bytes. Provider keys are far smaller. */
export const MAX_SECRET_BYTES = 4096;
const HELPER_TIMEOUT_MS = 30_000;
const SECRET_TOOL = "/usr/bin/secret-tool";
const APPLICATION = "jarvis";

export interface SecretServiceOptions {
  /** Absolute path of libsecret's `secret-tool`. Defaults to `/usr/bin/secret-tool`. */
  readonly secretTool?: string;
  /** Source of the D-Bus session variables. Nothing else from it reaches the helper. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

/**
 * Provider credentials in the freedesktop Secret Service (GNOME Keyring, KWallet and
 * compatible) through libsecret's `secret-tool`. There is no plaintext fallback: when the
 * service is unavailable, features that need a stored credential stay disabled.
 *
 * - Items are keyed by `application=jarvis`, provider and endpoint environment. The model and
 *   role are not part of the key: one account key serves every model at that endpoint, while
 *   consent stays bound to the exact destination.
 * - Keys travel only over the helper's standard input and output. Argument vectors carry
 *   validated identifiers; the helper environment carries only the D-Bus session variables.
 *   Standard error is discarded and errors carry codes only.
 * - Unlocking a locked collection is the Secret Service's own trusted prompt.
 */
export class SecretServiceCredentials {
  readonly #tool: string;
  readonly #env: Readonly<Record<string, string>> | null;

  constructor(options: SecretServiceOptions = {}) {
    this.#tool = options.secretTool ?? SECRET_TOOL;
    this.#env = helperEnvironment(options.environment ?? process.env);
  }

  /**
   * A {@link SecretReader} that releases a key only while `consent` covers the exact
   * destination, checked before and after the lookup.
   */
  reader(consent: ConsentPolicy): SecretReader {
    return async (destination, signal) => {
      const frozen = freezeDestination(destination);
      if (frozen === null) {
        throw new CredentialError("invalid_destination");
      }
      if (!consent.covers(frozen)) {
        throw new CredentialError("no_consent");
      }
      const secret = await this.#lookup(frozen, signal);
      if (!consent.covers(frozen)) {
        throw new CredentialError("no_consent");
      }
      return secret;
    };
  }

  /** Store or replace the key for the destination's provider and environment. */
  async store(destination: ProviderDestination, secret: string, signal: AbortSignal): Promise<void> {
    const frozen = freezeDestination(destination);
    if (frozen === null) {
      throw new CredentialError("invalid_destination");
    }
    if (!isAcceptableSecret(secret)) {
      throw new CredentialError("invalid_secret");
    }
    const input = Buffer.from(secret, "utf8");
    try {
      const outcome = await this.#run(
        ["store", `--label=Jarvis ${frozen.provider} ${frozen.environment}`, ...attributes(frozen)],
        signal,
        input,
      );
      if (outcome !== 0) {
        throw new CredentialError("store_failed");
      }
    } finally {
      input.fill(0);
    }
  }

  /** Delete the key for the destination's provider and environment. Missing items are fine. */
  async remove(destination: ProviderDestination, signal: AbortSignal): Promise<void> {
    const frozen = freezeDestination(destination);
    if (frozen === null) {
      throw new CredentialError("invalid_destination");
    }
    await this.#run(["clear", ...attributes(frozen)], signal);
  }

  async #lookup(destination: ProviderDestination, signal: AbortSignal): Promise<string> {
    const env = this.#requireEnvironment();
    const outcome = await runHelper({
      command: this.#tool,
      args: ["lookup", ...attributes(destination)],
      env,
      maxOutputBytes: MAX_SECRET_BYTES + 1,
      timeoutMs: HELPER_TIMEOUT_MS,
      signal,
    });
    if (outcome.kind === "failed") {
      throw new CredentialError(failureCode(outcome.reason));
    }
    try {
      if (outcome.code !== 0 || outcome.stdout.length === 0) {
        throw new CredentialError("not_found");
      }
      // secret-tool ends the secret with a newline only on a terminal; accept one either way.
      const end = outcome.stdout[outcome.stdout.length - 1] === 0x0a ? outcome.stdout.length - 1 : outcome.stdout.length;
      let secret: string;
      try {
        secret = new TextDecoder("utf-8", { fatal: true }).decode(outcome.stdout.subarray(0, end));
      } catch {
        throw new CredentialError("invalid_secret");
      }
      if (!isAcceptableSecret(secret)) {
        throw new CredentialError("invalid_secret");
      }
      return secret;
    } finally {
      outcome.stdout.fill(0);
    }
  }

  async #run(args: readonly string[], signal: AbortSignal, input?: Buffer): Promise<number> {
    const outcome = await runHelper({
      command: this.#tool,
      args,
      env: this.#requireEnvironment(),
      ...(input === undefined ? {} : { input }),
      maxOutputBytes: 1024,
      timeoutMs: HELPER_TIMEOUT_MS,
      signal,
    });
    if (outcome.kind === "failed") {
      throw new CredentialError(failureCode(outcome.reason));
    }
    outcome.stdout.fill(0);
    return outcome.code;
  }

  #requireEnvironment(): Readonly<Record<string, string>> {
    if (this.#env === null) {
      throw new CredentialError("unavailable");
    }
    return this.#env;
  }
}

function attributes(destination: ProviderDestination): string[] {
  return ["application", APPLICATION, "provider", destination.provider, "environment", destination.environment];
}

function isAcceptableSecret(secret: string): boolean {
  return (
    secret.length > 0 &&
    Buffer.byteLength(secret, "utf8") <= MAX_SECRET_BYTES &&
    !hasControlCharacters(secret) &&
    secret.trim() === secret
  );
}

/** Only the variables libsecret needs to reach the session bus, or `null` without a bus. */
function helperEnvironment(source: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> | null {
  const bus = source["DBUS_SESSION_BUS_ADDRESS"];
  if (bus === undefined || bus === "") {
    return null;
  }
  const env: Record<string, string> = { DBUS_SESSION_BUS_ADDRESS: bus, LC_ALL: "C" };
  const runtime = source["XDG_RUNTIME_DIR"];
  if (runtime !== undefined && runtime !== "") {
    env["XDG_RUNTIME_DIR"] = runtime;
  }
  return Object.freeze(env);
}

function failureCode(reason: "spawn_failed" | "timeout" | "aborted" | "output_too_large" | "signaled"): CredentialErrorCode {
  switch (reason) {
    case "timeout":
      return "timeout";
    case "aborted":
      return "aborted";
    case "output_too_large":
      return "invalid_secret";
    case "spawn_failed":
    case "signaled":
      return "unavailable";
  }
}
