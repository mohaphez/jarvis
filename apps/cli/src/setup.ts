import { destinationOf, type Profile, type ProviderDestination } from "@jarvis/configuration";
import { voiceRouteOptions, type VoiceRouteOption } from "@jarvis/providers";
import { CredentialError, MAX_SECRET_BYTES } from "@jarvis/security";

import { CREDENTIAL_TEXT, EVIDENCE_TEXT, INTRODUCTION } from "./copy.js";
import { isYes, type TerminalInput } from "./input.js";
import type { CliPorts } from "./ports.js";
import {
  locateProfile,
  type ProfileLocation,
  readProfile,
  type Refused,
  refused,
  whileOwned,
  writeProfile,
} from "./profile-access.js";
import { routeId, routeLabel } from "./render.js";

/** How long one setup question waits for an answer. */
const PROMPT_MS = 120_000;
/** One keyring call; the helper's own bound is 30 s. */
const KEYRING_MS = 35_000;
const MAX_ATTEMPTS = 3;

/** `jarvis models`: every selectable voice model, the selected one marked. Changes nothing. */
export async function listModels(ports: CliPorts): Promise<number> {
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    return fail(ports, location);
  }
  const loaded = await readProfile(location.file);
  if (!loaded.ok) {
    return fail(ports, loaded);
  }
  for (const line of modelLines(loaded.profile)) {
    ports.stdout.line(line);
  }
  ports.stdout.line();
  ports.stdout.line("Select one with: jarvis select <number or provider/environment/model>");
  return 0;
}

/** `jarvis select <choice>`: save the voice model without asking anything. */
export async function selectModel(ports: CliPorts, choice: string): Promise<number> {
  const option = optionFor(choice);
  if (option === undefined) {
    ports.stderr.line("That is not one of the voice models. See: jarvis models");
    return 2;
  }
  return withProfile(ports, async (location, profile) => {
    const saved = await saveVoice(location, profile, option);
    if (!saved.ok) {
      return saved;
    }
    ports.stdout.line(`Voice model: ${routeLabel(option)} (${EVIDENCE_TEXT[option.capabilities.conversation]}).`);
    ports.stdout.line(keyHint(option));
    return 0;
  });
}

/** `jarvis diagnostics on|off`: numeric diagnostics for the next `jarvis run`. */
export async function setDiagnostics(ports: CliPorts, enabled: boolean): Promise<number> {
  return withProfile(ports, async (location, profile) => {
    const saved = await writeProfile(location.file, { ...profile, diagnostics: { enabled } });
    if (!saved.ok) {
      return saved;
    }
    ports.stdout.line(
      enabled
        ? "Diagnostics on: numeric counters only, kept in memory, shown only when you ask (jarvis diagnostics)."
        : "Diagnostics off.",
    );
    return 0;
  });
}

/** `jarvis key set`: store the selected provider's key in the keyring, typed hidden. */
export async function setKey(ports: CliPorts): Promise<number> {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("Typing a key needs a terminal. Jarvis never reads keys from arguments, files or variables.");
    return 1;
  }
  return withProfile(ports, async (_location, profile) => {
    const destination = destinationOf(profile, "voice");
    if (destination === null) {
      return refused("Select a voice model first: jarvis setup");
    }
    return (await storeKey(ports, input, destination)) ? 0 : 1;
  });
}

/** `jarvis key remove`: delete the selected provider's key from the keyring. */
export async function removeKey(ports: CliPorts): Promise<number> {
  return withProfile(ports, async (_location, profile) => {
    const destination = destinationOf(profile, "voice");
    if (destination === null) {
      return refused("No voice model is selected, so there is no key to remove.");
    }
    try {
      await ports.credentials().remove(destination, AbortSignal.timeout(KEYRING_MS));
    } catch (error) {
      return refused(credentialText(error));
    }
    ports.stdout.line(`Removed the stored key for ${destination.provider} / ${destination.environment}, if there was one.`);
    return 0;
  });
}

/**
 * `jarvis setup`: introduction, voice model choice and an optional hidden key entry. Nothing
 * is checked against the provider: no network request is made.
 */
export async function setup(ports: CliPorts): Promise<number> {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("jarvis setup asks questions and needs a terminal. In scripts use: jarvis select <model>");
    return 1;
  }
  return withProfile(ports, async (location, profile) => {
    const out = ports.stdout;
    out.line(INTRODUCTION);
    out.line();
    for (const line of modelLines(profile)) {
      out.line(line);
    }
    const option = await chooseModel(ports, input, profile);
    if (option === undefined) {
      return refused("Setup cancelled. Nothing changed.");
    }
    const saved = await saveVoice(location, profile, option);
    if (!saved.ok) {
      return saved;
    }
    out.line(`Voice model: ${routeLabel(option)}.`);
    out.line(
      `Jarvis asks separately before opening your microphone and connecting to ${option.provider} (${option.environment}). ` +
        "Choose once, this process or always for each exact scope. Inspect or revoke saved choices with `jarvis permissions list`. " +
        "Nothing is recorded on this computer.",
    );
    out.line();
    if (!(await input.fresh())) {
      return refused("Voice model saved. Key entry cancelled. Add one with: jarvis key set");
    }
    out.write(`Store an API key for ${option.provider} / ${option.environment} in the system keyring now? [y/N] `);
    const answer = await input.next(AbortSignal.timeout(PROMPT_MS));
    if (answer.kind !== "line") {
      // No typed answer (end of input, timeout or an overlong line) is not a decision to skip.
      out.line();
      return refused("Voice model saved. No key was stored. Add one with: jarvis key set");
    }
    if (!isYes(answer.text)) {
      out.line(keyHint(option));
    } else if (!(await storeKey(ports, input, { role: "voice", ...option }))) {
      // Storing was requested and did not happen: the same failure `jarvis key set` reports.
      return refused("Voice model saved, but no key was stored. Try again with: jarvis key set");
    }
    out.line();
    out.line("Next: run `jarvis run` for manual use. With wake files installed, `jarvis run --hands-free` lets anyone nearby start Timers and English Coach by voice.");
    return 0;
  });
}

