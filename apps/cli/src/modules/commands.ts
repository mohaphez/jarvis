import { isAbsolute, normalize } from "node:path";
import { parseArgs } from "node:util";

import { loadCatalog, packModule, readArtifact, resolveCatalogInstall, scaffoldModule, searchCatalog, validateModuleDirectory } from "@jarvis/modules";
import { hasControlCharacters, isSemanticVersion } from "@jarvis/sdk";

import type { CliPorts } from "../ports.js";
import { changeModule, terminalRefusal, trustedTerminal, type ModuleAction } from "./actions.js";
import { isSha256 } from "./input.js";
import { browseCatalog, moduleMenu } from "./menu.js";
import { withModuleStore } from "./store.js";
import { describeInstalled, describeManifest, identity, moduleFailure, MODULE_HELP, say } from "./view.js";

const OPTION_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  catalog: ["sha256", "query"], browse: ["sha256"], "install-catalog": ["sha256"],
  install: ["sha256"], update: ["sha256"], rollback: ["sha256"], inspect: ["sha256"],
  enable: ["sha256"], disable: ["sha256"], remove: ["sha256"], approve: ["sha256"], revoke: ["sha256"],
  scaffold: ["name", "summary"], validate: [], pack: [], list: [], status: [], help: [],
};

export function localPath(value: string | undefined): value is string {
  return value !== undefined && value.length <= 4096 && isAbsolute(value) && normalize(value) === value && !hasControlCharacters(value);
}

