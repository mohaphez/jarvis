import type { IndependentEvidenceSource, IndependentLocalAdapter, IndependentToolSource } from "@jarvis/agents";
import type { ProviderDestination } from "@jarvis/configuration";
import type { ConsentBoundCredentials, ProviderSource, VoiceSource } from "@jarvis/conversation";
import type { WakeOption } from "@jarvis/voice";
import type { DesktopLockObserver } from "@jarvis/security";

import type { TerminalInput } from "./input.js";
import type { TerminalOutput } from "./output.js";

/** The OS credential store: `SecretServiceCredentials` from `@jarvis/security` in production. */
export interface CredentialStore extends ConsentBoundCredentials {
  store(destination: ProviderDestination, secret: string, signal: AbortSignal): Promise<void>;
  remove(destination: ProviderDestination, signal: AbortSignal): Promise<void>;
}

/**
 * A change the trusted job host reports synchronously, before the fact changes. `changed`
 * covers any other fact the host owns, such as an unlock or a new grant. The other values end
 * job access: running and pending work is cancelled and nothing more is shown.
 */
export type JobHostChange = "changed" | "locked" | "revoked" | "private" | "emergency_stop";

/**
 * The owner's current choices about the generic local notice "A job result is ready." Both are
 * read-only samples taken at the moment of a notice; any change is reported first as
 * `changed` through `TrustedJobHost.subscribe`. Anything but literal `true` means no.
 */
export interface TrustedJobNotices {
  /** The owner currently opts in to the notice in this terminal during a conversation pause. */
  optedIn(): boolean;
  /** Separately, the notice may also appear when no conversation is open. */
  offline(): boolean;
}

/**
 * One registered local tool with the exact string inputs it always receives, paired by the
 * trusted embedder. `inputs` must name every field in `source.inputFields` and nothing else.
 * Jarvis reads both once and uses that pair for every job; nothing typed can change them.
 */
export interface TrustedJobTool {
  /** From `ToolExecutor.bindIndependentTool`: a `local` capability on a `local` target only. */
  readonly source: IndependentToolSource;
  readonly inputs: Readonly<Record<string, string>>;
}

/**
 * Exactly one fixed local computation: a read-only adapter with no inputs, or one bound tool
 * with its fixed inputs. Never module code chosen at run time, a shell, a provider or the
 * network. Both, neither or an unreadable choice keeps jobs off.
 */
export type TrustedJobSource =
  | { readonly adapter: IndependentLocalAdapter; readonly tool?: never }
  | { readonly tool: TrustedJobTool; readonly adapter?: never };

/**
 * Optional facts from a trusted embedder that can observe the desktop, for the terminal-only
 * `jobs` commands. Production uses its own desktop observer and reviewed Timer lifecycle;
 * injected hosts retain this fixed-source contract. Nothing typed or sent supplies a host.
 */
export type TrustedJobHost = TrustedJobSource & {
  /** Synchronous read-only sample: literal `true` only while unlocked, unrevoked and not private. */
  available(): boolean;
  /** Report every change synchronously before it applies. Returns the unsubscribe function. */
  subscribe(listener: (change: JobHostChange) => void): () => void;
  /** Optional. Absent, malformed or not opted in: results stay private until `jobs read`. */
  readonly notices?: TrustedJobNotices;
  /**
   * Optional read-only status record for the source's own operations, consulted only by an
   * explicit `jobs reconcile`. It reports what already happened; it never runs the lookup again.
   * Absent: unknown jobs stay unknown and `jobs reconcile` is unavailable.
   */
  readonly evidence?: IndependentEvidenceSource;
};

/**
 * Everything the CLI touches outside its own code. `main.ts` supplies the production ports:
 * the process environment and standard streams, the Secret Service keyring, Linux voice and
 * the published provider routes. No command-line flag or environment variable replaces any
 * of them; offline journeys construct other ports in their own runner and call `runCli`.
 */
export interface CliPorts {
  readonly starterDirectory?: string;
  /** Read for HOME, XDG_CONFIG_HOME and XDG_RUNTIME_DIR. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly stdout: TerminalOutput;
  readonly stderr: TerminalOutput;
  /** Standard input, opened on first use so commands that never read it leave it alone. */
  readonly stdin: () => TerminalInput;
  readonly credentials: () => CredentialStore;
  readonly voice: (wake: WakeOption) => VoiceSource;
  readonly providers: (credentials: CredentialStore) => ProviderSource;
  /** Fixed-source embedding interface. Production uses `desktopLock` instead. */
  readonly jobs?: TrustedJobHost;
  /** Production lock observation. No argument, setting or remote command supplies it. */
  readonly desktopLock?: () => DesktopLockObserver;
}