function modelLines(profile: Profile): string[] {
  const selected = profile.voice;
  const lines = ["Voice models (local modules are managed separately):"];
  voiceRouteOptions().forEach((option, index) => {
    const mark = selected !== null && routeId(selected) === routeId(option) ? "  (selected)" : "";
    lines.push(`  ${String(index + 1)}. ${routeLabel(option)}: ${EVIDENCE_TEXT[option.capabilities.conversation]}${mark}`);
  });
  return lines;
}

/** A number from `jarvis models`, or the exact `provider/environment/model` identifier. */
function optionFor(choice: string): VoiceRouteOption | undefined {
  const options = voiceRouteOptions();
  if (/^[1-9][0-9]{0,2}$/.test(choice)) {
    return options[Number(choice) - 1];
  }
  return options.find((option) => routeId(option) === choice);
}

async function chooseModel(ports: CliPorts, input: TerminalInput, profile: Profile): Promise<VoiceRouteOption | undefined> {
  const options = voiceRouteOptions();
  const current = profile.voice === null ? undefined : optionFor(routeId(profile.voice));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (!(await input.fresh())) return undefined;
    ports.stdout.write(
      `Choose a voice model [1-${String(options.length)}]${current === undefined ? "" : " (Enter keeps the selected one)"}: `,
    );
    const answer = await input.next(AbortSignal.timeout(PROMPT_MS));
    if (answer.kind === "end") {
      ports.stdout.line();
      return undefined;
    }
    const text = answer.kind === "line" ? answer.text.trim() : "";
    if (text === "" && current !== undefined && answer.kind === "line") {
      return current;
    }
    const option = optionFor(text);
    if (option !== undefined) {
      return option;
    }
    ports.stdout.line(`Type a number from 1 to ${String(options.length)}.`);
  }
  return undefined;
}

async function saveVoice(
  location: ProfileLocation,
  profile: Profile,
  option: VoiceRouteOption,
): Promise<{ readonly ok: true } | Refused> {
  return writeProfile(location.file, {
    ...profile,
    voice: { provider: option.provider, environment: option.environment, model: option.model },
  });
}

/** Ask for the key without echo and store it. Never checks it with the provider. */
async function storeKey(ports: CliPorts, input: TerminalInput, destination: ProviderDestination): Promise<boolean> {
  if (!(await input.fresh())) {
    ports.stdout.line("Cancelled. No key was stored.");
    return false;
  }
  // Hidden entry starts before the prompt is written: the prompt reaches the terminal on
  // another thread, so asking first would let keys typed right after it echo.
  const pending = input.secret(AbortSignal.timeout(PROMPT_MS), MAX_SECRET_BYTES);
  ports.stdout.write(`API key for ${destination.provider} / ${destination.environment} (typing is hidden; Ctrl-C cancels): `);
  const entry = await pending;
  ports.stdout.line();
  switch (entry.kind) {
    case "unavailable":
      ports.stderr.line("Typing a key needs a terminal.");
      return false;
    case "cancelled":
      ports.stdout.line("Cancelled. No key was stored.");
      return false;
    case "too_long":
      ports.stderr.line(CREDENTIAL_TEXT.invalid_secret);
      return false;
    case "secret":
      break;
  }
  try {
    await ports.credentials().store(destination, entry.value, AbortSignal.timeout(KEYRING_MS));
  } catch (error) {
    ports.stderr.line(credentialText(error));
    return false;
  }
  ports.stdout.line(
    "Stored in the system keyring. Jarvis did not test it: the first conversation shows whether the provider accepts it.",
  );
  return true;
}

function keyHint(option: { readonly provider: string; readonly environment: string }): string {
  return `If no key is stored for ${option.provider} / ${option.environment} yet, add one with: jarvis key set`;
}

/** Keyring failures by code only; any other error is reported without its message. */
function credentialText(error: unknown): string {
  return error instanceof CredentialError ? CREDENTIAL_TEXT[error.code] : "The keyring request failed.";
}

/** Locate, lock and read the profile, run `change`, and report a refusal on standard error. */
async function withProfile(
  ports: CliPorts,
  change: (location: ProfileLocation, profile: Profile) => Promise<number | Refused>,
): Promise<number> {
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    return fail(ports, location);
  }
  const outcome = await whileOwned(location, async () => {
    const loaded = await readProfile(location.file);
    return loaded.ok ? change(location, loaded.profile) : loaded;
  });
  return typeof outcome === "number" ? outcome : fail(ports, outcome);
}

function fail(ports: CliPorts, refusal: Refused): number {
  ports.stderr.line(refusal.message);
  return 1;
}
