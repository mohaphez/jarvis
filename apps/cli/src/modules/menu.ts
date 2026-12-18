import { type ArtifactPin, type Catalog, type InstalledModule, loadCatalog, type ModuleStore, readArtifact, resolveCatalogInstall, searchCatalog } from "@jarvis/modules";
import { hasControlCharacters } from "@jarvis/sdk";

import { MENU_COPY } from "../menu-copy.js";
import { type MenuItem, pickMenu } from "../menu-view.js";
import type { CliPorts } from "../ports.js";
import { changeModule } from "./actions.js";
import { isSha256 } from "./input.js";
import { verificationMenu } from "./verification.js";
import { describeInstalled, describeManifest, identity, moduleFailure, MODULE_HELP, say } from "./view.js";

const signal = (): AbortSignal => AbortSignal.timeout(120_000);
const item = (id: string, label: string, help = label): MenuItem => ({ id, label, help });

export async function moduleMenu(ports: CliPorts, store: ModuleStore, profile: string): Promise<number> {
  const input = ports.stdin();
  say(ports, MENU_COPY.modulesHelp);
  while (!input.closed) {
    const selected = await pickMenu(ports, signal(), "Modules", [
      item("installed", "Installed modules", "Inspect exact versions, enable, approve one capability, revoke, disable, update, rollback or remove."),
      item("catalog", "Browse local catalog", "Enter one absolute local catalog path. Compare measured digests independently before installation."),
      item("file", "Install pinned local .jmod", "Enter the file path and an independently obtained artifact SHA-256."),
      item("help", "Developer tools and help"),
    ]);
    if (selected === undefined) return 0;
    if (selected === "help") MODULE_HELP.forEach((line) => { say(ports, line); });
    else if (selected === "installed") await installedMenu(ports, store, profile);
    else if (selected === "file") await fileInstall(ports, store, "install");
    else {
      const path = await ask(ports, "Absolute local catalog file (blank cancels):");
      if (path === undefined) continue;
      const loaded = await loadCatalog(path);
      if (!loaded.ok) { moduleFailure(ports, loaded.error.code); continue; }
      await browseCatalog(ports, store, loaded.value, path);
    }
  }
  return 0;
}

export async function browseCatalog(ports: CliPorts, store: ModuleStore, catalog: Catalog, file: string): Promise<number> {
  say(ports, `Catalog SHA-256: ${catalog.sha256}`);
  say(ports, "These measured bytes are not proof of publisher trust. Compare this digest independently; installation binds it exactly.");
  const query = await ask(ports, "Search id/name/summary (Enter lists up to 100):", "empty");
  if (query === undefined) return 1;
  const matches = searchCatalog(catalog, query, { limit: 100 });
  say(ports, `Matches shown: ${String(matches.length)} of at most 100. Narrow your search for larger catalogs.`);
  const selected = await paged(ports, "Local catalog", matches.map((entry) => item(entry.id, `${entry.id}: ${entry.name}`, entry.summary)));
  const entry = matches.find((candidate) => candidate.id === selected);
  if (entry === undefined) return 0;
  const version = await paged(ports, "Choose exact release", entry.versions.map((release) => item(release.version, `${release.version} (${release.compatible ? "compatible" : "unavailable: incompatible engine"})`, `Artifact SHA-256: ${release.sha256}`)));
  if (version === undefined) return 0;
  const resolved = resolveCatalogInstall(catalog, entry.id, { version });
  if (!resolved.ok) return moduleFailure(ports, resolved.error.code);
  const artifact = await readArtifact(resolved.value.artifactFile, resolved.value);
  if (!artifact.ok) return moduleFailure(ports, artifact.error.code);
  say(ports, identity(resolved.value)); await describeManifest(ports, artifact.value.content.manifest);
  say(ports, "To compare independently, use the displayed catalog and artifact SHA-256 values. A later change to either file is refused.");
  const current = store.list().find((candidate) => candidate.id === entry.id);
  const kind = await pickMenu(ports, signal(), "Reviewed release", current === undefined
    ? [item("install", "Install this exact release, disabled"), item("back", "Back without installing")]
    : [item("update", "Update to this exact release, disabled"), item("rollback", "Roll back to this exact release, disabled"), item("back", "Back without changing")]);
  if (kind !== "install" && kind !== "update" && kind !== "rollback") return 0;
  return changeModule(ports, store, { kind, request: resolved.value, catalogFile: file });
}

