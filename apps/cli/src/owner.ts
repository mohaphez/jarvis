import { isAbsolute, normalize } from "node:path";
import { randomInt } from "node:crypto";

import {
  destinationOf,
  type MicrophoneUse,
  type ProviderDestination,
  type ProviderSelection,
  SESSION_LIMITS,
} from "@jarvis/configuration";
import { ConversationHost, type ConversationEvent, type ConversationStatus, type LocalProposalHandler } from "@jarvis/conversation";
import type { CoachSession, LocalCapabilities, TimerAnnouncement } from "@jarvis/providers";
import { ModuleStore } from "@jarvis/modules";
import { effectiveVoiceLimits, type EndReason, validateVoiceUsageOptions, type VoiceUsageOptions } from "@jarvis/core";
import { REVIEWED_COACH, voiceCapabilitiesFor } from "@jarvis/providers";
import { acquireProfileOwnership, type ConnectionConsent, type ConsentPrompt, serveControl } from "@jarvis/security";
import { loadInputPreferences } from "@jarvis/configuration/files";
import { VoiceError, WAKE_THRESHOLD, type TimerCue, type InputVolumeErrorCode, type InputVolumeStatus, type WakeOption } from "@jarvis/voice";

import {
  commandNamed,
  type CommandResponse,
  type CommandResult,
  diagnosticsView,
  parseControlRequest,
  SESSION_COMMANDS,
  type SessionCommand,
  statusView,
} from "./contract.js";
import { EVIDENCE_TEXT, INPUT_PREFERENCES_ERROR_TEXT, PATH_ERROR_TEXT, REFUSAL_TEXT, VOICE_ERROR_TEXT } from "./copy.js";
import { type LineEvent, type TerminalInput } from "./input.js";
import { isJobsCommand, JOB_TEXT, type JobQuestion, OwnerJobs, type OwnerJobsOptions } from "./owner-jobs.js";
import { PermissionStorageError, PermissionStore, permissionAnswer, type PermissionAnswer } from "./permissions.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, readProfile } from "./profile-access.js";
import { responseLines, routeLabel } from "./render.js";
import { Screen, type CheckInCue } from "./screen.js";
import { terminalSafe } from "./output.js";
import { limitLine } from "./usage.js";
import { DesktopJobs } from "./desktop-jobs.js";
import { moduleStorePath } from "./modules/store.js";
import { VOICE_ACTIONS, verificationPolicy } from "./modules/verification.js";
import { ConversationMemory } from "./memory/conversations.js";
import { memoryData } from "./memory/review.js";
import { coachAvailable, openReviewedCoach } from "./coach/source.js";
import { offerStarterModules } from "./modules/starter.js";
import { buildCapabilityInventory, capabilityReasonText, liveDesktopCapability, needsTimerUpgrade, type CapabilityInventory } from "./capabilities.js";
import { resemblesReviewedAdapterSpeech, REVIEWED_INSTALLED_ADAPTERS, selectReviewedAdapter, selectTypedAdapterCommand } from "./adapters/registry.js";
import { deliverOneDue, readReminderConfig, ReminderStore } from "./reminders/service.js";
import {
  classifyTimerRequest,
  isIncompleteTimerSpeech,
  isSpokenTimerStatus,
  parseSpokenTimerProposal,
  resolveTimerClarification,
  TIMER_ANSWER_TTL_MS,
  type TimerClarification,
} from "./spoken-action.js";
import { withoutJarvisAddress } from "./spoken-prefix.js";
import { REVIEWED_TIMER } from "./timer/source.js";
import { parseTimerIntent } from "./timer/intent.js";

export interface RunOptions extends VoiceUsageOptions {
  readonly handsFree?: boolean;
  readonly timerReconnect?: boolean;
  /** Arm local wake detection at start. Needs `wakeModels`. */
  readonly standby: boolean;
  /** Absolute directory with the approved "Hey Jarvis" model files. */
  readonly wakeModels: string | undefined;
  /** Validated detector threshold for this process only; omitted keeps the adapter default. */
  readonly wakeThreshold?: number;
  /** Requested idle seconds; capped to the profile. The CLI default is 20. */
  readonly idleSeconds?: number;
  /** Ask once locally before idle expiry. Off by default. */
  readonly checkIn?: boolean;
}

/** Longest wait for the whole shutdown; the host's own bounds are 3 s (provider) and 4 s (voice). */
const SHUTDOWN_MS = 10_000;
/** Longest wait for the event display to finish after the host closed its feed. */
const DISPLAY_DRAIN_MS = 1_000;
const PERMISSION_SETTLE_MS = 2_000;
const LOCAL_ANSWER_MS = 60_000;
const DEFAULT_IDLE_SECONDS = 20;
const USAGE_INPUT_BLOCKED = "Input could not be refreshed. The permission question is still pending with its original timeout. Type usage to retry, then wait for the prompt before answering. Stop, mute and quit still cancel.";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type StopCause = "command" | "input_closed" | "signal" | "fault";
type LocalAuthorization =
  | { readonly allowed: true; readonly newOnce: boolean }
  | { readonly allowed: false; readonly cancelled: boolean };

interface PendingUsageRead {
  readonly answer: (event: LineEvent) => void;
  draining: boolean;
}

type SpokenOrigin = Pick<Parameters<LocalProposalHandler>[0], "session" | "signal">;

interface CoachRequest {
  readonly handsFree: boolean;
  origin: SpokenOrigin | undefined;
  readonly abort: AbortController;
  readonly expiresAt: number;
  approved: boolean;
  claiming: boolean;
  session: number | undefined;
  selection: CoachSession | undefined;
  dispose: () => void;
}

/** Exit status: 0 after a requested stop, 1 when shutdown overran, 70 after an internal fault. */
const EXIT_FAULT = 70;
const EXIT_FORCED = 130;

/**
 * `jarvis run`: own the profile and hold one conversation host until stopped.
 *
 * Order at start: refuse without a terminal (consent is asked there), take the profile lock,
 * read the profile, create the host, serve same-user control. Order at stop: shut the host
 * down (sessions end and close within their deadlines, then local voice), stop serving
 * control, then release the lock last.
 */
export async function run(ports: CliPorts, options: RunOptions): Promise<number> {
  try {
    validateVoiceUsageOptions(options);
  } catch (error) {
    ports.stderr.line(error instanceof RangeError ? error.message : "Invalid voice usage limits.");
    return 2;
  }
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("jarvis run needs a terminal: it asks you there before it connects to a provider.");
    return 1;
  }
  const wake = wakeOption(options);
  if (typeof wake === "string") {
    ports.stderr.line(wake);
    return 2;
  }
  const idleSeconds = idleOption(options);
  if (typeof idleSeconds === "string" || (options.checkIn !== undefined && typeof options.checkIn !== "boolean")) {
    ports.stderr.line(typeof idleSeconds === "string" ? idleSeconds : "--check-in needs a boolean value.");
    return 2;
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const owned = await acquireProfileOwnership(location.runtime, location.file);
  if (!owned.ok) {
    ports.stderr.line(PATH_ERROR_TEXT[owned.error.code]);
    return 1;
  }
  let pendingCoach: Promise<void> | undefined;
  try {
    const loaded = await readProfile(location.file);
    if (!loaded.ok) {
      ports.stderr.line(loaded.message);
      return 1;
    }
    const profile = loaded.profile;
    const effectiveProfile = {
      ...profile,
      session: { ...profile.session, idleSeconds: Math.min(idleSeconds, profile.session.idleSeconds) },
    };
    try {
      effectiveVoiceLimits(effectiveProfile, options);
    } catch (error) {
      ports.stderr.line(error instanceof RangeError ? error.message : "Invalid effective voice limits.");
      return 2;
    }
    const destination = destinationOf(profile, "voice");
    if (profile.voice === null || destination === null) {
      ports.stderr.line(REFUSAL_TEXT.not_configured);
      return 1;
    }
    if (voiceCapabilitiesFor(destination) === undefined) {
      ports.stderr.line(REFUSAL_TEXT.provider_unavailable);
      return 1;
    }
    if (ports.starterDirectory !== undefined && ports.jobs === undefined && ports.stdout.privateTerminal && ports.stderr.privateTerminal) {
      const pins = Object.values(VOICE_ACTIONS).map(({ pin }) => ({ module: pin.id, version: pin.version, sha256: pin.sha256 }));
      await offerStarterModules({ ...ports, stdin: () => input }, moduleStorePath(location), location.file, ports.starterDirectory, pins);
      if (input.closed || !(await input.fresh())) return 1;
    }
    const permissions = await PermissionStore.open(location.permissions);
    if (!permissions.readable) {
      ports.stderr.line("Saved permissions are unsafe or invalid. Jarvis will ask, but cannot save an always choice.");
    }
    const inputPreferences = await loadInputPreferences(location.inputPreferences);
    if (!inputPreferences.ok) {
      ports.stderr.line(`${INPUT_PREFERENCES_ERROR_TEXT[inputPreferences.error.code]} Automatic input volume is off.`);
    }
    const source = ports.voice(wake);
    let desktop: DesktopJobs | undefined;
    if (ports.jobs === undefined && ports.desktopLock !== undefined && ports.stdout.privateTerminal) {
      try {
        const verification = options.handsFree === true && options.standby ? await verificationPolicy(location.file) : undefined;
        if (verification === null) ports.stderr.line("Invalid verification settings. All actions require desktop verification.");
        desktop = new DesktopJobs(ports.desktopLock(), () => input.interactive && !input.closed && ports.stdout.privateTerminal, verification ?? undefined);
      } catch {
        ports.stderr.line("Local desktop observation could not start. Local actions stay off; plain conversation remains available.");
      }
    }
    const checkInCue: CheckInCue = source.kind === "linux" && wake.mode === "hey-jarvis" ? "local-hands-free" : "terminal-bell";
    const memory = ports.stdout.privateTerminal && ports.jobs === undefined
      ? await ConversationMemory.open(location.file, destination, (text) => { ports.stderr.line(text); }) : undefined;
    const owner = new Owner(ports, input, {
      memory,
      voice: profile.voice,
      wakeAvailable: wake.mode !== "manual",
      timerReconnect: options.timerReconnect === true,
      handsFree: options.handsFree === true && options.standby && desktop !== undefined,
      permissions,
      checkInCue,
      jobs: { host: ports.stdout.privateTerminal ? ports.jobs : undefined, ownership: owned.ownership, profilePath: location.file,
        ...(desktop === undefined ? {} : { desktop: { authority: desktop, storePath: moduleStorePath(location) } }) },
    });
    const readySource =
      source.kind === "linux"
        ? {
            ...source,
            options: {
              ...source.options,
              onWakeReady: () => {
                const scored = owner.standbyGeneration;
                try {
                  source.options.onWakeReady?.();
                } finally {
                  if (scored === owner.standbyGeneration) {
                    owner.wakeReady();
                  }
                }
              },
            },
          }
        : source;
    const voiceSource =
      readySource.kind === "linux" && inputPreferences.ok && inputPreferences.preferences.automaticVolume
        ? {
            ...readySource,
            options: {
              ...readySource.options,
              inputVolume: {
                profiles: inputPreferences.preferences.profiles,
                ...(readySource.options.inputVolume?.wpCtl === undefined ? {} : { wpCtl: readySource.options.inputVolume.wpCtl }),
                onStatus: (status: InputVolumeStatus) => {
                  owner.showInputVolume(status);
                },
              },
            },
          }
        : readySource;
    let host: ConversationHost;
    try {
      await owner.localCapabilities();
      host = new ConversationHost({
        profile: effectiveProfile,
        voice: voiceSource,
        providers: ports.providers(ports.credentials()),
        consentPrompt: owner.consentPrompt,
        savedConnections: permissions.connections,
        authorizeWakeConversation: () => owner.authorizeWakeConversation(),
        checkIn: options.checkIn ?? false,
        ...(desktop === undefined && memory === undefined ? {} : {
          localCapabilities: () => {
            const capabilities = owner.publishedCapabilities();
            const timerStatus = capabilities.handsFree && capabilities.timer ? () => owner.timerStatus() : undefined;
            return {
              ...memory?.context(timerStatus, timerStatus === undefined ? undefined : (text) => isSpokenTimerStatus(text) ? owner.timerStatus() : undefined),
              ...owner.timerVoice(),
              timer: capabilities.timer && desktop?.allowsVoice("timer") === true,
              coach: capabilities.coach && desktop?.allowsVoice("coach") === true,
              suppressAssistant: () => owner.suppressAssistantOutput(),
              localActionCandidate: (text: string) => owner.isLocalActionCandidate(text),
              localActionEpoch: () => owner.localActionEpoch(),
              handsFree: capabilities.handsFree === true,
              ...(capabilities.tools === undefined || capabilities.tools.length === 0 ? {} : { tools: capabilities.tools }),
            };
          },
          localProposal: owner.localProposal,
          incompleteSpeech: owner.incompleteSpeech,
          ambiguousSpeech: owner.ambiguousSpeech,
          capabilityDiagnostics: () => owner.capabilityDiagnostics(),
        }),
        ...(options.maxStarts === undefined ? {} : { maxStarts: options.maxStarts }),
        ...(options.maxSessionSeconds === undefined ? {} : { maxSessionSeconds: options.maxSessionSeconds }),
      });
      host.subscribe((event) => {
        memory?.receive(event);
        owner.timerVoiceEvent(event);
        if (event.type === "control") owner.voiceControl();
        if (event.type === "activity" && event.activity === "user-speech-started") owner.userSpeechStarted();
        if (event.type !== "state") {
          // Turn facts for a pending notice; the display loop offers the pause afterwards.
          owner.turnChanged();
          return;
        }
        // Mute and session changes are job disclosure facts.
        owner.voiceStateChanged();
        if (event.state === "standby") {
          owner.standbyEntered();
        } else if (event.state === "connecting") {
          // Wake capture has actually been released for this attempt. Remember to suppress
          // automatic return to standby when the session ends.
          owner.wakeCaptureReleased(event.session);
        } else if (event.state === "muted" || (event.state === "disarmed" && event.reason !== "unmute")) {
          permissions.finish("wake");
        }
      });
      host.onSessionEnd((session) => {
        owner.leaveSpentWakeStandby(session);
      });
    } catch (error) {
      ports.stderr.line(error instanceof VoiceError ? VOICE_ERROR_TEXT[error.code] : "Jarvis could not start its voice host.");
      await owner.closeJobs();
      memory?.close();
      await desktop?.close();
      return 1;
    }
    try { return await owner.serve(host, owned.ownership.controlPath, options.standby); }
    finally {
      pendingCoach = owner.pendingCoach;
      await owner.closeJobs();
      memory?.close();
      await desktop?.close();
    }
  } finally {
    const release = (): Promise<void> => owned.ownership.release();
    if (pendingCoach === undefined) await release();
    else void pendingCoach.then(release, release).catch(() => undefined);
  }
}

