import type { ValidationIssue } from "@jarvis/sdk";

/**
 * Why a module operation was refused. Fixed codes, schema paths and error numbers only: never
 * file contents, module text or system messages, so every refusal is safe to show and log.
 */
export type ModuleErrorCode =
  // Paths and files
  | "relative_path"
  | "symlink"
  | "special_file"
  | "unsafe_path"
  | "duplicate_path"
  | "colliding_path"
  | "too_many_files"
  | "too_large"
  | "invalid_utf8"
  | "unsafe_text"
  | "not_directory"
  | "not_empty"
  | "already_exists"
  | "wrong_owner"
  | "insecure_permissions"
  | "untrusted_ancestor"
  // Module content
  | "invalid_manifest"
  | "missing_reference"
  | "missing_executable"
  | "unexpected_executable"
  | "incompatible_engine"
  // Artifacts and catalogs
  | "invalid_artifact"
  | "digest_mismatch"
  | "identity_mismatch"
  | "invalid_catalog"
  // Store
  | "not_found"
  | "already_installed"
  | "not_installed"
  | "same_version"
  | "unknown_capability"
  | "stale_approval"
  | "integrity_failed"
  | "state_corrupt"
  | "capacity"
  | "busy"
  | "io_error";

export interface ModuleError {
  readonly code: ModuleErrorCode;
  /** Module-relative path or schema path of the offending entry, when one applies. */
  readonly path?: string;
  /** Schema issues for manifest, artifact, catalog and state rejections. */
  readonly issues?: readonly ValidationIssue[];
  /** Node error number for `io_error`. */
  readonly errno?: string;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ModuleError };

export function success<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function failure(
  code: ModuleErrorCode,
  details: Omit<ModuleError, "code"> = {},
): { ok: false; error: ModuleError } {
  return { ok: false, error: { code, ...details } };
}

export function ioFailure(error: unknown): { ok: false; error: ModuleError } {
  return failure("io_error", { errno: errnoOf(error) });
}

export function errnoOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return /^E[A-Z0-9]{1,15}$/.test(error.code) ? error.code : "EUNKNOWN";
  }
  return "EUNKNOWN";
}
