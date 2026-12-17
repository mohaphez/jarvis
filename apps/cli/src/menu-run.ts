import { isAbsolute, normalize } from "node:path";

import { SESSION_LIMITS, type Profile } from "@jarvis/configuration";
import { VOICE_START_LIMITS } from "@jarvis/core";
import { WAKE_THRESHOLD } from "@jarvis/voice";

import { inspectMenuProfile } from "./doctor.js";
import { MENU_COPY as copy, type MenuText } from "./menu-copy.js";
import { menuLine, pickMenu, type MenuItem } from "./menu-view.js";
import type { CliPorts } from "./ports.js";
import { parseUsageInteger, parseWakeThreshold } from "./usage.js";

interface RunDraft {
  maxStarts: number | undefined;
  maxSessionSeconds: number | undefined;
  idleSeconds: number | undefined;
  checkIn: boolean;
  directory: string | undefined;
  threshold: number | undefined;
  standby: boolean;
}

type LimitField = "maxStarts" | "maxSessionSeconds" | "idleSeconds";

interface RunMenuOptions {
  readonly ports: CliPorts;
  readonly signal: AbortSignal;
  readonly execute: (args: readonly string[], details: readonly string[]) => Promise<number | undefined>;
}

/** One visit's requests. Commands alone own effective limits, permissions and execution. */
export function createRunMenu({ ports, signal, execute }: RunMenuOptions): {
  start(): Promise<number | undefined>;
  limits(): Promise<void>;
  wake(): Promise<void>;
} {
  const input = ports.stdin();
  const draft: RunDraft = {
    maxStarts: undefined, maxSessionSeconds: undefined, idleSeconds: undefined,
    checkIn: false, directory: undefined, threshold: undefined, standby: false,
  };
  const say = (text: string): void => { menuLine(ports, text); };
  const item = (id: string, label: MenuText, help: MenuText = label): MenuItem => ({ id, label: copy[label], help: copy[help] });
  const pick = (title: MenuText, items: readonly MenuItem[]): Promise<string | undefined> => pickMenu(ports, signal, copy[title], items);

  function details(profile: Profile): string[] {
    return [
      copy.runVisit,
      `Saved session maximum: ${String(profile.session.maxSessionSeconds)} seconds. Saved idle ceiling: ${String(profile.session.idleSeconds)} seconds.`,
      `Requested accepted starts: ${draft.maxStarts === undefined ? "uncapped" : String(draft.maxStarts)} this run.`,
      `Requested session maximum: ${draft.maxSessionSeconds === undefined ? "saved maximum" : `${String(draft.maxSessionSeconds)} seconds`}.`,
      `Requested idle: ${draft.idleSeconds === undefined ? "command default" : `${String(draft.idleSeconds)} seconds`}. Stricter saved bounds always win.`,
      copy.idleDefault,
      `Requested check-in: ${copy[draft.checkIn ? "on" : "off"]}.`,
      draft.directory === undefined ? copy.wakeAbsent : copy.wakePresent,
      `Selected threshold: ${draft.threshold === undefined ? `detector default ${String(WAKE_THRESHOLD.default)}` : String(draft.threshold)}. Used only by wake test, calibration or standby.`,
      copy[draft.standby ? "standbyOn" : "standbyOff"],
      copy.limitsHelp,
    ];
  }

  async function currentDetails(): Promise<string[] | undefined> {
    const loaded = await inspectMenuProfile(ports);
    if (!loaded.ok) {
      say(`${copy.profileRefused} [${loaded.error.code}]`);
      return undefined;
    }
    return details(loaded.profile);
  }

  async function entry(prompt: string): Promise<string | undefined> {
    if (!(await input.fresh()) || signal.aborted) return undefined;
    const pending = input.secret(AbortSignal.any([signal, AbortSignal.timeout(60_000)]), 512, "strict");
    ports.stdout.write(prompt);
    const result = await pending;
    say("");
    if (result.kind !== "secret") {
      say(copy.runInputRejected);
      return undefined;
    }
    return result.value;
  }

  async function editLimit(field: LimitField, title: MenuText, bounds: { readonly minimum: number; readonly maximum: number }): Promise<void> {
    say(copy.runInputHelp);
    say(`${copy[title]}: ${String(bounds.minimum)} to ${String(bounds.maximum)}.`);
    const text = await entry(`${copy[title]}: `);
    if (text === undefined) return;
    const value = text === "" ? undefined : parseUsageInteger(text, bounds);
    if (value === null) { say(copy.runIntegerInvalid); return; }
    draft[field] = value;
    say(copy.runChanged);
  }

  async function start(): Promise<number | undefined> {
    const review = await currentDetails();
    if (review === undefined) return undefined;
    const args = ["run"];
    for (const [option, value] of [
      ["--max-starts", draft.maxStarts], ["--max-session-seconds", draft.maxSessionSeconds], ["--idle-seconds", draft.idleSeconds],
    ] as const) {
      if (value !== undefined) args.push(option, String(value));
    }
    if (draft.checkIn) args.push("--check-in");
    if (draft.standby) {
      if (draft.directory === undefined) { say(copy.wakeMissing); return undefined; }
      args.push("--standby", "--wake-models", draft.directory);
      if (draft.threshold !== undefined) args.push("--wake-threshold", String(draft.threshold));
    }
    const result = await execute(args, [...review, copy.runReview]);
    if (result === 0 || input.closed) {
      draft.maxStarts = undefined;
      draft.maxSessionSeconds = undefined;
      draft.idleSeconds = undefined;
      draft.checkIn = false;
      clearWake();
    }
    return result;
  }

  async function limits(): Promise<void> {
    while (!signal.aborted && !input.closed) {
      const review = await currentDetails();
      if (review === undefined) return;
      review.forEach(say);
      const choice = await pick("limits", [
        item("starts", "runStarts", "runInputHelp"), item("session", "runSession", "runInputHelp"),
        item("idle", "runIdle", "runInputHelp"), item("checkIn", "runCheckIn", "checkInHelp"),
        item("clear", "runClear", "runClearHelp"), item("usage", "usageNow", "limitsHelp"), item("start", "runStart", "startHelp"),
      ]);
      switch (choice) {
        case undefined: return;
        case "starts": await editLimit("maxStarts", "runStarts", VOICE_START_LIMITS); break;
        case "session": await editLimit("maxSessionSeconds", "runSession", SESSION_LIMITS.maxSessionSeconds); break;
        case "idle": await editLimit("idleSeconds", "runIdle", SESSION_LIMITS.idleSeconds); break;
        case "checkIn": {
          say(copy.checkInHelp);
          const value = await pick("runCheckIn", [item("back", "back"), item("on", "on", "checkInHelp"), item("off", "off", "checkInHelp")]);
          if (value === "on" || value === "off") { draft.checkIn = value === "on"; say(copy.runChanged); }
          break;
        }
        case "clear": {
          say(copy.runClearHelp);
          const value = await pick("confirm", [item("back", "back"), item("continue", "proceed", "runClearHelp")]);
          if (value === "continue") {
            draft.maxStarts = undefined; draft.maxSessionSeconds = undefined; draft.idleSeconds = undefined; draft.checkIn = false;
            say(copy.runChanged);
          }
          break;
        }
        case "usage": await execute(["usage"], [copy.limitsHelp]); break;
        case "start": await start(); break;
      }
    }
  }

  function clearWake(): void {
    draft.directory = undefined; draft.threshold = undefined; draft.standby = false;
  }

  async function wakeAction(action: "check" | "test" | "calibrate"): Promise<void> {
    if (draft.directory === undefined) { say(copy.wakeMissing); return; }
    const args = ["wake", action, "--wake-models", draft.directory];
    if (action !== "check" && draft.threshold !== undefined) args.push("--wake-threshold", String(draft.threshold));
    await execute(args, [copy.wakeHelp, copy.wakePresent,
      `Threshold: ${action === "check" ? "not used by file check" : String(draft.threshold ?? WAKE_THRESHOLD.default)}.`,
      copy.wakeLocalOnly]);
  }

  async function wake(): Promise<void> {
    while (!signal.aborted && !input.closed) {
      say(copy.wakeHelp);
      say(copy[draft.directory === undefined ? "wakeAbsent" : "wakePresent"]);
      say(`Selected threshold: ${String(draft.threshold ?? WAKE_THRESHOLD.default)}.`);
      say(copy[draft.standby ? "standbyOn" : "standbyOff"]);
      const choice = await pick("wake", [
        item("folder", "wakeFolder", "wakeFolderHelp"), item("threshold", "wakeThreshold"),
        item("check", "wakeCheck", "wakeHelp"), item("test", "wakeTest", "wakeHelp"), item("calibrate", "wakeCalibrate", "wakeHelp"),
        item("standby", "wakeStandby", "standbyHelp"), item("manual", "wakeManual", "manualHelp"), item("start", "runStart", "startHelp"),
      ]);
      switch (choice) {
        case undefined: return;
        case "folder": {
          say(copy.wakeFolderHelp);
          const text = await entry(copy.wakeFolderPrompt);
          if (text === undefined || text === "") break;
          if (!isAbsolute(text) || normalize(text) !== text) { say(copy.wakeFolderInvalid); break; }
          draft.directory = text;
          draft.standby = false;
          say(copy.runChanged);
          break;
        }
        case "threshold": {
          if (draft.directory === undefined) { say(copy.wakeMissing); break; }
          say(`${copy.wakeThreshold}: ${String(WAKE_THRESHOLD.minimum)} to ${String(WAKE_THRESHOLD.maximum)}.`);
          const text = await entry(copy.thresholdPrompt);
          if (text === undefined) break;
          const value = text === "" ? undefined : parseWakeThreshold(text);
          if (value === null) { say(copy.thresholdInvalid); break; }
          draft.threshold = value;
          draft.standby = false;
          say(copy.runChanged);
          break;
        }
        case "check": case "test": case "calibrate": await wakeAction(choice); break;
        case "standby": {
          if (draft.directory === undefined) { say(copy.wakeMissing); break; }
          say(copy.standbyHelp);
          const value = await pick("confirm", [item("back", "back"), item("continue", "proceed", "standbyHelp")]);
          if (value === "continue") { draft.standby = true; say(copy.runChanged); }
          break;
        }
        case "manual": {
          say(copy.manualHelp);
          const value = await pick("confirm", [item("back", "back"), item("continue", "proceed", "manualHelp")]);
          if (value === "continue") { clearWake(); say(copy.runChanged); }
          break;
        }
        case "start": await start(); break;
      }
    }
  }

  return { start, limits, wake };
}

export function menuCommand(args: readonly string[]): string {
  return args.map((value, index) => args[index - 1] === "--wake-models" ? "<private-directory>" : value).join(" ");
}
