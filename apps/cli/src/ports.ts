import type { ProviderDestination } from "@jarvis/configuration";
import type { ConsentBoundCredentials, ProviderSource, VoiceSource } from "@jarvis/conversation";
import type { WakeOption } from "@jarvis/voice";

import type { TerminalInput } from "./input.js";
import type { TerminalOutput } from "./output.js";

/** The OS credential store: `SecretServiceCredentials` from `@jarvis/security` in production. */
export interface CredentialStore extends ConsentBoundCredentials {
  store(destination: ProviderDestination, secret: string, signal: AbortSignal): Promise<void>;
  remove(destination: ProviderDestination, signal: AbortSignal): Promise<void>;
}

/**
 * Everything the CLI touches outside its own code. `main.ts` supplies the production ports:
 * the process environment and standard streams, the Secret Service keyring, Linux voice and
 * the published provider routes. No command-line flag or environment variable replaces any
 * of them; offline journeys construct other ports in their own runner and call `runCli`.
 */
export interface CliPorts {
  /** Read for HOME, XDG_CONFIG_HOME and XDG_RUNTIME_DIR. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly stdout: TerminalOutput;
  readonly stderr: TerminalOutput;
  /** Standard input, opened on first use so commands that never read it leave it alone. */
  readonly stdin: () => TerminalInput;
  readonly credentials: () => CredentialStore;
  readonly voice: (wake: WakeOption) => VoiceSource;
  readonly providers: (credentials: CredentialStore) => ProviderSource;
}