export async function modulesCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, tokens: true, options: {
      help: { type: "boolean", short: "h" }, sha256: { type: "string" }, query: { type: "string" }, name: { type: "string" }, summary: { type: "string" },
    } });
  } catch { return usage(ports); }
  const [command, ...rest] = parsed.positionals;
  const { values } = parsed;
  const options = parsed.tokens.filter((token) => token.kind === "option").map((token) => token.name);
  if (command !== undefined && !Object.hasOwn(OPTION_COMMANDS, command)) return usage(ports);
  const allowed = command === undefined ? [] : OPTION_COMMANDS[command];
  if (new Set(options).size !== options.length || allowed === undefined || options.some((option) => option !== "help" && !allowed.includes(option))) return usage(ports);
  if (values.sha256 !== undefined && !isSha256(values.sha256)) return usage(ports, "SHA-256 must be exactly 64 lowercase hex characters.");
  if (args.some((arg) => arg.length > 4096 || hasControlCharacters(arg))) return usage(ports, "Unsafe or overlong argument refused. No argument text was printed.");
  if (values.help === true || command === "help") { MODULE_HELP.forEach((line) => { say(ports, line); }); return 0; }
  if (command === undefined) {
    if (!trustedTerminal(ports)) return terminalRefusal(ports);
    return withModuleStore(ports, (store, profile) => moduleMenu(ports, store, profile));
  }
  const [first, second, third] = rest;
  if (command === "scaffold" && rest.length === 2 && localPath(first) && second !== undefined && values.name !== undefined && values.summary !== undefined) {
    const result = await scaffoldModule(first, { id: second, name: values.name, summary: values.summary });
    if (!result.ok) return moduleFailure(ports, result.error.code);
    await describeManifest(ports, result.value);
    say(ports, "Created a skill-only module. Next: modules validate, pack and inspect. Nothing was installed or run.");
    return 0;
  }
  if (command === "validate" && rest.length === 1 && localPath(first)) {
    const result = await validateModuleDirectory(first);
    if (!result.ok) return moduleFailure(ports, result.error.code);
    await describeManifest(ports, result.value.manifest);
    say(ports, `Validated files: ${String(result.value.files.length)}. Compatible: ${result.value.compatibility.compatible ? "yes" : "no"}.`);
    return result.value.compatibility.compatible ? 0 : 1;
  }
  if (command === "pack" && rest.length === 2 && localPath(first) && localPath(second)) {
    const result = await packModule(first, second);
    if (!result.ok) return moduleFailure(ports, result.error.code);
    say(ports, identity(result.value));
    say(ports, `Packed bytes: ${String(result.value.size)}. Record the digest independently before distribution.`);
    return 0;
  }
  if ((command === "inspect" || command === "install" || command === "update" || command === "rollback") && rest.length === 1 && localPath(first)) {
    if (command !== "inspect" && values.sha256 === undefined) return usage(ports, "Pinned file installation, update and rollback require --sha256. Inspect the file first and compare its digest independently.");
    if (command !== "inspect" && !trustedTerminal(ports)) return terminalRefusal(ports);
    const result = await readArtifact(first);
    if (!result.ok) return moduleFailure(ports, result.error.code);
    if (values.sha256 !== undefined && values.sha256 !== result.value.sha256) return moduleFailure(ports, "digest_mismatch");
    const pin = { module: result.value.content.manifest.id, version: result.value.content.manifest.version, sha256: result.value.sha256 };
    if (command === "inspect") {
      say(ports, identity(pin)); await describeManifest(ports, result.value.content.manifest);
      say(ports, `Verified bytes: ${String(result.value.size)}. Digest identity does not authenticate a publisher.`);
      return 0;
    }
    return withModuleStore(ports, (store) => changeModule(ports, store, { kind: command, request: { ...pin, artifactFile: first, source: { kind: "local" } } }));
  }
  if ((command === "catalog" || command === "browse" || command === "install-catalog") && localPath(first)) {
    if (rest.length !== (command === "install-catalog" ? 3 : 1)) return usage(ports);
    if (command !== "catalog" && !trustedTerminal(ports)) return terminalRefusal(ports);
    const catalog = await loadCatalog(first, values.sha256 === undefined ? {} : { sha256: values.sha256 });
    if (!catalog.ok) return moduleFailure(ports, catalog.error.code);
    say(ports, `Catalog SHA-256: ${catalog.value.sha256}`);
    say(ports, "Compare this measured digest with an independent trusted digest. It does not authenticate the publisher.");
    if (command === "browse") return withModuleStore(ports, (store) => browseCatalog(ports, store, catalog.value, first));
    if (command === "install-catalog" && second !== undefined && third !== undefined) {
      const request = resolveCatalogInstall(catalog.value, second, { version: third });
      return request.ok ? withModuleStore(ports, (store) => changeModule(ports, store, { kind: "install", request: request.value, catalogFile: first })) : moduleFailure(ports, request.error.code);
    }
    const matches = searchCatalog(catalog.value, values.query ?? "", { limit: 100 });
    say(ports, `Matches shown: ${String(matches.length)} (up to 100). Use --query to narrow larger catalogs.`);
    for (const match of matches) {
      say(ports, `${match.id}: ${match.name}\n${match.summary}`);
      for (const release of match.versions) say(ports, `${release.version} | compatible: ${release.compatible ? "yes" : "no"}\nArtifact SHA-256: ${release.sha256}`);
      if (!(await ports.stdout.drain(1000))) return 1;
    }
    return 0;
  }
  if (command === "list" && rest.length === 0 || command === "status" && rest.length === 1 && first !== undefined) {
    return withModuleStore(ports, async (store) => {
      const entries = store.list();
      if (command === "list") {
        say(ports, `Installed modules: ${String(entries.length)}.`);
        for (const entry of entries) {
          await describeInstalled(ports, entry);
          if (!(await ports.stdout.drain(1000))) return 1;
        }
      } else {
        const entry = entries.find((candidate) => candidate.id === first);
        if (entry === undefined) return moduleFailure(ports, "not_installed");
        await describeInstalled(ports, entry);
      }
      return 0;
    });
  }
  if ((command === "enable" || command === "disable" || command === "remove" || command === "approve" || command === "revoke") &&
    first !== undefined && second !== undefined && isSemanticVersion(second) && values.sha256 !== undefined &&
    rest.length === (command === "approve" || command === "revoke" ? 3 : 2)) {
    if (!trustedTerminal(ports)) return terminalRefusal(ports);
    const action: ModuleAction = { kind: command, pin: { module: first, version: second, sha256: values.sha256 }, ...(third === undefined ? {} : { capability: third }) };
    return withModuleStore(ports, (store) => changeModule(ports, store, action));
  }
  return usage(ports);
}

function usage(ports: CliPorts, reason = "Unknown module command, malformed options or missing arguments."): number {
  say(ports, `${reason}\nUse jarvis modules help for exact syntax. No argument text was printed.`);
  return 2;
}
