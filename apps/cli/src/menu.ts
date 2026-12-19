import type { Profile } from "@jarvis/configuration";
import { voiceRouteOptions } from "@jarvis/providers";

import { doctor, inspectMenuProfile } from "./doctor.js";
import { MENU_COPY as copy, type MenuText } from "./menu-copy.js";
import { createRunMenu, menuCommand } from "./menu-run.js";
import { menuLine, pickMenu, type MenuItem } from "./menu-view.js";
import type { CliPorts } from "./ports.js";
import { routeId } from "./render.js";

interface Action {
  readonly label: MenuText;
  readonly help: MenuText;
  readonly args: readonly string[];
  readonly details?: readonly string[];
}

type Dispatch = (args: readonly string[], ports: CliPorts) => Promise<number>;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Navigation owns input only between actions. Commands retain validation, policy and writes. */
export async function menu(ports: CliPorts, initial: "home" | "settings", dispatch: Dispatch): Promise<number> {
  if (!ports.stdout.interactive || !ports.stdin().interactive) {
    ports.stderr.line(copy.terminal);
    return 1;
  }
  const cancelled = new AbortController();
  const input = ports.stdin();
  const onSignal = (): void => {
    cancelled.abort();
    ports.stdin().close();
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  const say = (message = ""): void => { menuLine(ports, message); };
  const item = (id: string, label: MenuText, help: MenuText = label): MenuItem => ({ id, label: copy[label], help: copy[help] });

  const pick = (title: string, items: readonly MenuItem[]): Promise<string | undefined> => pickMenu(ports, cancelled.signal, title, items);

  async function execute(action: Action): Promise<number | undefined> {
    say(copy[action.help]);
    action.details?.forEach(say);
    say(`${copy.command}: jarvis ${menuCommand(action.args)}`);
    say(copy.reviewNotice);
    const choice = await pick(copy.confirm, [item("back", "back"), item("continue", "proceed", action.help)]);
    if (choice !== "continue" || !(await ports.stdin().fresh()) || cancelled.signal.aborted) {
      say(copy.cancelled);
      return undefined;
    }
    const code = await dispatch(action.args, ports);
    say(copy[code === 0 ? "success" : "failed"]);
    if (code === 0) {
      const loaded = await inspectMenuProfile(ports);
      if (loaded.ok) summary(loaded.profile);
      else say(`${copy.profileRefused} [${loaded.error.code}]`);
    }
    return code;
  }

  const run = createRunMenu({ ports, signal: cancelled.signal,
    execute: (args, details) => execute({ label: "runStart", help: args[0] === "wake" ? "wakeHelp" : args[0] === "usage" ? "limitsHelp" : "startHelp", args, details }),
  });

  async function actions(title: MenuText, entries: readonly Action[]): Promise<void> {
    while (!cancelled.signal.aborted && !input.closed) {
      const id = await pick(copy[title], entries.map((action, index) => item(String(index), action.label, action.help)));
      if (id === undefined) return;
      const selected = entries.find((_, index) => String(index) === id);
      if (selected !== undefined) await execute(selected);
    }
  }

  async function chooseModel(): Promise<void> {
    const options = voiceRouteOptions();
    const loaded = await inspectMenuProfile(ports);
    if (!loaded.ok) {
      say(`${copy.profileRefused} [${loaded.error.code}]`);
      return;
    }
    const current = loaded.profile.voice === null ? null : routeId(loaded.profile.voice);
    say(copy.modelsHelp);
    const choice = await pick(copy.chooseModel, options.map((option) => ({
      id: routeId(option), label: `${routeId(option)}${current === routeId(option) ? ` (${copy.selected})` : ""}`,
      help: `${copy.modelsHelp} ${copy[option.capabilities.conversation === "live-verified-once" ? "evidenceOnce" : "evidenceDocumented"]}`,
    })));
    if (choice !== undefined) await execute({ label: "chooseModel", help: "modelsHelp", args: ["select", choice] });
  }

  function summary(profile: Profile): void {
    say(profile.voice === null ? copy.first : `${copy.saved}: ${routeId(profile.voice)}`);
    say(`${copy.diagnostics}: ${copy[profile.diagnostics.enabled ? "on" : "off"]}`);
    say(copy.unverified);
  }

  async function settings(): Promise<0 | 1> {
    while (!cancelled.signal.aborted && !input.closed) {
      const loaded = await inspectMenuProfile(ports);
      if (!loaded.ok) {
        say(`${copy.profileRefused} [${loaded.error.code}]`);
        return 1;
      }
      summary(loaded.profile);
      say(copy.runVisit);
      const choice = await pick(copy.settings, [
        item("model", "chooseModel", "modelsHelp"), item("key", "key", "keyHelp"),
        item("audio", "audio", "audioHelp"), item("wake", "wake", "wakeHelp"),
        item("access", "access", "accessHelp"), item("limits", "limits", "limitsHelp"),
        item("conversations", "conversations", "conversationsHelp"), item("modules", "modules", "modulesHelp"),
        item("more", "more", "moreHelp"),
      ]);
      switch (choice) {
        case undefined: return 0;
        case "model": await chooseModel(); break;
        case "key":
          say(copy.keyHelp);
          await actions("key", [
            { label: "keySet", help: "keyHelp", args: ["key", "set"] },
            { label: "keyRemove", help: "keyRemoveHelp", args: ["key", "remove"] },
          ]);
          break;
        case "audio":
          say(copy.audioHelp);
          await actions("audio", [
            { label: "audioCheck", help: "audioHelp", args: ["audio", "check"] },
            { label: "audioPlayback", help: "audioHelp", args: ["audio", "check", "--playback"] },
            { label: "audioProfiles", help: "audioHelp", args: ["audio", "profiles"] },
            { label: "audioSave", help: "audioHelp", args: ["audio", "save-current"] },
            { label: "audioCalibrate", help: "audioHelp", args: ["audio", "calibrate"] },
            { label: "audioReset", help: "audioResetHelp", args: ["audio", "reset"] },
          ]);
          break;
        case "wake": await run.wake(); break;
        case "access":
          await actions("access", [
            { label: "accessList", help: "accessHelp", args: ["permissions", "list"] },
            { label: "accessRevoke", help: "accessRevokeHelp", args: ["permissions", "revoke", "all"] },
            { label: "memory", help: "memoryHelp", args: ["memory"] },
          ]);
          break;
        case "limits":
          await run.limits();
          break;
        case "conversations":
          if (await ports.stdin().fresh()) await dispatch(["conversations"], ports);
          else say(copy.cancelled);
          break;
        case "modules": await dispatch(["modules"], ports); break;
        case "more": {
          const more = await pick(copy.more, [
            item("agent", "agent", "agentHelp"), item("desktop", "desktop", "desktopHelp"),
            item("connectors", "connectors", "connectorsHelp"), item("reminders", "reminders", "remindersHelp"),
            item("tray", "tray", "trayHelp"), item("diagnostics", "diagnostics", "diagnosticsHelp"),
            item("help", "help", "helpText"), item("back", "back"),
          ]);
          if (more === "agent" && await ports.stdin().fresh()) await dispatch(["agent"], ports);
          else if (more === "desktop" && await ports.stdin().fresh()) await dispatch(["desktop"], ports);
          else if (more === "connectors" && await ports.stdin().fresh()) await dispatch(["connectors"], ports);
          else if (more === "reminders" && await ports.stdin().fresh()) await dispatch(["reminders"], ports);
          else if (more === "tray") {
            say(copy.trayHelp);
            const trayChoice = await pick(copy.tray, [
              item("status", "on", "trayHelp"), item("on", "on", "trayHelp"),
              item("off", "off", "trayHelp"), item("back", "back"),
            ]);
            const action = trayChoice === "status" ? "status" : trayChoice === "on" ? "on" : trayChoice === "off" ? "off" : undefined;
            if (action !== undefined && await ports.stdin().fresh()) await dispatch(["tray", "autostart", action], ports);
          } else if (more === "diagnostics") {
            say(`${copy.diagnostics}: ${copy[loaded.profile.diagnostics.enabled ? "on" : "off"]}`);
            await actions("diagnostics", [
              { label: "on", help: "diagnosticsHelp", args: ["diagnostics", "on"] },
              { label: "off", help: "diagnosticsHelp", args: ["diagnostics", "off"] },
              { label: "diagnosticsNow", help: "diagnosticsHelp", args: ["diagnostics"] },
            ]);
          } else if (more === "help") say(copy.helpText);
          break;
        }
      }
    }
    return 0;
  }

  try {
    if (initial === "settings") {
      return await settings();
    } else {
      while (!cancelled.signal.aborted && !input.closed) {
        const loaded = await inspectMenuProfile(ports);
        if (!loaded.ok) {
          say(`${copy.profileRefused} [${loaded.error.code}]`);
          return 1;
        }
        summary(loaded.profile);
        const choice = await pick(copy.home, [
          loaded.profile.voice === null ? item("model", "chooseModel", "modelsHelp") : item("start", "start", "startHelp"),
          item("settings", "settings", "settingsHelp"), item("doctor", "doctor", "doctorHelp"),
          item("help", "help", "helpText"), item("quit", "quit"), item("modules", "modules", "modulesHelp"),
          item("memory", "memory", "memoryHelp"),
          item("conversations", "conversations", "conversationsHelp"),
        ]);
        switch (choice) {
          case undefined:
          case "quit": return 0;
          case "model": await chooseModel(); break;
          case "start": {
            const result = await run.start();
            if (result !== undefined && result !== 2) return result;
            break;
          }
          case "settings":
            if (await settings() !== 0) return 1;
            break;
          case "doctor": await doctor(ports); break;
          case "help": say(copy.helpText); break;
          case "modules": await dispatch(["modules"], ports); break;
          case "memory": await dispatch(["memory"], ports); break;
          case "conversations": await dispatch(["conversations"], ports); break;
        }
      }
    }
    return 0;
  } finally {
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
    ports.stdin().close();
    say(copy.done);
  }
}