async function installedMenu(ports: CliPorts, store: ModuleStore, profile: string): Promise<void> {
  const refreshed = await store.refresh();
  if (!refreshed.ok) { moduleFailure(ports, refreshed.error.code); return; }
  const entries = store.list();
  if (entries.length === 0) { say(ports, "No installed modules. Browse a local catalog or install a pinned .jmod."); return; }
  const selected = await paged(ports, "Installed modules", entries.map((entry) => item(entry.id, `${entry.id} ${entry.version} (${entry.status})`)));
  const entry = entries.find((candidate) => candidate.id === selected);
  if (entry === undefined) return;
  await describeInstalled(ports, entry);
  const kind = await pickMenu(ports, signal(), "Manage this exact installation", [
    item("enable", "Enable skills", "Does not approve capabilities or grant tool/provider consent."),
    item("approve", "Approve one requested capability", "Bound to the displayed id, version and full artifact digest. Still no runtime permission."),
    item("revoke", "Revoke one capability approval"), item("disable", "Disable"),
    item("update", "Update from pinned local file"), item("rollback", "Roll back from pinned local file"), item("remove", "Remove installation"),
    item("verification", "Hands-free desktop verification", "Change the module default or override one voice action."),
  ]);
  if (kind === "verification") return verificationMenu(ports, profile, entry);
  if (kind === "update" || kind === "rollback") { await fileInstall(ports, store, kind, entry); return; }
  if (kind !== "enable" && kind !== "disable" && kind !== "remove" && kind !== "approve" && kind !== "revoke") return;
  const pin: ArtifactPin = { module: entry.id, version: entry.version, sha256: entry.sha256 };
  if (kind === "approve" || kind === "revoke") {
    const capabilities = entry.capabilities.filter((capability) => kind === "approve" || capability.approved);
    if (capabilities.length === 0) { say(ports, "No applicable declared capabilities. Skills grant no tool or provider consent."); return; }
    const capability = await paged(ports, "Choose one declared capability", capabilities.map(({ capability }) => item(capability.id, `${capability.id} [${capability.kind}]`, capability.summary)));
    if (capability !== undefined) await changeModule(ports, store, { kind, pin, capability });
  } else await changeModule(ports, store, { kind, pin });
}

async function fileInstall(ports: CliPorts, store: ModuleStore, kind: "install" | "update" | "rollback", expected?: InstalledModule): Promise<void> {
  const file = await ask(ports, "Absolute .jmod file (blank cancels):");
  if (file === undefined) return;
  const sha256 = await ask(ports, "Expected artifact SHA-256 from an independent trusted source (64 lowercase hex):");
  if (sha256 === undefined || !isSha256(sha256)) { moduleFailure(ports, "digest_mismatch"); return; }
  const artifact = await readArtifact(file);
  if (!artifact.ok) { moduleFailure(ports, artifact.error.code); return; }
  if (artifact.value.sha256 !== sha256) { moduleFailure(ports, "digest_mismatch"); return; }
  const manifest = artifact.value.content.manifest;
  if (expected !== undefined && manifest.id !== expected.id) { moduleFailure(ports, "identity_mismatch"); return; }
  await changeModule(ports, store, { kind, request: { module: manifest.id, version: manifest.version, sha256, artifactFile: file, source: { kind: "local" } } });
}

async function paged(ports: CliPorts, title: string, items: readonly MenuItem[]): Promise<string | undefined> {
  if (items.length === 0) { say(ports, "No entries. Go back and choose a different local source or search."); return undefined; }
  let page = 0;
  while (!ports.stdin().closed) {
    const visible = items.slice(page * 7, page * 7 + 7);
    const selected = await pickMenu(ports, signal(), `${title} | page ${String(page + 1)} of ${String(Math.ceil(items.length / 7))}`, [
      ...visible.map((entry, index) => ({ ...entry, id: String(index) })),
      ...(page > 0 ? [item("previous", "Previous page")] : []),
      ...((page + 1) * 7 < items.length ? [item("next", "Next page")] : []),
    ]);
    if (selected === "previous") page--;
    else if (selected === "next") page++;
    else return visible.find((_, index) => String(index) === selected)?.id;
  }
  return undefined;
}

async function ask(ports: CliPorts, prompt: string, empty: "cancel" | "empty" = "cancel"): Promise<string | undefined> {
  if (!(await ports.stdin().fresh())) return undefined;
  say(ports, prompt);
  const answer = await ports.stdin().next(signal());
  if (answer.kind !== "line" || hasControlCharacters(answer.text) || (empty === "cancel" && answer.text === "")) return undefined;
  return answer.text;
}