function wakeOption(options: RunOptions): WakeOption | string {
  if (
    options.wakeThreshold !== undefined &&
    (!Number.isFinite(options.wakeThreshold) ||
      options.wakeThreshold < WAKE_THRESHOLD.minimum ||
      options.wakeThreshold > WAKE_THRESHOLD.maximum)
  ) {
    return `--wake-threshold needs a decimal from ${String(WAKE_THRESHOLD.minimum)} to ${String(WAKE_THRESHOLD.maximum)}.`;
  }
  if (options.wakeModels === undefined) {
    return options.wakeThreshold !== undefined
      ? "--wake-threshold requires --wake-models."
      : options.standby
        ? REFUSAL_TEXT.no_wake
        : { mode: "manual" };
  }
  if (!isAbsolute(options.wakeModels) || normalize(options.wakeModels) !== options.wakeModels) {
    return "--wake-models needs an absolute directory path.";
  }
  return {
    mode: "hey-jarvis",
    modelDirectory: options.wakeModels,
    ...(options.wakeThreshold === undefined ? {} : { threshold: options.wakeThreshold }),
  };
}

function idleOption(options: RunOptions): number | string {
  const value = options.idleSeconds ?? DEFAULT_IDLE_SECONDS;
  const limits = SESSION_LIMITS.idleSeconds;
  if (!Number.isInteger(value) || value < limits.minimum || value > limits.maximum) {
    return `--idle-seconds needs a whole number from ${String(limits.minimum)} to ${String(limits.maximum)}.`;
  }
  return value;
}

