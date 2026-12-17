import type { Profile } from "@jarvis/configuration";
import { voiceRouteOptions } from "@jarvis/providers";

import { doctor, inspectMenuProfile } from "./doctor.js";
import { MENU_COPY as copy, type MenuText } from "./menu-copy.js";
import { menuLine } from "./menu-view.js";
import type { CliPorts } from "./ports.js";
import { routeId } from "./render.js";

interface Item {
  readonly id: string;
  readonly label: string;
  readonly help: string;
}

interface Action {
  readonly label: MenuText;
  readonly help: MenuText;
  readonly args: readonly string[];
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
  const onSignal = (): void => {
    cancelled.abort();
    ports.stdin().close();
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  const say = (message = ""): void => { menuLine(ports, message); };
  const item = (id: string, label: MenuText, help: MenuText = label): Item => ({ id, label: copy[label], help: copy[help] });

  async function pick(title: string, items: readonly Item[]): Promise<string | undefined> {
    let focus = 0;
    while (!cancelled.signal.aborted) {
      say();
      say(title);
      items.forEach((entry, index) => { say(`${index === focus ? ">" : " "} ${String(index + 1)}. ${entry.label}`); });
      say(copy.controls);
      ports.stdout.write("\u001b[?2004h");
      let key;
      try {
        key = await ports.stdin().menuKey(cancelled.signal);
      } finally {
        ports.stdout.write("\u001b[?2004l");
      }
      if (key === "quit" || key === "end") {
        cancelled.abort();
        return undefined;
      }
      if (key === "back") return undefined;
      if (key === "up") focus = (focus + items.length - 1) % items.length;
      else if (key === "down") focus = (focus + 1) % items.length;
      else if (key === "help") say(items[focus]?.help ?? copy.helpText);
      else if (key === "enter") return items[focus]?.id;
      else if (typeof key === "number" && key <= items.length) return items[key - 1]?.id;
      else say(copy.invalid);
    }
    return undefined;
  }

  async function execute(action: Action): Promise<number | undefined> {
    say(copy[action.help]);
    say(`${copy.command}: jarvis ${action.args.join(" ")}`);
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

  async function actions(title: MenuText, entries: readonly Action[]): Promise<void> {
    while (!cancelled.signal.aborted) {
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
    while (!cancelled.signal.aborted) {
      const loaded = await inspectMenuProfile(ports);
      if (!loaded.ok) {
        say(`${copy.profileRefused} [${loaded.error.code}]`);
        return 1;
      }
      summary(loaded.profile);
      const choice = await pick(copy.settings, [
        item("model", "chooseModel", "modelsHelp"), item("key", "key", "keyHelp"),
        item("diagnostics", "diagnostics", "diagnosticsHelp"), item("audio", "audio", "audioHelp"),
        item("wake", "wake", "wakeHelp"), item("access", "access", "accessHelp"),
        item("limits", "limits", "limitsHelp"), item("help", "help", "helpText"),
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
        case "diagnostics":
          say(`${copy.diagnostics}: ${copy[loaded.profile.diagnostics.enabled ? "on" : "off"]}`);
          await actions("diagnostics", [
            { label: "on", help: "diagnosticsHelp", args: ["diagnostics", "on"] },
            { label: "off", help: "diagnosticsHelp", args: ["diagnostics", "off"] },
            { label: "diagnosticsNow", help: "diagnosticsHelp", args: ["diagnostics"] },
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
        case "wake": say(copy.wakeHelp); say(copy.wakeExample); break;
        case "access":
          await actions("access", [
            { label: "accessList", help: "accessHelp", args: ["permissions", "list"] },
            { label: "accessRevoke", help: "accessRevokeHelp", args: ["permissions", "revoke", "all"] },
          ]);
          break;
        case "limits":
          await doctor(ports);
          say(copy.limitsHelp);
          say(copy.limitsExample);
          await actions("limits", [{ label: "usageNow", help: "limitsHelp", args: ["usage"] }]);
          break;
        case "help": say(copy.helpText); break;
      }
    }
    return 0;
  }

  try {
    if (initial === "settings") {
      return await settings();
    } else {
      while (!cancelled.signal.aborted) {
        const loaded = await inspectMenuProfile(ports);
        if (!loaded.ok) {
          say(`${copy.profileRefused} [${loaded.error.code}]`);
          return 1;
        }
        summary(loaded.profile);
        const choice = await pick(copy.home, [
          loaded.profile.voice === null ? item("model", "chooseModel", "modelsHelp") : item("start", "start", "startHelp"),
          item("settings", "settings", "settingsHelp"), item("doctor", "doctor", "doctorHelp"),
          item("help", "help", "helpText"), item("quit", "quit"),
        ]);
        switch (choice) {
          case undefined:
          case "quit": return 0;
          case "model": await chooseModel(); break;
          case "start": {
            const result = await execute({ label: "start", help: "startHelp", args: ["run"] });
            if (result !== undefined) return result;
            break;
          }
          case "settings":
            if (await settings() !== 0) return 1;
            break;
          case "doctor": await doctor(ports); break;
          case "help": say(copy.helpText); break;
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
