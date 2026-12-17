import { emptyPermissions, type MicrophoneUse } from "@jarvis/configuration";
import { loadInputPreferences, loadPermissions, saveInputPreferences, savePermissions } from "@jarvis/configuration/files";

import { INPUT_PREFERENCES_ERROR_TEXT, PERMISSIONS_ERROR_TEXT } from "./copy.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, whileOwned } from "./profile-access.js";
import { routeLabel } from "./render.js";

const LOCAL_SCOPES = {
  "microphone-check": "microphoneCheck",
  conversation: "conversation",
  wake: "wake",
} as const satisfies Readonly<Record<string, MicrophoneUse>>;

type LocalScope = keyof typeof LOCAL_SCOPES;
type RevokeScope = LocalScope | "connections" | "all";

/** `jarvis permissions list|revoke`: inspect or return saved scopes to their ask-by-default state. */
export async function permissionSettings(ports: CliPorts, args: readonly string[]): Promise<number> {
  const action = args[0];
  if (action !== "list" && action !== "revoke") {
    return usage(ports);
  }
  if (action === "list" && args.length !== 1) {
    return usage(ports);
  }
  if (action === "revoke" && (args.length !== 2 || !isRevokeScope(args[1]))) {
    return usage(ports);
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const result = await whileOwned(location, async () => {
    const loaded = await loadPermissions(location.permissions);
    if (!loaded.ok) {
      ports.stderr.line(PERMISSIONS_ERROR_TEXT[loaded.error.code]);
      return 1;
    }
    if (action === "list") {
      ports.stdout.line("Saved permissions on this computer (anything not listed as always will ask):");
      ports.stdout.line(`  Audio-check microphone: ${loaded.permissions.microphoneCheck ? "always" : "ask"}`);
      ports.stdout.line(`  Conversation microphone: ${loaded.permissions.conversation ? "always" : "ask"}`);
      ports.stdout.line(`  Wake standby microphone: ${loaded.permissions.wake ? "always" : "ask"}`);
      ports.stdout.line("  Hosted voice destinations:");
      if (loaded.permissions.connections.length === 0) {
        ports.stdout.line("    none; each connection asks");
      } else {
        for (const destination of loaded.permissions.connections) {
          ports.stdout.line(`    ${routeLabel(destination)} (voice role only)`);
        }
      }
      return 0;
    }
    const scope = args[1];
    if (!isRevokeScope(scope)) {
      return 2;
    }

    const next =
      scope === "all"
        ? emptyPermissions()
        : scope === "connections"
          ? { ...loaded.permissions, connections: [] }
          : { ...loaded.permissions, [LOCAL_SCOPES[scope]]: false };
    const saved = await savePermissions(location.permissions, next);
    if (!saved.ok) {
      ports.stderr.line(PERMISSIONS_ERROR_TEXT[saved.error.code]);
      return 1;
    }
    if (scope === "all") {
      const preferences = await loadInputPreferences(location.inputPreferences);
      if (!preferences.ok) {
        ports.stderr.line(
          `All existing microphone and hosted permissions were revoked. Input preferences were left unchanged: ${INPUT_PREFERENCES_ERROR_TEXT[preferences.error.code]} Automatic volume remains disabled at runtime.`,
        );
        return 1;
      }
      if (preferences.preferences.automaticVolume) {
        const disabled = await saveInputPreferences(location.inputPreferences, {
          ...preferences.preferences,
          automaticVolume: false,
        });
        if (!disabled.ok) {
          ports.stderr.line(
            `All existing microphone and hosted permissions were revoked, but automatic volume could not be disabled in storage: ${INPUT_PREFERENCES_ERROR_TEXT[disabled.error.code]}`,
          );
          return 1;
        }
      }
    }
    ports.stdout.line(
      scope === "connections"
        ? "Saved hosted voice approvals revoked. Local microphone choices are unchanged; connections will ask again."
        : scope === "all"
          ? "All saved permissions revoked and automatic input volume disabled. Saved levels remain available for explicit opt-in; each microphone use and hosted connection will ask again."
          : "Saved permission revoked. That scope will ask again.",
    );
    return 0;
  });
  if (typeof result === "number") {
    return result;
  }
  ports.stderr.line(result.message);
  return 1;
}

function isRevokeScope(value: string | undefined): value is RevokeScope {
  return value === "connections" || value === "all" || (typeof value === "string" && Object.hasOwn(LOCAL_SCOPES, value));
}

function usage(ports: CliPorts): number {
  ports.stderr.line(
    "Usage: jarvis permissions list | jarvis permissions revoke <microphone-check|conversation|wake|connections|all>",
  );
  return 2;
}