/** One running Jarvis: its terminal, its command handling and its stop. */
class Owner {
  readonly consentPrompt: ConsentPrompt;
  readonly #ports: CliPorts;
  readonly #input: TerminalInput;
  readonly #screen: Screen;
  readonly #voice: ProviderSelection;
  readonly #wakeAvailable: boolean;
  readonly #handsFree: boolean;
  readonly #timerReconnect: boolean;
  #timerOpening = false;
  #timerConnecting = false;
  #timerSend: ((event: TimerAnnouncement) => boolean) | undefined;
  #timerFallback: ReturnType<typeof setTimeout> | undefined;
  #timerSession: { session: number; authority: AbortSignal } | undefined;
  readonly #memory: ConversationMemory | undefined;
  readonly #permissions: PermissionStore;
  readonly #jobs: OwnerJobs;
  readonly #protectedJobs: boolean;
  readonly #desktop: OwnerJobsOptions["desktop"];
  #capabilities: LocalCapabilities = { timer: false, coach: false };
  #inventory: CapabilityInventory | undefined;
  #coach: CoachRequest | undefined;
  #coachWork: Promise<void> | undefined;
  #clarification: {
    readonly pending: TimerClarification;
    readonly session: number;
    readonly askedAt: number;
    readonly expiresAt: number;
    readonly timer: ReturnType<typeof setTimeout>;
  } | undefined;
  #desktopCleanup: (() => void) | undefined;
  #clarificationAsked = 0;
  #clarificationAnswered = 0;
  readonly #proposalDiag = { turns: 0, stale: 0, undisclosable: 0, status: 0, timer: 0, clarify: 0, other: 0, ambiguous: 0, adapter: 0 };
  #timerFeedbackAbort: AbortController | undefined;
  /** True while a local action turn owns the outcome; provider assistant audio/text is suppressed. */
  #actionGate = false;
  #actionEpoch = 0;
  #pastedInput = false;
  #pasteTail = "";
  readonly #stopped: Promise<StopCause>;
  #requestStop: (cause: StopCause) => void = () => undefined;
  #stopping = false;
  #host: ConversationHost | undefined;
  readonly #profilePath: string;
  #reminderStore: ReminderStore | undefined;
  #reminderTimer: ReturnType<typeof setInterval> | undefined;
  #reminderBusy = false;
  /** The open consent question: the next typed line answers it, nothing earlier. */
  #answer: ((event: LineEvent) => void) | undefined;
  /** The question whose queued input is being drained after a read-only usage display. */
  #readingUsage: PendingUsageRead | undefined;
  #localAbort: AbortController | undefined;
  /** Questions being prepared or open, of any kind; at most one shows at a time. */
  #asking = 0;
  /** The latest fresh-input barrier; barriers run one at a time. */
  #barrier: Promise<unknown> = Promise.resolve();
  #wakeOnceSession: number | null = null;
  /** Advanced each time the host enters standby, so late wake answers stay bound to their arm. */
  #standbyGeneration = 0;

  constructor(
    ports: CliPorts,
    input: TerminalInput,
    options: {
      readonly voice: ProviderSelection;
      readonly wakeAvailable: boolean;
      readonly timerReconnect: boolean;
      readonly handsFree: boolean;
      readonly memory: ConversationMemory | undefined;
      readonly permissions: PermissionStore;
      readonly checkInCue: CheckInCue;
      readonly jobs: OwnerJobsOptions;
    },
  ) {
    this.#ports = ports;
    this.#input = input;
    this.#voice = options.voice;
    this.#wakeAvailable = options.wakeAvailable;
    this.#handsFree = options.handsFree;
    this.#timerReconnect = options.handsFree && options.timerReconnect;
    this.#memory = options.memory;
    this.#permissions = options.permissions;
    this.#protectedJobs = options.jobs.desktop !== undefined && options.jobs.host === undefined;
    this.#desktop = options.jobs.desktop;
    this.#profilePath = options.jobs.profilePath;
    this.#screen = new Screen(ports.stdout, options.voice, options.checkInCue, () => !this.#stopping && !this.#handsFree);
    this.#jobs = new OwnerJobs(options.jobs, {
      disclosable: () => this.#jobsDisclosable(),
      line: (text) => {
        this.#screen.line(text);
      },
      confirm: (question, signal) => this.#askJob(question, signal),
      drained: (ms) => this.#screen.drained(ms),
      showPrivate: (texts) => this.#screen.showPrivate(texts),
      pause: () => this.#host?.pause(),
      announceVoiceTimer: (authority, cue) => this.#announceTimer(authority, cue),
      timerAlert: (authority, cue, localFallback) => this.#host?.timerAlert(authority, cue, localFallback) ?? false,
    });
    this.#stopped = new Promise((resolve) => {
      let requested = false;
      this.#requestStop = (cause) => {
        if (!requested) {
          requested = true;
          this.#stopping = true;
          this.#clearTimerFallback();
          this.#clearTimerClarification();
          this.#abortTimerFeedback();
          this.#retireCoach();
          this.#jobs.close();
          this.#localAbort?.abort();
          this.#desktopCleanup?.();
          this.#desktopCleanup = undefined;
          resolve(cause);
        }
      };
    });
    const desktop = options.jobs.desktop;
    if (desktop !== undefined) {
      try {
        this.#desktopCleanup = desktop.authority.subscribe((change) => {
          if (change !== "changed") {
            this.#clearTimerClarification();
            this.#abortTimerFeedback();
          }
        });
      } catch {
        this.#desktopCleanup = undefined;
      }
    }
    this.consentPrompt = {
      askConnection: (destination, signal) => this.#askConsent(destination, signal),
    };
  }

  #clearTimerClarification(): void {
    const current = this.#clarification;
    if (current === undefined) return;
    this.#clarification = undefined;
    clearTimeout(current.timer);
  }

  #setTimerClarification(pending: TimerClarification, session: number): void {
    this.#clearTimerClarification();
    this.#clarificationAsked++;
    const askedAt = performance.now();
    const timer = setTimeout(() => {
      if (this.#clarification?.timer === timer) this.#clarification = undefined;
    }, TIMER_ANSWER_TTL_MS);
    timer.unref();
    this.#clarification = { pending, session, askedAt, expiresAt: askedAt + TIMER_ANSWER_TTL_MS, timer };
  }

  /** Trusted observation for the conversation host's bounded continuation window. */
  readonly incompleteSpeech = (text: string): boolean => {
    const pending = this.#clarification;
    if (pending !== undefined) {
      if (performance.now() >= pending.expiresAt) {
        this.#clearTimerClarification();
      } else if (!/\btimer\b/u.test(text)) {
        const answer = resolveTimerClarification(pending.pending, text);
        if (answer.kind === "clarify") return true;
      }
    }
    return isIncompleteTimerSpeech(text);
  };

  async serve(host: ConversationHost, controlPath: string, standby: boolean): Promise<number> {
    this.#host = host;
    const display = this.#display(host);
    const served = await serveControl(controlPath, {
      parse: parseControlRequest,
      handle: (request) => this.execute(request.command),
    });
    if (!served.ok) {
      this.#ports.stderr.line(PATH_ERROR_TEXT[served.error.code]);
      await withDeadline(host.shutdown(), SHUTDOWN_MS);
      return 1;
    }
    const stopListening = this.#input.listen((event) => {
      this.#onLine(event);
    });
    const removeSignals = this.#watchProcess();
    this.#screen.line(`Jarvis is running with ${routeLabel(this.#voice)}.`);
    this.#screen.line(limitLine(host.usage()));
    if (this.#memory !== undefined) this.#screen.line(this.#memory.sharing
      ? `Conversation memory on. Text saved locally. Relevant excerpts shared with ${routeLabel(this.#voice)}. Manage with jarvis conversations.`
      : "Conversation memory on. Text saved locally only. Manage with jarvis conversations.");
    this.#screen.line(standby
      ? "Wait for the ready tone, then say “Hey Jarvis”. Wait for the connected sound before speaking."
      : "Press Enter to talk. For wake listening and sounds, restart with jarvis run --standby.");
    this.#screen.line("Type help for commands, or quit to stop. Spoken: “sleep”, “stop talking”.");
    if (this.#timerReconnect) {
      this.#screen.line("Timer voice for this run shares start, cancellation and finish events with " + routeLabel(this.#voice) +
        ". A finish in standby can reopen your microphone and start a billable conversation without a wake word. Choose process or always for wake, conversation and connection to allow automatic starts. Say sleep to end the call.");
    }
    this.#jobs.announceGuidance();
    this.#moduleGuidance();
    if (standby) {
      const result = await this.#enableStandby(host);
      if (result.kind === "refused") {
        this.#screen.line(REFUSAL_TEXT[result.reason]);
      }
    }

    if (this.#reminderTimer === undefined) {
      this.#reminderTimer = setInterval(() => {
        void this.#deliverReminder(host).catch(() => undefined);
      }, 1000);
      this.#reminderTimer.unref();
      // Later runs/wakes retrieve any due notices immediately under the same consent.
      void this.#deliverReminder(host).catch(() => undefined);
    }
    const cause = await this.#stopped;
    this.#screen.line("Shutting down…");
    // Independent jobs stop before the profile lease is released; voice sleep never stops them.
    const [closed, jobsClosed, coachClosed] = await Promise.all([
      withDeadline(host.shutdown(), SHUTDOWN_MS),
      withDeadline(this.#jobs.closed, SHUTDOWN_MS),
      this.#coachWork === undefined || withDeadline(this.#coachWork, SHUTDOWN_MS),
    ]);
    const permissionsSettled = await withDeadline(this.#permissions.settled(), PERMISSION_SETTLE_MS);
    await withDeadline(display, DISPLAY_DRAIN_MS);
    await served.server.close();
    stopListening();
    this.#input.close();
    removeSignals();
    if (!closed || !jobsClosed || !coachClosed) {
      this.#screen.line("Shutdown did not finish in time. Jarvis is exiting anyway.");
      return 1;
    }
    if (!permissionsSettled) {
      this.#screen.line("Permission finalization did not finish in time. Interrupted choices will be restored before their next use.");
      return 1;
    }
    this.#screen.line("Jarvis stopped.");
    return cause === "fault" ? EXIT_FAULT : 0;
  }

  showInputVolume(status: InputVolumeStatus): void {
    switch (status.kind) {
      case "applied":
        this.#screen.line("Applied this input's saved volume. Jarvis will restore it only if you have not changed it manually.");
        return;
      case "restored":
        this.#screen.line("Input volume restored after microphone release; mute and routing were not changed.");
        return;
      case "skipped":
        this.#screen.line(`Automatic input volume was skipped (${volumeReason(status.reason)}). Conversation continues unchanged.`);
        return;
      case "restore_skipped":
        this.#screen.line(`Input volume was not restored (${volumeReason(status.reason)}). Check your system input level.`);
        return;
    }
  }

  wakeReady(): void {
    const status = this.#host?.status();
    if (status?.state === "standby" && !status.muted && !status.shutDown) {
      this.#screen.wakeReady();
    }
  }

  wakeCaptureReleased(session: number | null): void {
    if (session !== null && this.#permissions.finish("wake")) {
      this.#wakeOnceSession = session;
    }
  }

  leaveSpentWakeStandby(session: number): void {
    if (this.#wakeOnceSession === session) {
      void this.#host?.leaveStandby();
    }
  }

  /** A closed vocabulary of committed events, never titles, ids or module-provided text. */
  timerVoice(): Pick<LocalCapabilities, "timerVoice"> {
    if (!this.#timerReconnect || this.#coach !== undefined || !this.#capabilities.timer ||
        this.#desktop?.authority.allowsVoice("timer") !== true) return {};
    return { timerVoice: {
      greeting: this.#timerOpening,
      attach: (send) => { this.#timerSend = send; },
    } };
  }

  timerVoiceEvent(event: ConversationEvent): void {
    if (event.type === "state" && event.state === "connecting") {
      this.#actionGate = false;
      this.#actionEpoch++;
    }
    if (event.type === "state" && event.state === "active" && this.#host !== undefined &&
        this.#timerSession !== undefined && this.#timerSession.session === event.session) {
      this.#awaitAnnouncement(this.#host, event.session, this.#timerSession.authority, "timer-elapsed");
    }
    if (event.type === "state" && event.state === "revoking") {
      this.#timerSend = undefined;
      this.#timerSession = undefined;
      this.#clearTimerFallback();
    }
    if (event.type === "control" || (event.type === "activity" &&
        (event.activity === "assistant-audible" || event.activity === "user-speech-started"))) this.#clearTimerFallback();
  }

  #clearTimerFallback(): void {
    clearTimeout(this.#timerFallback);
    this.#timerFallback = undefined;
  }

  #awaitAnnouncement(host: ConversationHost, session: number, authority: AbortSignal, cue: TimerCue): void {
    this.#clearTimerFallback();
    this.#timerFallback = setTimeout(() => {
      this.#timerFallback = undefined;
      if (host.status().session !== session || authority.aborted || !this.#jobsDisclosable() ||
          this.#desktop?.authority.allowsVoice("timer") !== true) return;
      if (host.timerAlert(authority, cue, true)) {
        // A late paraphrase must not repeat the fallback. Fresh speech releases the gate.
        this.#beginTrustedActionTurn();
      } else this.#screen.line("Timer update is shown in the terminal. Voice playback is unconfirmed.");
    }, 3_500);
    this.#timerFallback.unref();
  }

  #announceTimer(authority: AbortSignal, cue: TimerCue): boolean {
    const host = this.#host;
    if (!this.#timerReconnect || host === undefined || authority.aborted || this.#coach !== undefined ||
        !this.#jobsDisclosable() || this.#desktop?.authority.allowsVoice("timer") !== true) return false;
    const event = cue === "timer-started" ? "started" : cue === "timer-cancelled" ? "cancelled" :
      cue === "timer-complete" ? "finished" : undefined;
    if (event === undefined) return false;
    const status = host.status();
    if (status.state === "active" && status.session !== null) {
      if (this.#timerFallback !== undefined && event !== "finished") return false;
      if (event === "finished") this.#clearTimerFallback();
      try {
        if (!this.#timerSend?.(event)) return false;
      } catch { return false; }
      // Only an accepted event from the module can release the action-turn playback gate.
      this.#actionGate = false;
      this.#actionEpoch++;
      this.#awaitAnnouncement(host, status.session, authority, cue);
      return true;
    }
    if (event !== "finished" || this.#timerConnecting || !this.#canReconnect(host, authority)) return false;
    // Keep an independent audible alarm even when the provider never starts.
    if (!host.timerAlert(authority, "timer-expired", true)) return false;
    this.#timerConnecting = true;
    void this.#reconnectTimer(host, authority).catch(() => {
      if (!authority.aborted) this.#screen.line("Timer finished. Voice reconnect was unavailable.");
    }).finally(() => { this.#timerConnecting = false; });
    return true;
  }

  #canReconnect(host: ConversationHost, authority: AbortSignal): boolean {
    return !authority.aborted && this.#jobsDisclosable() && this.#coach === undefined &&
      restingIn(host.status(), "standby") && !host.startsExhausted && this.#capabilities.timer &&
      this.#desktop?.authority.allowsVoice("timer") === true &&
      this.#permissions.reusable("conversation") && this.#permissions.reusable("wake") &&
      host.consent.covers({ role: "voice", ...this.#voice });
  }

  async #reconnectTimer(host: ConversationHost, authority: AbortSignal): Promise<void> {
    const generation = this.#standbyGeneration;
    const expires = performance.now() + 5_000;
    await host.outsideCueDone();
    if (generation !== this.#standbyGeneration || !this.#canReconnect(host, authority)) return;
    await this.localCapabilities();
    if (generation !== this.#standbyGeneration || performance.now() >= expires || !this.#canReconnect(host, authority)) return;
    this.#screen.line("Reopening the microphone for your Timer conversation…");
    // The provider resolver samples this synchronously for exactly one start.
    this.#timerOpening = true;
    try {
      const result = host.start();
      if (!result.accepted) return;
      if (host.status().session !== result.session) return;
      this.#timerSession = { session: result.session, authority };
      const stop = (): void => {
        if (this.#timerSession?.session === result.session && host.status().session === result.session) void host.stop();
      };
      authority.addEventListener("abort", stop, { once: true });
      const detach = host.onSessionEnd((id) => {
        if (id !== result.session) return;
        authority.removeEventListener("abort", stop);
        detach();
      });
      if (authority.aborted) stop();
    } finally { this.#timerOpening = false; }
  }

  /** Engine-initiated wake start crosses the same local rule as manual and control start. */
  async authorizeWakeConversation(): Promise<boolean> {
    const host = this.#host;
    if (host === undefined || host.startsExhausted || this.#coach !== undefined) {
      return false;
    }
    // A real hands-free wake bypasses #startConversation: refresh the same capability view here
    // and fail closed, so stale installed/revoked authority never reaches this connection.
    try {
      await this.localCapabilities();
    } catch {
      return false;
    }
    if (this.#wakeRefreshClosed(host)) {
      return false;
    }
    const standby = this.#standbyGeneration;
    const permission = await this.#localPermission("conversation");
    if (permission.allowed) {
      // The wake gate forwards immediately only while its standby generation is still current.
      // A released gate drops the late answer and this spent grant cannot transfer elsewhere.
      this.#permissions.finish("conversation");
      return true;
    }
    if (!permission.cancelled) {
      await this.#declineWake(host, standby);
    }
    // Otherwise the host gate disarms the spent detector if it is still current.
    return false;
  }

  #wakeRefreshClosed(host: ConversationHost): boolean {
    return this.#stopping || this.#coach !== undefined || host.startsExhausted;
  }

  /**
   * An explicit refusal spent the detector of standby `standby`. Release it once; a one-use wake
   * grant ends here, and only a still-valid process or saved grant arms a fresh detector.
   */
  async #declineWake(host: ConversationHost, standby: number): Promise<void> {
    if (standby !== this.#standbyGeneration || !restingIn(host.status(), "standby")) {
      return; // A newer command owns standby now; the gate drops this stale answer.
    }
    const once = this.#permissions.finish("wake");
    await host.leaveStandby();
    if (standby !== this.#standbyGeneration || !restingIn(host.status(), "disarmed") || host.startsExhausted) {
      return;
    }
    if (once) {
      this.#screen.wakeReleased();
      return;
    }
    // Check the remaining grant without asking: a refusal never becomes a new permission prompt.
    const grant = await this.#permissions.authorize("wake", new AbortController().signal, () => Promise.resolve(false));
    if (grant.allowed && standby === this.#standbyGeneration && this.#localAbort === undefined && restingIn(host.status(), "disarmed")) {
      host.standby();
    }
  }

  standbyEntered(): void {
    this.#standbyGeneration++;
  }

  get standbyGeneration(): number {
    return this.#standbyGeneration;
  }

  voiceStateChanged(): void {
    this.#jobs.invalidate();
    const state = this.#host?.status().state;
    if (state !== "active") {
      this.#clearTimerClarification();
      this.#abortTimerFeedback();
    }
    if (this.#coach !== undefined && !this.#coachCurrent(this.#coach)) this.#retireCoach();
  }

  /** Current cached capability view for synchronous host snapshots; refreshed before starts and wakes. */
  currentCapabilities(): LocalCapabilities { return this.#capabilities; }

  /**
   * Publish the current capability snapshot to a connection. Installed/module facts come from the
   * last refresh; current desktop lock/authority is re-evaluated synchronously so a locked or
   * withdrawn desktop never publishes an available tool flag.
   */
  publishedCapabilities(): LocalCapabilities {
    const desktop = this.#desktop?.authority;
    const tools = this.#capabilities.tools?.map((tool) => {
      const adapter = REVIEWED_INSTALLED_ADAPTERS.find((candidate) => candidate.id === tool.id);
      const entry = adapter === undefined ? undefined : this.#inventory?.entries.find((candidate) => candidate.id === adapter.pin.module);
      if (adapter === undefined || entry === undefined) {
        return Object.freeze({ id: tool.id, label: tool.label, lifetime: tool.lifetime, available: false, reason: tool.reason ?? "unavailable" });
      }
      const state = liveDesktopCapability(entry, desktop, adapter.action);
      return state.available
        ? Object.freeze({ id: tool.id, label: tool.label, lifetime: tool.lifetime, available: true })
        : Object.freeze({ id: tool.id, label: tool.label, lifetime: tool.lifetime, available: false, reason: state.reason });
    });
    return Object.freeze({
      ...this.#capabilities,
      ...(tools === undefined ? {} : { tools: Object.freeze(tools) }),
    });
  }

  voiceControl(): void {
    this.#clearTimerClarification();
    this.#abortTimerFeedback();
  }

  async localCapabilities(): Promise<LocalCapabilities> {
    if (this.#desktop !== undefined) {
      try {
        const destination = Object.freeze({ role: "voice" as const, ...this.#voice });
        const inventory = await buildCapabilityInventory({
          storePath: this.#desktop.storePath,
          destination,
          desktop: this.#desktop.authority,
          handsFree: this.#handsFree,
          providerStatusShared: this.#memory?.sharingTimer === true,
        });
        this.#inventory = inventory;
        // Exact reviewed entries: a different installed adapter must never advertise Timer.
        const timerEntry = inventory.entries.find((entry) => entry.id === REVIEWED_TIMER.id);
        const coachEntry = inventory.entries.find((entry) => entry.id === "english-coach");
        const timer = timerEntry?.installedValid === true;
        const opened = await ModuleStore.open(this.#desktop.storePath);
        const coach = coachEntry?.installedValid === true && opened.ok && await coachAvailable(opened.value);
        this.#capabilities = Object.freeze({
          timer,
          coach,
          handsFree: this.#handsFree,
          ...(inventory.providerTools.length > 0 ? { tools: inventory.providerTools } : {}),
        });
      } catch (error) {
        // Fail closed: never keep a previous capability view after a failed refresh.
        this.#inventory = undefined;
        this.#capabilities = Object.freeze({ timer: false, coach: false, handsFree: this.#handsFree });
        throw error;
      }
    }
    return this.#capabilities;
  }

  #moduleGuidance(): void {
    if (this.#desktop === undefined) return;
    const desktop = this.#desktop.authority;
    const timerEntry = this.#inventory?.entries.find((entry) => entry.id === REVIEWED_TIMER.id);
    const coachEntry = this.#inventory?.entries.find((entry) => entry.id === "english-coach");
    const timerState = timerEntry === undefined ? undefined : liveDesktopCapability(timerEntry, desktop, "timer");
    const coachState = coachEntry === undefined ? undefined : liveDesktopCapability(coachEntry, desktop, "coach");
    const timerAvailable = timerState?.available === true;
    const coachAvailableNow = coachState?.available === true;
    if (timerAvailable) {
      this.#screen.line(desktop.requiresVerification("timer")
        ? 'Timer requires desktop verification. Say “Set a timer for one minute” or type timer 55.'
        : 'Say “Set a timer for one minute”. Voice Timer needs no desktop verification.');
    } else if (timerEntry !== undefined && timerState !== undefined) {
      this.#screen.line(capabilityReasonText({ ...timerEntry, ...timerState }));
    }
    if (coachAvailableNow) {
      this.#screen.line(desktop.requiresVerification("coach")
        ? 'English Coach requires desktop verification. Say “Start English Coach” or type coach while idle.'
        : 'Say “Start English Coach”. Voice Coach needs no desktop verification.');
    } else if (coachEntry !== undefined && coachState !== undefined) {
      this.#screen.line(capabilityReasonText({ ...coachEntry, ...coachState }));
    }
    for (const adapter of REVIEWED_INSTALLED_ADAPTERS) {
      const entry = this.#inventory?.entries.find((candidate) => candidate.id === adapter.pin.module);
      if (entry === undefined) continue;
      const state = liveDesktopCapability(entry, desktop, adapter.action);
      this.#screen.line(state.available ? `${adapter.label}: ${adapter.ownerGuidance}` : capabilityReasonText({ ...entry, ...state }));
    }
    for (const entry of this.#inventory?.entries ?? []) {
      if (entry.kind !== "module" || entry.available) continue;
      this.#screen.line(capabilityReasonText(entry));
    }
    if (timerAvailable || coachAvailableNow) {
      if (this.#handsFree) {
        this.#screen.line("Hands-free until quit. Anyone nearby can request enabled voice actions. A detected lock stops them.");
        if (timerAvailable) {
          this.#screen.line(this.#timerReconnect
            ? "Jarvis can announce Timer events by voice. Keep Jarvis running and ask “How much time is left?”"
            : "Listen for the local start and finish cues. Ask “How much time is left?” Keep Jarvis running.");
          if (this.#memory?.sharingTimer) this.#screen.line("Live Timer status shared with your approved voice model.");
        }
        if (coachAvailableNow) this.#screen.line(`Coach sends lesson instructions to ${routeLabel(this.#voice)} for one new conversation. Charges may apply.`);
      } else this.#screen.line("Review requests here in the terminal. Restart with jarvis run --hands-free to allow these voice commands without codes.");
    }
    if (!timerAvailable || !coachAvailableNow) {
      this.#screen.line("Some voice actions are unavailable. Quit and run jarvis modules help to review setup.");
    }
  }

  timerStatus(): ReturnType<OwnerJobs["timerStatus"]> { return this.#jobs.timerStatus(); }

  capabilityDiagnostics(): Readonly<Record<string, number>> {
    return Object.freeze({
      ...this.#jobs.capabilityDiagnostics(),
      timerClarificationsAsked: this.#clarificationAsked,
      timerClarificationAnswers: this.#clarificationAnswered,
      localProposalTurns: this.#proposalDiag.turns,
      localProposalStale: this.#proposalDiag.stale,
      localProposalUndisclosable: this.#proposalDiag.undisclosable,
      localProposalStatus: this.#proposalDiag.status,
      localProposalTimer: this.#proposalDiag.timer,
      localProposalClarify: this.#proposalDiag.clarify,
      localProposalOther: this.#proposalDiag.other,
      localProposalAmbiguous: this.#proposalDiag.ambiguous,
      localProposalAdapter: this.#proposalDiag.adapter,
    });
  }

  #abortTimerFeedback(): void {
    this.#timerFeedbackAbort?.abort();
    this.#timerFeedbackAbort = undefined;
  }

  /** Clear feedback that belongs to earlier speech without disturbing an open clarification. */
  userSpeechStarted(): void {
    this.#abortTimerFeedback();
    if (this.#actionGate) {
      this.#actionGate = false;
      this.#actionEpoch++;
    }
  }

  /** Provider adapter reads this to suppress ungrounded assistant success/status on local action turns. */
  suppressAssistantOutput(): boolean { return this.#actionGate; }
  localActionEpoch(): number { return this.#actionEpoch; }

  /** Early provider-side candidate check for fresh user transcripts, including splits/failed requests. */
  isLocalActionCandidate(text: string): boolean {
    if (typeof text !== "string" || text.length === 0 || text.length > 256) return false;
    if (parseTimerIntent(text).kind !== "none" || parseSpokenTimerProposal(text) !== null) return true;
    if (isIncompleteTimerSpeech(text)) return true;
    return selectReviewedAdapter(text) !== null || resemblesReviewedAdapterSpeech(text);
  }

  #beginTrustedActionTurn(): void {
    this.#actionGate = true;
    this.#actionEpoch++;
  }

  #noLocalAction(): false {
    this.#actionEpoch++;
    return false;
  }

  #timerUnavailable(signal: AbortSignal, session: number): string {
    this.#beginTrustedActionTurn();
    const entry = this.#inventory?.entries.find((candidate) => candidate.id === REVIEWED_TIMER.id);
    const message = entry === undefined ? "Timer is unavailable in this host." : capabilityReasonText(entry);
    this.#screen.line(message);
    if (this.#handsFree) this.#jobs.timerReply(signal, needsTimerUpgrade(entry) ? "upgrade" : "unavailable", session);
    return message;
  }

  /** Rejected speech can trigger a local explanation, never an action. */
  readonly ambiguousSpeech = ({ session, input, reason }: { readonly session: number; readonly input: string; readonly reason: "overlap" | "noSpeech" | "blocked" }): void => {
    const status = this.#host?.status();
    if (!this.#handsFree || status?.session !== session || status.state !== "active" || !this.#jobsDisclosable()) {
      return;
    }
    const parsed = parseSpokenTimerProposal(input);
    const request = classifyTimerRequest(input);
    if (parsed === null && request.kind === "none" && parseTimerIntent(input).kind === "none") return;
    this.#proposalDiag.ambiguous++;
    this.#abortTimerFeedback();
    const feedback = new AbortController();
    this.#timerFeedbackAbort = feedback;
    if (!this.#capabilities.timer) {
      this.#timerUnavailable(feedback.signal, session);
      return;
    }
    this.#beginTrustedActionTurn();
    this.#jobs.timerReply(feedback.signal, reason === "overlap" ? "ambiguous" : "retry");
  };

  readonly localProposal: LocalProposalHandler = ({ session, input, signal, startedAt, speechStartedAt }) => {
    this.#proposalDiag.turns++;
    const status = this.#host?.status();
    if (signal.aborted || status?.session !== session || status.state !== "active") {
      this.#proposalDiag.stale++;
      this.#clearTimerClarification();
      return this.#noLocalAction();
    }
    const pending = this.#clarification;
    if (pending !== undefined) {
      const fresh = speechStartedAt !== undefined && speechStartedAt >= pending.askedAt && startedAt >= pending.askedAt;
      if (pending.session !== session || performance.now() >= pending.expiresAt || !fresh) {
        this.#clearTimerClarification();
        if (!fresh) return this.#noLocalAction();
      }
    }
    if (!this.#jobsDisclosable()) {
      this.#proposalDiag.undisclosable++;
      this.#clearTimerClarification();
      return this.#noLocalAction();
    }
    const recall = this.#memory?.recall(input, signal);
    if (recall !== undefined) {
      this.#clearTimerClarification();
      if (recall === null) this.#screen.line("No matching saved conversation.");
      else this.#screen.showPrivate([`Conversation · ${recall.day} · ${recall.category}`, memoryData((recall.request || recall.title).slice(0, 500))]);
      return true;
    }
    if (this.#jobs.timerTargetClarificationActive() &&
        this.#jobs.answerTimerTarget(input, signal, session, startedAt, speechStartedAt)) {
      this.#clearTimerClarification();
      this.#beginTrustedActionTurn();
      return true;
    }
    const active = this.#clarification;
    if (active !== undefined && !/\btimer\b/u.test(input)) {
      this.#clearTimerClarification();
      const answer = resolveTimerClarification(active.pending, input);
      if (answer.kind === "start") {
        this.#clarificationAnswered++;
        this.#beginTrustedActionTurn();
        this.#jobs.localProposal(answer.seconds, signal, this.#handsFree ? "hands-free" : "review", this.#memory?.timerOutcome(session));
        return true;
      }
      if (answer.kind === "clarify") {
        if (this.#handsFree && this.#capabilities.timer) {
          this.#setTimerClarification(answer.pending, session);
          this.#jobs.timerReply(signal, "clarify-unit", session);
          return true;
        }
        return this.#noLocalAction();
      }
      if (answer.kind === "refused") {
        if (this.#handsFree && this.#capabilities.timer) {
          this.#memory?.timerOutcome(session)?.("Timer request not recognized. Nothing started.");
          this.#jobs.timerReply(signal, "refused", session);
          return true;
        }
        return this.#noLocalAction();
      }
      // Unrelated text cancels the open question and continues through ordinary handling.
    } else if (active !== undefined) {
      this.#clearTimerClarification();
    }
    const intent = parseTimerIntent(input);
    if (intent.kind !== "none") {
      const mode = this.#handsFree ? "hands-free" : "review";
      if (!this.#capabilities.timer) {
        // A recognized action turn stays local even when the reviewed module is unavailable:
        // the host reports the real reason and never lets a model guess an outcome.
        this.#proposalDiag.timer++;
        this.#clearTimerClarification();
        const message = this.#timerUnavailable(signal, session);
        this.#memory?.timerOutcome(session)?.(message);
        return true;
      }
      if (intent.kind === "start") {
        this.#proposalDiag.timer++;
        this.#clearTimerClarification();
        this.#beginTrustedActionTurn();
        this.#jobs.localTimerIntent(intent, signal, mode, this.#memory?.timerOutcome(session), session);
        return true;
      }
      if (intent.kind === "status" || intent.kind === "cancel" || intent.kind === "list") {
        this.#proposalDiag.status++;
        this.#clearTimerClarification();
        this.#beginTrustedActionTurn();
        this.#jobs.localTimerIntent(intent, signal, mode, this.#memory?.timerOutcome(session), session);
        return true;
      }
      if (intent.kind === "clarify-duration" || intent.kind === "clarify-unit") {
        if (this.#handsFree) {
          this.#proposalDiag.clarify++;
          this.#beginTrustedActionTurn();
          this.#setTimerClarification(
            intent.kind === "clarify-unit" ? { kind: "unit", amount: intent.amount } : { kind: "duration" },
            session,
          );
          this.#jobs.timerReply(signal, intent.kind, session);
          return true;
        }
      }
      if (intent.kind === "refused" && this.#handsFree) {
        this.#memory?.timerOutcome(session)?.("Timer request not recognized. Nothing started.");
        this.#beginTrustedActionTurn();
        this.#jobs.timerReply(signal, "refused", session);
        return true;
      }
    }
    const timer = parseSpokenTimerProposal(input);
    if (timer !== null && this.#capabilities.timer) {
      this.#proposalDiag.timer++;
      this.#beginTrustedActionTurn();
      this.#jobs.localProposal(timer.seconds, signal, this.#handsFree ? "hands-free" : "review", this.#memory?.timerOutcome(session));
      return true;
    }
    const selectedAdapter = selectReviewedAdapter(input);
    if (selectedAdapter !== null) {
      const entry = this.#inventory?.entries.find((candidate) => candidate.id === selectedAdapter.adapter.pin.module);
      this.#clearTimerClarification();
      this.#proposalDiag.adapter++;
      this.#beginTrustedActionTurn();
      if (entry?.installedValid === true) {
        this.#jobs.localAdapterProposal(selectedAdapter.adapter.id, selectedAdapter.fields, signal, this.#handsFree ? "hands-free" : "review");
        return true;
      }
      this.#screen.line(entry === undefined ? `${selectedAdapter.adapter.label} is unavailable in this host.` : capabilityReasonText(entry));
      return true;
    }
    if (!this.#capabilities.coach || input.length > 160 || /[\p{Cc}\p{Cf}]/u.test(input)) {
      this.#proposalDiag.other++;
      return this.#noLocalAction();
    }
    const phrase = withoutJarvisAddress(input.trim().toLowerCase().replace(/ +/gu, " "));
    if (!/^(?:(?:can|could|would) you )?(?:please )?(?:start|use|select|switch to|open) (?:the )?english coach(?: (?:mode|session))?(?:,? please)?[.!?]?$/u.test(phrase)) {
      this.#proposalDiag.other++;
      return this.#noLocalAction();
    }
    this.#requestCoach({ session, signal });
    return true;
  };

  get pendingCoach(): Promise<void> | undefined {
    return this.#coachWork;
  }

  async closeJobs(): Promise<void> {
    if (this.#reminderTimer !== undefined) {
      clearInterval(this.#reminderTimer);
      this.#reminderTimer = undefined;
    }
    this.#reminderStore?.close();
    this.#reminderStore = undefined;
    this.#clearTimerClarification();
    this.#abortTimerFeedback();
    this.#desktopCleanup?.();
    this.#desktopCleanup = undefined;
    this.#retireCoach();
    this.#jobs.close();
    await this.#jobs.closed;
  }

  turnChanged(): void {
    this.#jobs.turnChanged();
  }

  /** Claim and show at most one due reminder during a private, unlocked, unmuted, non-question moment. */
  async #deliverReminder(host: ConversationHost): Promise<void> {
    if (this.#stopping || this.#reminderBusy) return;
    const status = host.status();
    if (status.muted || status.shutDown || !this.#reminderDeliveryAllowed()) return;
    this.#reminderBusy = true;
    try {
      const config = await readReminderConfig(this.#profilePath);
      if (config?.enabled !== true) return;
      if (!this.#reminderDeliveryAllowed()) return;
      this.#reminderStore ??= await ReminderStore.open(this.#profilePath);
      if (!this.#reminderDeliveryAllowed()) return;
      deliverOneDue(this.#reminderStore, Date.now(), config, (reminder) => {
        if (this.#stopping || !this.#reminderDeliveryAllowed()) return false;
        return this.#screen.showPrivate([`Reminder: ${terminalSafe(reminder.label)}`]) === "written";
      }, {
        beforeDisplay: () => !this.#stopping && this.#reminderDeliveryAllowed(),
      });
    } finally {
      this.#reminderBusy = false;
    }
  }

  /** Private reminder output additionally requires verified current desktop authority. */
  #reminderDeliveryAllowed(): boolean {
    return this.#jobsDisclosable() && (this.#desktop === undefined || this.#desktop.authority.available());
  }

  /** Job data may reach the terminal only now: no question, no mute, no lock, not stopping. */
  #jobsDisclosable(): boolean {
    const status = this.#host?.status();
    return (
      this.#ports.stdout.privateTerminal &&
      status !== undefined &&
      !status.muted &&
      !status.shutDown &&
      !this.#stopping &&
      (this.#desktop === undefined || this.#desktop.authority.lockReason() !== "locked") &&
      this.#asking === 0 &&
      this.#answer === undefined &&
      this.#readingUsage === undefined &&
      this.#localAbort === undefined
    );
  }

  /** The command contract, shared by the terminal and the control socket. */
  async execute(command: SessionCommand): Promise<CommandResponse> {
    const host = this.#host;
    if (host === undefined) {
      throw new Error("not serving");
    }
    const result = await this.#result(host, command);
    return { result, status: statusView(this.#voice, host.status()) };
  }

  async #result(host: ConversationHost, command: SessionCommand): Promise<CommandResult> {
    const done: CommandResult = { kind: "done" };
    switch (command) {
      case "start": {
        if (this.#coach !== undefined) return { kind: "refused", reason: "busy" };
        return this.#startConversation(host, () => host.start());
      }
      case "stop":
        this.#clearTimerClarification();
        this.#abortTimerFeedback();
        this.#retireCoach();
        this.#jobs.withdrawQuestion();
        this.#localAbort?.abort();
        await host.stop();
        return done;
      case "stop-talking":
        this.#clearTimerClarification();
        this.#abortTimerFeedback();
        this.#jobs.turnChanged();
        return host.stopTalking() ? done : { kind: "refused", reason: "no_conversation" };
      case "mute":
        this.#clearTimerClarification();
        this.#abortTimerFeedback();
        this.#retireCoach();
        this.#jobs.invalidate();
        this.#jobs.withdrawQuestion();
        this.#localAbort?.abort();
        if (host.status().standby && this.#permissions.finish("wake")) {
          // Core unmute restores an armed standby. Disarm a spent one-use grant first so it
          // cannot reopen; process and saved wake grants keep their documented resume behavior.
          await host.leaveStandby();
        }
        await host.mute();
        return done;
      case "unmute":
        if (host.status().shutDown) {
          return { kind: "refused", reason: "shut_down" };
        }
        this.#jobs.invalidate();
        host.unmute();
        return done;
      case "standby":
        return this.#enableStandby(host);
      case "status":
        return done;
      case "usage":
        return { kind: "usage", usage: host.usage() };
      case "diagnostics":
        return { kind: "diagnostics", diagnostics: diagnosticsView(host.diagnostics()) };
      case "shutdown":
        this.#clearTimerClarification();
        this.#abortTimerFeedback();
        this.#retireCoach();
        this.#jobs.withdrawQuestion();
        this.#localAbort?.abort();
        // After this answer is sent: the socket closes only once the host has shut down.
        setImmediate(() => {
          this.#requestStop("command");
        });
        return { kind: "shutting_down" };
    }
  }

  async #enableStandby(host: ConversationHost): Promise<CommandResult> {
    if (this.#coach !== undefined) return { kind: "refused", reason: "busy" };
    if (host.startsExhausted) {
      return { kind: "refused", reason: "usage_exhausted" };
    }
    if (!this.#wakeAvailable) {
      return { kind: "refused", reason: "no_wake" };
    }
    const before = host.status();
    if (before.shutDown || before.muted || before.state !== "disarmed") {
      return {
        kind: "refused",
        reason: before.shutDown ? "shut_down" : before.muted ? "muted" : "busy",
      };
    }
    const permission = await this.#localPermission("wake");
    if (!permission.allowed) {
      return { kind: "refused", reason: permission.cancelled ? "interrupted" : "permission_denied" };
    }
    if (host.standby()) {
      return { kind: "done" };
    }
    if (permission.newOnce) {
      this.#permissions.finish("wake");
    }
    const status = host.status();
    return { kind: "refused", reason: status.shutDown ? "shut_down" : status.muted ? "muted" : "busy" };
  }

  async #startConversation(host: ConversationHost, start: () => ReturnType<ConversationHost["startCoach"]>, signal?: AbortSignal): Promise<CommandResult> {
    // Refresh the single capability view before each new connection snapshot (serialized, never
    // concurrent with module verification inside a Coach selection).
    await this.localCapabilities().catch(() => undefined);
    const status = host.status();
    if (status.shutDown || status.muted || (status.state !== "disarmed" && status.state !== "standby")) {
      return { kind: "refused", reason: status.shutDown ? "shut_down" : status.muted ? "muted" : "busy" };
    }
    if (host.startsExhausted) return { kind: "refused", reason: "usage_exhausted" };
    if (signal?.aborted === true) return { kind: "refused", reason: "interrupted" };
    const permission = await this.#localPermission("conversation", signal);
    if (!permission.allowed) return { kind: "refused", reason: permission.cancelled ? "interrupted" : "permission_denied" };
    const started = signal !== undefined && wasAborted(signal) ? { accepted: false, reason: "interrupted" } as const : start();
    if (permission.newOnce || started.accepted) this.#permissions.finish("conversation");
    return started.accepted ? { kind: "started", session: started.session } :
      { kind: "refused", reason: started.reason === "coach_unavailable" ? "interrupted" : started.reason };
  }

  #coachCurrent(request: CoachRequest): boolean {
    const status = this.#host?.status();
    return this.#coach === request && !request.abort.signal.aborted && Date.now() < request.expiresAt &&
      !this.#stopping && this.#input.interactive && !this.#input.closed && this.#ports.stdout.privateTerminal &&
      this.#desktop !== undefined && (request.handsFree ? this.#desktop.authority.allowsVoice("coach") : this.#desktop.authority.available()) &&
      status !== undefined && !status.shutDown && !status.muted &&
      (request.claiming || (request.origin !== undefined
        ? !request.origin.signal.aborted && status.state === "active" && status.session === request.origin.session
        : request.session === undefined
        ? status.session === null && (status.state === "disarmed" || status.state === "standby")
        : status.session === request.session));
  }

  #retireCoach(): void {
    const request = this.#coach;
    if (request === undefined) return;
    this.#coach = undefined;
    request.dispose();
    request.abort.abort();
    request.selection?.close();
  }

  #requestCoach(origin?: SpokenOrigin): void {
    const host = this.#host;
    const desktop = this.#desktop;
    const handsFree = this.#handsFree && origin !== undefined;
    if (desktop === undefined || !(handsFree ? desktop.authority.allowsVoice("coach") : desktop.authority.available())) {
      this.#screen.line(desktop?.authority.guidance() ?? "Coach needs a verified local graphical desktop and private terminal. Check the Linux gjs lock helper and restart Jarvis; there is no override.");
      return;
    }
    const status = host?.status();
    if (host === undefined || status === undefined || this.#coach !== undefined || this.#coachWork !== undefined || !this.#jobsDisclosable() ||
        (origin === undefined ? status.session !== null || !["disarmed", "standby"].includes(status.state)
          : origin.signal.aborted || status.session !== origin.session || status.state !== "active") || host.startsExhausted) {
      this.#screen.line("Coach needs an idle, unmuted owner with remaining voice starts and no pending question. Review status and usage, then try again.");
      return;
    }
    const request: CoachRequest = { origin, handsFree, abort: new AbortController(), expiresAt: Date.now() + 120_000,
      approved: false, claiming: false, session: undefined, selection: undefined, dispose: () => undefined };
    this.#coach = request;
    const changed = (): void => { if (this.#coach === request && !this.#coachCurrent(request)) this.#retireCoach(); };
    const unsubscribe = desktop.authority.subscribe(changed);
    origin?.signal.addEventListener("abort", changed, { once: true });
    const expiry = setTimeout(() => { if (this.#coach === request) this.#retireCoach(); }, Math.max(0, request.expiresAt - Date.now()));
    const terminal = setInterval(changed, 250);
    request.dispose = () => { origin?.signal.removeEventListener("abort", changed); unsubscribe(); clearTimeout(expiry); clearInterval(terminal); };
    this.#coachWork = this.#prepareCoach(host, request, desktop.storePath).catch(() => {
      if (this.#coach !== request) return;
      this.#retireCoach();
      this.#screen.line("Coach could not start. Check the reviewed installation and selected voice route. Nothing is retried.");
    }).finally(() => {
      this.#coachWork = undefined;
      if (this.#coach === request && request.session === undefined) this.#retireCoach();
    });
  }

  async #prepareCoach(host: ConversationHost, request: CoachRequest, storePath: string): Promise<void> {
    if (!this.#coachCurrent(request)) return;
    const destination: ProviderDestination = Object.freeze({ role: "voice", ...this.#voice });
    const approved = request.handsFree || await this.#askJob({
      lines: [request.origin === undefined ? "Start one English Coach practice conversation?" : "End this conversation and start one English Coach practice conversation?",
        `Module: ${REVIEWED_COACH.id}`, `Version: ${REVIEWED_COACH.version}`, `Artifact SHA-256: ${REVIEWED_COACH.sha256}`,
        `Destination: ${destination.role} / ${routeLabel(destination)}`,
        "The reviewed teaching instructions and normal voice session data will be sent to this exact destination. Provider charges may apply.",
        "This choice covers one session, at most 120 seconds including preparation and approval. Ordinary shorter limits still apply.",
        "Your current conversation memory settings apply. This grants no future Coach default.",
        "Microphone permission and hosted connection permission apply separately, including their ordinary saved policies. Neither approves Coach.",
        "Stop, mute, quit, desktop lock or withdrawal cancels this practice. Data already sent cannot be recalled."],
      prompt: "", word: "coach", accepted: "Coach selected once. Installation verification and ordinary voice permissions still apply.",
      declined: "Coach declined. No conversation was started.", withdrawn: "Coach approval was withdrawn. No replacement conversation will start.",
    }, request.abort.signal);
    if (!approved || !this.#coachCurrent(request)) return;
    request.approved = true;
    const opened = await ModuleStore.open(storePath);
    if (!this.#coachCurrent(request)) return;
    const selected = opened.ok ? await openReviewedCoach({ store: opened.value, destination,
      isAllowed: () => request.approved && this.#coachCurrent(request), signal: request.abort.signal, expiresAt: request.expiresAt }) : null;
    if (selected?.ok !== true) {
      this.#screen.line("English Coach is missing, disabled, changed or unavailable. Quit Jarvis, review jarvis modules status english-coach, install the independently reviewed pinned artifact and enable it. Nothing was started.");
      return;
    }
    request.selection = selected.session;
    if (!this.#coachCurrent(request)) { selected.session.close(); return; }
    if (request.origin !== undefined) {
      request.origin = undefined;
      request.claiming = true;
      try { await host.stop(); }
      finally { request.claiming = false; }
      if (!this.#coachCurrent(request)) return;
    }
    const result = await this.#startConversation(host, () => {
      if (!this.#coachCurrent(request)) return { accepted: false, reason: "coach_unavailable" };
      request.claiming = true;
      try {
        const started = host.startCoach(selected.session);
        if (started.accepted) request.session = started.session;
        return started;
      } finally { request.claiming = false; }
    }, request.abort.signal);
    if (result.kind !== "started") this.#screen.line("Coach was not started. Review status, usage and ordinary voice permissions, then type coach for a fresh request. Nothing is retried.");
  }

  async #localPermission(use: MicrophoneUse, authority?: AbortSignal): Promise<LocalAuthorization> {
    if (this.#localAbort !== undefined || this.#readingUsage !== undefined) {
      return { allowed: false, cancelled: true };
    }
    const pending = new AbortController();
    this.#jobs.invalidate();
    this.#localAbort = pending;
    const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(LOCAL_ANSWER_MS), ...(authority === undefined ? [] : [authority])]);
    try {
      let selected: PermissionAnswer | undefined;
      const result = await this.#permissions.authorize(use, signal, async (answerSignal) => {
        selected = await this.#askLocal(use, answerSignal);
        return selected;
      });
      if (result.allowed) {
        if (result.saved) {
          this.#screen.line(
            use === "wake"
              ? "Saved wake standby permission for future launches. Revoke with: jarvis permissions revoke wake"
              : "Saved this conversation microphone choice. Review it with: jarvis permissions list",
          );
        } else if (use === "wake" && selected === "once") {
          this.#screen.line("Wake standby approved once. It ends when this listener is released.");
        } else if (use === "wake" && selected === "process") {
          this.#screen.line("Wake standby approved until Jarvis stops; it can listen again after each conversation in this run.");
        }
      }
      return result.allowed
        ? { allowed: true, newOnce: result.newOnce }
        : { allowed: false, cancelled: wasAborted(signal) };
    } catch (error) {
      if (!(error instanceof PermissionStorageError)) {
        throw error;
      }
      this.#screen.line("The new permission could not be saved. The requested action was not approved.");
      return { allowed: false, cancelled: false };
    } finally {
      if (this.#localAbort === pending) {
        this.#localAbort = undefined;
      }
    }
  }

  async #display(host: ConversationHost): Promise<void> {
    for await (const event of host.events()) {
      if (event.type === "fault" && event.source === "playback" && this.#stopping) continue;
      this.#screen.show(event);
      // After the event's own lines were queued, so a notice never races them.
      this.#jobs.noticeOpportunity();
      if (event.type === "ended" && event.session === this.#wakeOnceSession) {
        this.#wakeOnceSession = null;
        const status = host.status();
        if (
          this.#wakeAvailable &&
          this.#answer === undefined &&
          status.state === "disarmed" &&
          !status.standby &&
          !status.muted &&
          !status.shutDown &&
          !host.startsExhausted &&
          showsSpentWakeGuidance(event.reason)
        ) {
          this.#screen.wakeReleased();
        }
      }
    }
  }

  #onLine(event: LineEvent): void {
    if (event.kind === "line") {
      const urgent = urgentCommand(event.text);
      if (urgent !== undefined) {
        this.#dispatch(urgent);
        return;
      }
    }
    if (this.#protectedJobs && event.kind === "line" && this.#rejectPaste(event.text)) {
      this.#answer?.({ kind: "overlong" });
      return;
    }
    const answer = this.#answer;
    if (answer !== undefined) {
      if (event.kind === "line" && event.text.trim().toLowerCase() === "usage") {
        void this.#readDuringQuestion(answer, async () => responseLines("usage", await this.execute("usage")));
        return;
      }
      if (event.kind === "line" && isJobsCommand(event.text)) {
        // Refused without reading its arguments; pasted answers after it are drained the same way.
        void this.#readDuringQuestion(answer, () => Promise.resolve([JOB_TEXT.duringQuestion]));
        return;
      }
      if (this.#readingUsage?.answer === answer && event.kind !== "end") {
        return;
      }
      answer(event);
      return;
    }
    if (event.kind === "end") {
      this.#requestStop("input_closed");
      return;
    }
    if (event.kind === "overlong") {
      this.#screen.line("That line is too long. Type help for commands.");
      return;
    }
    if (isJobsCommand(event.text)) {
      this.#jobs.command(event.text);
      return;
    }
    const word = event.text.trim().toLowerCase();
    if (event.text === "coach") {
      this.#requestCoach();
      return;
    }
    if (/^timer(?:\s|$)/u.test(word)) {
      this.#jobs.timerCommand(event.text);
      return;
    }
    if (word === "help") {
      this.#screen.lines(Object.entries(SESSION_COMMANDS).map(([name, text]) => `  ${name.padEnd(13)} ${text}`));
      this.#screen.lines(this.#jobs.helpLines());
      this.#screen.lines(this.#jobs.guidance());
      this.#moduleGuidance();
      this.#screen.line("  Enter alone starts a conversation; quit stops Jarvis.");
      return;
    }
    const typedAdapter = selectTypedAdapterCommand(event.text);
    if (typedAdapter !== null) {
      if (typedAdapter.fields === null) this.#screen.line(`Use ${typedAdapter.adapter.command} <text>, at most 300 printable characters.`);
      else this.#jobs.adapterCommand(typedAdapter.adapter.id, typedAdapter.fields);
      return;
    }
    if (/^agent(?:\s|$)/iu.test(word)) {
      this.#jobs.agentCommand(event.text);
      return;
    }
    const command = word === "" ? "start" : commandNamed(word);
    if (command === undefined) {
      this.#screen.line("Unknown command. Type help for commands.");
      return;
    }
    this.#dispatch(command);
  }

  #rejectPaste(text: string): boolean {
    const unsafe = /[\u0000-\u001f\u007f-\u009f]/u.test(text);
    const marked = this.#pastedInput || unsafe;
    const joined = this.#pasteTail + text;
    const start = joined.lastIndexOf("\u001b[200~");
    const end = joined.lastIndexOf("\u001b[201~");
    if (start >= 0 || /\u001b(?:\[2?0?0?)?$/u.test(joined)) this.#pastedInput = true;
    if (end > start) this.#pastedInput = false;
    this.#pasteTail = this.#pastedInput ? joined.slice(-6) : "";
    return marked;
  }

  /**
   * A read-only line during a question (usage, or the refusal of a jobs command): keep the
   * existing question and timeout, but require fresh input after it.
   */
  async #readDuringQuestion(answer: (event: LineEvent) => void, show: () => Promise<readonly string[]>): Promise<void> {
    const previous = this.#readingUsage;
    if (previous !== undefined && (previous.draining || previous.answer !== answer)) {
      return;
    }
    const read: PendingUsageRead = { answer, draining: true };
    this.#readingUsage = read;
    try {
      const lines = await show();
      if (this.#answer !== answer) {
        return;
      }
      const resume = this.#screen.showReadOnly(lines);
      const fresh = await this.#screen.drained(DISPLAY_DRAIN_MS) && await this.#fresh();
      if (this.#answer === answer) {
        if (fresh) {
          this.#readingUsage = undefined;
          if (!resume()) {
            this.#jobs.withdrawQuestion();
            this.#retireCoach();
          }
        } else {
          this.#blockUsageRead(read);
        }
      }
    } catch {
      this.#blockUsageRead(read);
    } finally {
      if (this.#readingUsage === read && this.#answer !== answer) {
        this.#readingUsage = undefined;
      }
    }
  }

  /** A failed read cannot answer consent. Only an explicit usage retry may drain again. */
  #blockUsageRead(read: PendingUsageRead): void {
    if (this.#answer === read.answer && this.#readingUsage === read) {
      read.draining = false;
      this.#screen.showReadOnly([USAGE_INPUT_BLOCKED]);
    }
  }

  #clearAnswer(): void {
    this.#answer = undefined;
    // An in-flight drain keeps later questions out until its own finally releases it.
    if (this.#readingUsage?.draining !== true) {
      this.#readingUsage = undefined;
    }
  }

  #dispatch(command: SessionCommand): void {
    void this.execute(command).then(
      (response) => {
        // A started conversation and a shutdown report themselves through their own events.
        if (response.result.kind !== "started" && response.result.kind !== "shutting_down") {
          this.#screen.lines(responseLines(command, response));
        }
      },
      () => {
        this.#screen.line("That command failed.");
      },
    );
  }

  /** One input barrier at a time: overlapping barriers would switch terminal modes under each other. */
  #fresh(): Promise<boolean> {
    const fresh = this.#barrier.then(() => this.#input.fresh());
    this.#barrier = fresh.catch(() => false);
    return fresh;
  }

  /** Count a question from preparation to settlement; job disclosure stops meanwhile. */
  async #asked<T>(question: () => Promise<T>): Promise<T> {
    this.#jobs.invalidate();
    this.#asking++;
    try {
      return await question();
    } finally {
      this.#jobs.invalidate();
      this.#asking--;
      this.#jobs.noticeOpportunity();
    }
  }

  /**
   * A trusted job confirmation. Only one question of any kind exists at a time; a voice
   * question cancels this one. Requires fresh input; anything but the exact word declines.
   */
  #askJob(question: JobQuestion, signal: AbortSignal): Promise<boolean> {
    if (!this.#jobsDisclosable() || signal.aborted) {
      return Promise.resolve(false);
    }
    const asked = AbortSignal.any([signal, AbortSignal.timeout(LOCAL_ANSWER_MS)]);
    return this.#asked(async () => {
      if (this.#protectedJobs) this.#ports.stdout.write("\u001b[?2004h");
      try {
        if (this.#protectedJobs && !(await this.#screen.drained(DISPLAY_DRAIN_MS))) {
          this.#screen.line(JOB_TEXT.notShown);
          return false;
        }
        if (wasAborted(asked) || !(await this.#fresh()) || wasAborted(asked)) {
          this.#screen.line(question.withdrawn);
          return false;
        }
        const code = this.#protectedJobs ? String(randomInt(100_000, 1_000_000)) : undefined;
        const lines = code === undefined ? question.lines : [...question.lines,
          `Positive word: ${question.word}`, `One-use code: ${code}`,
          ...(question.alternative === undefined ? [] : [`Alternative word: ${question.alternative.word}. Use it with this same code to choose that alternative.`]),
          "To accept, enter the positive word, one space, then the code. Anything else declines. Do not paste."];
        const shown = this.#screen.showPrivate(lines, code === undefined ? question.prompt : "Your answer [decline]: ");
        if (shown !== "written") {
          this.#screen.line(shown === "partial" ? `\n${JOB_TEXT.partial}` : JOB_TEXT.notShown);
          return false;
        }
        return await new Promise<boolean>((resolve) => {
          let settled = false;
          const settle = (confirmed: boolean): void => {
            if (settled) return;
            settled = true;
            this.#clearAnswer();
            asked.removeEventListener("abort", onAbort);
            resolve(confirmed);
          };
          const onAbort = (): void => {
            this.#screen.withdrawn(question.withdrawn);
            settle(false);
          };
          this.#answer = (event) => {
            const confirmed = event.kind === "line" && !wasAborted(asked) && (code === undefined
              ? event.text.trim().toLowerCase() === question.word
              : !this.#pastedInput && event.text === `${question.word} ${code}`);
            if (!confirmed && code !== undefined && event.kind === "line" && !this.#pastedInput &&
                question.alternative !== undefined && event.text === `${question.alternative.word} ${code}` && !wasAborted(asked)) {
              question.alternative.select();
            }
            this.#screen.answered(confirmed ? question.accepted : question.declined);
            settle(confirmed);
            if (event.kind === "end") this.#requestStop("input_closed");
          };
          asked.addEventListener("abort", onAbort, { once: true });
          if (asked.aborted) onAbort();
        });
      } finally {
        if (this.#protectedJobs) this.#ports.stdout.write("\u001b[?2004l");
      }
    });
  }

  /** Local microphone permission: distinct for active conversation and wake standby. */
  async #askLocal(use: MicrophoneUse, signal: AbortSignal): Promise<ConnectionConsent> {
    // Voice questions take priority: an open job confirmation is withdrawn, never answered.
    this.#jobs.withdrawQuestion();
    if (this.#answer !== undefined || signal.aborted) {
      return Promise.resolve(false);
    }
    return this.#asked(() => this.#askLocalNow(use, signal));
  }

  async #askLocalNow(use: MicrophoneUse, signal: AbortSignal): Promise<ConnectionConsent> {
    if (use === "wake") {
      this.#screen.line("Jarvis wants to listen on this computer for “Hey Jarvis”. Standby audio stays on this computer.");
      this.#screen.line("This choice is only for wake standby. It never permits a conversation or a hosted connection.");
      this.#screen.line("Once (yes means once) ends when this listener is released, including a wake, mute, standby off or a wake fault.");
      this.#screen.line("Process allows local listening again after conversations until this Jarvis run exits.");
      this.#screen.line("Always remembers wake across launches and allows standby to resume. Revoke with: jarvis permissions revoke wake");
      this.#screen.line("Deny is the default: a blank or unknown answer, no answer, cancellation or a failed save leaves the microphone closed.");
    } else {
      this.#screen.line("Jarvis wants to open the microphone for a conversation on this computer.");
      this.#screen.line("A separate question covers the exact hosted destination. Local permission never permits an upload.");
    }
    if (!(await this.#fresh()) || wasAborted(signal)) {
      return false;
    }
    this.#screen.prompt("Microphone permission: once, process, always, or deny [deny] (yes means once): ");
    return new Promise((resolve) => {
      let settled = false;
      const settle = (answer: ConnectionConsent): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.#clearAnswer();
        signal.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const onAbort = (): void => {
        this.#screen.withdrawn("The permission question was cancelled. No new microphone use or connection was approved.");
        settle(false);
      };
      this.#answer = (event) => {
        const answer = event.kind === "line" ? permissionAnswer(event.text, "once") : false;
        this.#screen.answered(answer === false ? "Not approved. The microphone was not opened." : "Permission selected.");
        settle(answer);
        if (event.kind === "end") {
          this.#requestStop("input_closed");
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Trusted hosted consent: exact destination and lifetime, with legacy yes meaning process. */
  async #askConsent(destination: ProviderDestination, signal: AbortSignal): Promise<ConnectionConsent> {
    this.#jobs.withdrawQuestion();
    if (this.#answer !== undefined || signal.aborted) {
      return Promise.resolve(false);
    }
    return this.#asked(() => this.#askConsentNow(destination, signal));
  }

  async #askConsentNow(destination: ProviderDestination, signal: AbortSignal): Promise<ConnectionConsent> {
    const capabilities = voiceCapabilitiesFor(destination);
    this.#screen.line(`Jarvis wants to connect to the ${destination.role} model ${routeLabel(destination)}.`);
    this.#screen.line(
      `While the conversation is open, your microphone audio and the conversation go to ${destination.provider} ` +
        `(${destination.environment}). Model status: ${
          capabilities === undefined ? "unknown" : EVIDENCE_TEXT[capabilities.conversation]
        }.`,
    );
    this.#screen.line("Nothing is recorded on this computer. Always saves only this exact voice destination, never a local microphone or another role.");
    if (!(await this.#fresh()) || wasAborted(signal)) {
      return false;
    }
    this.#screen.prompt("Connection permission: once, process, always, or deny [deny] (yes means process): ");
    return new Promise((resolve) => {
      let settled = false;
      let saving = false;
      const settle = (answer: ConnectionConsent): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.#clearAnswer();
        signal.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      // Aborted by the start deadline, a mute, a stop or shutdown: the question is withdrawn.
      const onAbort = (): void => {
        this.#screen.withdrawn("The question closed without an answer (time ran out, or the conversation was stopped or muted). Nothing was sent.");
        settle(false);
      };
      const finishAlways = (saved: boolean): void => {
        saving = false;
        if (settled) {
          return;
        }
        const allowed = saved && !signal.aborted;
        this.#screen.answered(
          allowed
            ? "Approved and saved for this exact voice destination. Revoke with: jarvis permissions revoke connections"
            : "The permission could not be saved. Nothing was sent.",
        );
        settle(allowed ? "always" : false);
      };
      this.#answer = (event) => {
        if (saving) {
          if (event.kind === "end") {
            this.#requestStop("input_closed");
          }
          return;
        }
        const answer = event.kind === "line" ? permissionAnswer(event.text, "process") : false;
        if (answer === "always") {
          saving = true;
          void this.#permissions.rememberConnection(destination, signal).then(finishAlways, () => {
            finishAlways(false);
          });
          return;
        }
        this.#screen.answered(
          answer === "once"
            ? "Approved for this conversation only."
            : answer === "process"
              ? "Approved until Jarvis stops."
              : "Not approved. Nothing was sent.",
        );
        settle(answer);
        if (event.kind === "end") {
          this.#requestStop("input_closed");
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Signals and internal faults stop Jarvis; a second signal exits at once. */
  #watchProcess(): () => void {
    let signalled = false;
    const onSignal = (): void => {
      if (signalled) {
        if (this.#protectedJobs) this.#ports.stdout.write("\u001b[?2004l");
        process.exit(EXIT_FORCED);
      }
      signalled = true;
      this.#requestStop("signal");
    };
    const onFault = (): void => {
      // The error itself is not shown: it may quote provider or device data.
      this.#screen.line("Jarvis hit an internal error and is shutting down.");
      this.#requestStop("fault");
    };
    for (const signal of SIGNALS) {
      process.on(signal, onSignal);
    }
    process.on("uncaughtException", onFault);
    process.on("unhandledRejection", onFault);
    return () => {
      for (const signal of SIGNALS) {
        process.removeListener(signal, onSignal);
      }
      process.removeListener("uncaughtException", onFault);
      process.removeListener("unhandledRejection", onFault);
    };
  }
}

/** Commands that must act immediately instead of becoming a permission answer. */
function urgentCommand(text: string): SessionCommand | undefined {
  switch (text.trim().toLowerCase()) {
    case "mute":
      return "mute";
    case "stop":
      return "stop";
    case "shutdown":
      return "shutdown";
    case "quit":
    case "exit":
      return "shutdown";
    default:
      return undefined;
  }
}

/** At rest in `state`, neither muted nor shut down. */
function restingIn(status: ConversationStatus, state: "standby" | "disarmed"): boolean {
  return status.state === state && !status.muted && !status.shutDown;
}

function showsSpentWakeGuidance(reason: EndReason): boolean {
  return reason === "idle" || reason === "stop" || reason === "provider_closed" || reason === "max_duration" || reason === "transcript_limit";
}

function volumeReason(reason: InputVolumeErrorCode): string {
  switch (reason) {
    case "device_changed":
      return "the input changed";
    case "manual_change":
      return "a manual setting must be preserved";
    case "readback_mismatch":
      return "PipeWire did not confirm the level";
    case "ambiguous_input":
      return "the capture source is ambiguous";
    case "not_microphone":
      return "the source is not a safe microphone input";
    case "unsafe_volume":
      return "the saved or current level is unsafe";
    case "timeout":
      return "PipeWire timed out";
    case "malformed_output":
      return "PipeWire returned invalid information";
    case "unavailable":
      return "wpctl is unavailable";
    case "cancelled":
      return "the operation was cancelled";
    case "write_failed":
      return "PipeWire did not complete the operation";
  }
}

/** Read after an await without narrowing hiding a cancellation from another command. */
function wasAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** `true` when `promise` settled within `ms`. */
function withDeadline(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}
