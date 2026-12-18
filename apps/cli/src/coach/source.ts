import type { ProviderDestination } from "@jarvis/configuration";
import type { ActiveModule, InstalledModule, ModuleStore, Result } from "@jarvis/modules";
import { CoachSession, REVIEWED_COACH, voiceCapabilitiesFor } from "@jarvis/providers";

export interface CoachSourceRequest {
  /** The store opened under the existing owner profile lease. */
  readonly store: ModuleStore;
  readonly destination: ProviderDestination;
  /** Literal true only after a fresh trusted disclosure approval for this module and practice session. */
  readonly isAllowed: () => boolean;
  /** Abort on lock, withdrawal or owner shutdown. */
  readonly signal: AbortSignal;
  /** Absolute Unix milliseconds. Covers preparation and the session, at most 120 seconds away. */
  readonly expiresAt: number;
}

export type CoachSourceResult =
  | { readonly ok: true; readonly session: CoachSession }
  | { readonly ok: false; readonly code: "invalid_expiry" | "authority_unavailable" | "installation_unavailable" };

function reviewed(store: ModuleStore, record: InstalledModule): ActiveModule | null {
  const manifest = record.manifest;
  if (record.id !== REVIEWED_COACH.id || record.version !== REVIEWED_COACH.version ||
      record.sha256 !== REVIEWED_COACH.sha256 || record.status !== "active" || !record.enabled ||
      manifest?.capabilities.length !== 0 || manifest.mcpServers.length !== 0 ||
      manifest.skills.length !== 1 || manifest.skills[0]?.id !== REVIEWED_COACH.skill) return null;
  const active = store.snapshot().modules.find((entry) => entry.id === REVIEWED_COACH.id);
  return active?.version === REVIEWED_COACH.version && active.sha256 === REVIEWED_COACH.sha256 &&
    active.skills.length === 1 && active.skills[0]?.id === REVIEWED_COACH.skill &&
    active.approvedCapabilities.length === 0 && active.mcpServers.length === 0 && store.isCurrent(active)
    ? active : null;
}

export async function coachAvailable(store: ModuleStore): Promise<boolean> {
  const record = await store.verify(REVIEWED_COACH.id);
  return record.ok && reviewed(store, record.value) !== null;
}

/** The store has no cancellation argument. Stop waiting without using any late result. */
async function verifyInstallation(store: ModuleStore, signal: AbortSignal): Promise<Result<InstalledModule> | null> {
  if (signal.aborted) return null;
  let abort = (): void => undefined;
  const cancelled = new Promise<null>((resolve) => {
    abort = () => { resolve(null); };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([store.verify(REVIEWED_COACH.id), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Reads only verified installed guidance. Does not launch a module or grant any capability. */
export async function openReviewedCoach(request: CoachSourceRequest): Promise<CoachSourceResult> {
  request = Object.freeze({ ...request, destination: Object.freeze({ ...request.destination }) });
  const remaining = request.expiresAt - Date.now();
  if (!Number.isSafeInteger(request.expiresAt) || remaining <= 0 || remaining > 120_000) return { ok: false, code: "invalid_expiry" };
  const retirement = new AbortController();
  const signal = AbortSignal.any([request.signal, retirement.signal]);
  let active: ActiveModule | null = null;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    request.signal.removeEventListener("abort", close);
    active?.signal.removeEventListener("abort", close);
    retirement.abort();
  };
  const withdrawn = (): boolean => closed || signal.aborted || Date.now() >= request.expiresAt;
  const allowed = (): boolean => {
    if (withdrawn()) return false;
    try {
      const decision: unknown = request.isAllowed();
      return decision === true && !withdrawn();
    } catch {
      return false;
    }
  };
  const current = (): boolean => allowed() && active !== null && request.store.isCurrent(active);
  const expiry = setTimeout(close, remaining);
  expiry.unref();
  request.signal.addEventListener("abort", close, { once: true });
  let ready = false;
  try {
    if (!allowed() || voiceCapabilitiesFor(request.destination) === undefined) return { ok: false, code: "authority_unavailable" };
    const verified = await verifyInstallation(request.store, signal);
    if (!allowed()) return { ok: false, code: "authority_unavailable" };
    active = verified?.ok === true ? reviewed(request.store, verified.value) : null;
    if (active === null) return { ok: false, code: "installation_unavailable" };
    active.signal.addEventListener("abort", close, { once: true });
    const identity = active.signal;
    const session = new CoachSession({
      destination: request.destination, signal, isAllowed: current, close,
      async readGuidance(attempt): Promise<string> {
        const cancelled = (): boolean => attempt.aborted;
        if (!current() || cancelled()) throw new Error("Coach unavailable");
        const checked = await verifyInstallation(request.store, AbortSignal.any([signal, attempt]));
        const repeated = checked?.ok === true ? reviewed(request.store, checked.value) : null;
        if (!current() || cancelled() || repeated?.signal !== identity) {
          close();
          throw new Error("Coach unavailable");
        }
        const text = repeated.skills[0]?.untrustedText;
        if (text === undefined) { close(); throw new Error("Coach unavailable"); }
        return text;
      },
    });
    if (!current()) return { ok: false, code: "authority_unavailable" };
    ready = true;
    return { ok: true, session };
  } catch {
    return { ok: false, code: "installation_unavailable" };
  } finally {
    if (!ready) close();
  }
}
