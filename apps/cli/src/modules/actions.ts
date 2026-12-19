import { type ArtifactPin, type InstallRequest, loadCatalog, type ModuleStore, readArtifact } from "@jarvis/modules";
import { checkEngineCompatibility } from "@jarvis/sdk";

import { menuText } from "../menu-view.js";
import type { CliPorts } from "../ports.js";
import { describeInstalled, describeManifest, identity, moduleFailure, MODULE_NOTICE, say } from "./view.js";

type Change = "enable" | "disable" | "remove" | "approve" | "revoke";
export type ModuleAction =
  | { readonly kind: "install" | "update" | "rollback"; readonly request: InstallRequest; readonly catalogFile?: string }
  | { readonly kind: Change; readonly pin: ArtifactPin; readonly capability?: string };

export function trustedTerminal(ports: CliPorts): boolean {
  return ports.stdout.privateTerminal && ports.stderr.privateTerminal && ports.stdin().interactive && !ports.stdin().closed;
}

/** One confirmation and transition path for both direct commands and interactive selection. */
export async function changeModule(ports: CliPorts, store: ModuleStore, action: ModuleAction): Promise<number> {
  if (!trustedTerminal(ports)) return terminalRefusal(ports);
  const refreshed = await store.refresh();
  if (!refreshed.ok) return moduleFailure(ports, refreshed.error.code);
  const pin = "request" in action ? action.request : action.pin;
  const current = store.list().find((entry) => entry.id === pin.module);
  let review = `${action.kind.toUpperCase()}\n${identity(pin)}`;
  if ("request" in action) {
    if (action.kind === "install" && current !== undefined) return moduleFailure(ports, "already_installed");
    if (action.kind !== "install" && current === undefined) return moduleFailure(ports, "not_installed");
    const artifact = await readArtifact(action.request.artifactFile, pin);
    if (!artifact.ok) return moduleFailure(ports, artifact.error.code);
    const manifest = artifact.value.content.manifest;
    if (!checkEngineCompatibility(manifest).compatible) return moduleFailure(ports, "incompatible_engine");
    if (action.request.source.kind === "catalog") {
      const source = action.request.source;
      if (manifest.engine.minimum !== source.engine.minimum || manifest.engine.below !== source.engine.below) return moduleFailure(ports, "identity_mismatch");
      review += `\nCatalog SHA-256: ${source.catalogSha256}`;
    }
    if (current !== undefined) {
      if (current.version === pin.version || current.sha256 === pin.sha256) return moduleFailure(ports, "same_version");
      review += `\nReplacing:\n${identity({ module: current.id, ...current })}`;
    }
    await describeManifest(ports, manifest);
    review += "\nResult: installed disabled, with all capability approvals cleared.\nA digest identifies bytes, not publisher trust. Compare pins with an independent trusted source.";
  } else {
    if (current === undefined) return moduleFailure(ports, "not_installed");
    if (current.version !== pin.version || current.sha256 !== pin.sha256) return moduleFailure(ports, "stale_approval");
    await describeInstalled(ports, current);
    if (action.kind === "approve" || action.kind === "revoke") {
      const capability = current.capabilities.find((item) => item.capability.id === action.capability)?.capability;
      if (capability === undefined) return moduleFailure(ports, "unknown_capability");
      review += `\nCapability: ${capability.id}\nKind: ${capability.kind}\n${capability.summary}`;
      if ("origins" in capability) review += `\nDeclared origins:\n${capability.origins.join("\n")}`;
      review += "\nExecution support: unavailable in this command.";
    }
    if (action.kind === "enable") review += "\nResult: enable verified skills only; capability approvals stay unchanged.";
    if (action.kind === "disable") review += "\nResult: disable skills and tools; saved capability approvals remain.";
    if (action.kind === "remove") review += "\nResult: delete this installed module and its approvals. The source artifact is kept.";
  }
  if (!(await confirmChange(ports, review))) {
    say(ports, "Cancelled or expired. No module change was requested.");
    return 1;
  }
  if (!trustedTerminal(ports)) return terminalRefusal(ports);
  const rechecked = await store.refresh();
  if (!rechecked.ok) return moduleFailure(ports, rechecked.error.code);
  if (JSON.stringify(store.list().find((entry) => entry.id === pin.module)) !== JSON.stringify(current)) return moduleFailure(ports, "stale_approval");
  if ("request" in action && action.catalogFile !== undefined && action.request.source.kind === "catalog") {
    const checked = await loadCatalog(action.catalogFile, { sha256: action.request.source.catalogSha256 });
    if (!checked.ok) return moduleFailure(ports, checked.error.code);
  }
  const result = "request" in action
    ? await (action.kind === "install" ? store.install(action.request) : store.update(action.request))
    : action.kind === "enable" ? await store.enable(pin.module)
    : action.kind === "disable" ? await store.disable(pin.module)
    : action.kind === "remove" ? await store.remove(pin.module)
    : action.kind === "approve" ? await store.approve(pin.module, action.capability ?? "", pin.sha256)
    : await store.revoke(pin.module, action.capability ?? "");
  if (!result.ok) return moduleFailure(ports, result.error.code);
  say(ports, `Module ${action.kind} completed.`);
  const updated = store.list().find((entry) => entry.id === pin.module);
  if (updated !== undefined) await describeInstalled(ports, updated);
  else say(ports, "Installed: no.");
  return 0;
}

export async function confirmChange(ports: CliPorts, review: string): Promise<boolean> {
  if (!trustedTerminal(ports) || !(await ports.stdout.drain(1000))) return false;
  const signal = AbortSignal.timeout(30_000);
  const prompt = menuText(`${review}\n${MODULE_NOTICE}\nPress 2 to confirm this exact change. Any other key cancels. Expires in 30 seconds.`, ports.stdout.columns);
  try {
    const input = ports.stdin();
    const promptState = { shown: false };
    const key = await input.menuKey(signal, () => {
      promptState.shown = trustedTerminal(ports) && ports.stdout.writeNow(`\u001b[?2004h${prompt}`) === "written";
      return promptState.shown;
    });
    if (key === "end" && !signal.aborted) input.close();
    return promptState.shown && key === 2 && !signal.aborted && trustedTerminal(ports);
  }
  finally { ports.stdout.write("\u001b[?2004l"); }
}

export function terminalRefusal(ports: CliPorts): number {
  say(ports, "Module changes need live terminal input and output. Open a terminal, inspect the exact version and digest, then confirm freshly. Pipes, queued or pasted confirmation and --yes are refused.");
  return 1;
}
