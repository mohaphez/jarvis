/** Version of the module manifest contract this SDK validates. */
export const MANIFEST_VERSION = 1;

/** Version of the Jarvis engine this SDK ships with. Modules declare a compatible range. */
export const ENGINE_VERSION = "0.1.0";

// Semantic Versioning 2.0.0 without build metadata; numeric parts are bounded to stay exact.
const SEMVER =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-((?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

export const MAX_VERSION_LENGTH = 64;

export function isSemanticVersion(text: string): boolean {
  return text.length <= MAX_VERSION_LENGTH && SEMVER.test(text);
}

/**
 * Compare two valid semantic versions by precedence: negative, zero or positive.
 * Throws on invalid input because callers must validate first.
 */
export function compareVersions(left: string, right: string): number {
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index++) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

interface ParsedVersion {
  readonly core: readonly number[];
  readonly prerelease: readonly string[];
}

function parse(text: string): ParsedVersion {
  const match = text.length <= MAX_VERSION_LENGTH ? SEMVER.exec(text) : null;
  if (match === null) {
    throw new RangeError("invalid semantic version");
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  // A release outranks any of its prereleases.
  if (a.length === 0 || b.length === 0) {
    return b.length - a.length;
  }
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const difference = compareIdentifier(a[index] ?? "", b[index] ?? "");
    if (difference !== 0) {
      return difference;
    }
  }
  return a.length - b.length;
}

const NUMERIC = /^\d+$/;

function compareIdentifier(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a);
  const bNumeric = NUMERIC.test(b);
  if (aNumeric && bNumeric) {
    return Number(a) - Number(b);
  }
  if (aNumeric !== bNumeric) {
    return aNumeric ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
