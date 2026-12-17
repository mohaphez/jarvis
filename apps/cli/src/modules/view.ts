import type { ArtifactPin, InstalledModule, ModuleErrorCode } from "@jarvis/modules";
import type { ModuleManifest } from "@jarvis/sdk";

import { menuLine } from "../menu-view.js";
import { terminalSafe } from "../output.js";
import type { CliPorts } from "../ports.js";

export const MODULE_HELP = [
  "Modules are local configuration only. Nothing here launches a module or grants permission to run.",
  "jarvis modules                         Open the module manager in a terminal.",
  "jarvis modules catalog <file> [--sha256 <catalog-digest>] [--query <text>]",
  "jarvis modules browse <file> [--sha256 <catalog-digest>]",
  "jarvis modules install-catalog <file> <id> <version> [--sha256 <catalog-digest>]",
  "jarvis modules install|update|rollback <file.jmod> --sha256 <artifact-digest>",
  "jarvis modules list",
  "jarvis modules status <id>",
  "jarvis modules enable|disable|remove <id> <version> --sha256 <artifact-digest>",
  "jarvis modules approve|revoke <id> <version> <capability> --sha256 <artifact-digest>",
  "jarvis modules scaffold <directory> <id> --name <name> --summary <summary>",
  "jarvis modules validate <directory>",
  "jarvis modules pack <directory> <new-file.jmod>",
  "jarvis modules inspect <file.jmod> [--sha256 <artifact-digest>]",
  "Paths must be absolute and normalized. Existing authoring files are never overwritten.",
  "Every owner change needs fresh terminal input and output after exact identity review; no --yes option.",
  "Catalog digests identify bytes, not a trusted publisher. Compare with an independent trusted digest.",
  "Enabled skills grant no tool or provider consent. Capability approval is separate from runtime authorization.",
  "Module execution is unavailable in this command. Inside jarvis run, timer <seconds> can propose the reviewed installed Timer with separate local permission and verified desktop lock state.",
  "Inside jarvis run, the exact coach line proposes one reviewed English Coach practice session. Install and enable the pinned artifact first; fresh Coach approval, ordinary voice permissions and verified desktop observation remain separate.",
] as const;

export const MODULE_NOTICE = "Configuration only. No module was launched. Enabled skills and approved capabilities grant no tool or provider consent; runtime authorization is still required.";

export function say(ports: CliPorts, text: string): void {
  menuLine(ports, terminalSafe(text.slice(0, 4096)));
}

export function identity(pin: ArtifactPin): string {
  return `Module: ${pin.module}\nVersion: ${pin.version}\nArtifact SHA-256: ${pin.sha256}`;
}

export async function describeManifest(ports: CliPorts, manifest: ModuleManifest): Promise<void> {
  say(ports, `${manifest.name}\n${manifest.summary}`);
  say(ports, `Engine: >= ${manifest.engine.minimum}, < ${manifest.engine.below}`);
  say(ports, `Skills: ${manifest.skills.map((skill) => skill.id).join(", ") || "none"}`);
  say(ports, "Requested capabilities:");
  if (manifest.capabilities.length === 0) say(ports, "None. Skill activation grants no tool or provider consent.");
  for (const capability of manifest.capabilities) {
    say(ports, `${capability.id} [${capability.kind}] ${capability.summary}`);
    if ("origins" in capability) for (const origin of capability.origins) say(ports, `Declared origin: ${origin}`);
    say(ports, "Execution support: unavailable in this command, including approved capabilities.");
    if (!(await ports.stdout.drain(1000))) return;
  }
}

export async function describeInstalled(ports: CliPorts, entry: InstalledModule): Promise<void> {
  say(ports, identity({ module: entry.id, ...entry }));
  say(ports, `Installed: yes | Enabled: ${entry.enabled ? "yes" : "no"} | Store status: ${entry.status}`);
  say(ports, `Approved capabilities for this digest: ${entry.capabilities.filter((item) => item.approved).map((item) => item.capability.id).join(", ") || "none"}`);
  say(ports, "Permission to run: none from these settings.");
  if (entry.manifest !== null) await describeManifest(ports, entry.manifest);
  say(ports, MODULE_NOTICE);
}

const REMEDIES: Partial<Record<ModuleErrorCode, string>> = {
  digest_mismatch: "Stop. Compare the expected digest with an independent trusted source and re-inspect the file. Do not retry with a substituted pin.",
  identity_mismatch: "The artifact differs from the selected id, version or engine range. Obtain the exact selected artifact.",
  incompatible_engine: "Choose a release whose declared engine range includes this engine. No version was substituted.",
  already_installed: "Use status, then update or rollback with a different pinned version.",
  same_version: "Choose a different version and digest. Same-version replacement is refused.",
  not_installed: "Use modules list and select a currently installed identity.",
  stale_approval: "Reopen status and review the current id, version and full digest. Old choices cannot approve new bytes.",
  unknown_capability: "Use status to choose exactly one declared capability id. There is no blanket approval.",
  busy: "Stop all module-store users before investigating a stale store lock. Never remove a lock while an owner can restart.",
  state_corrupt: "Keep the store untouched and restore a verified private backup. Do not replace it with an empty state.",
  integrity_failed: "Disable or remove the damaged installation, then obtain a verified pinned artifact.",
  already_exists: "Choose a new output file. Existing files are never overwritten.",
  not_empty: "Choose a missing or empty author directory.",
  not_found: "Check the explicitly selected local file or catalog entry. Nothing is downloaded or searched on disk.",
};

export function moduleFailure(ports: CliPorts, code: ModuleErrorCode): number {
  say(ports, `Module operation refused [${code}].`);
  say(ports, REMEDIES[code] ?? "Check local file ownership, owner-only store permissions and the documented module format. Use modules help. No error payload or private path was printed.");
  return 1;
}
