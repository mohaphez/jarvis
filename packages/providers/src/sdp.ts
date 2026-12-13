import { isIP } from "node:net";

import type { CandidateScope } from "./routes.js";

/** Largest session description accepted in either direction, in bytes. */
export const SDP_MAX_BYTES = 32 * 1024;
/** Remote ICE candidates an answer may carry. */
const MAX_CANDIDATES = 16;
const MAX_LINES = 512;
const LINE = /^[a-z]=[\x20-\x7e]*$/;

/**
 * Accept a provider answer only when it is a plain audio-plus-data description: exactly one
 * Opus audio section followed by one SCTP data-channel section, a SHA-256 DTLS fingerprint and
 * at most {@link MAX_CANDIDATES} UDP candidates whose addresses are IP literals inside
 * `scope`. Any other shape is rejected before the peer sees it, so a hostile answer cannot
 * point the peer at local services or resolve names.
 */
export function isAcceptableAnswer(sdp: string, scope: CandidateScope): boolean {
  if (sdp.length > SDP_MAX_BYTES || Buffer.byteLength(sdp, "utf8") > SDP_MAX_BYTES) {
    return false;
  }
  const lines = sdp.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length === 0 || lines.length > MAX_LINES || lines[0] !== "v=0") {
    return false;
  }
  const media: string[] = [];
  let fingerprint = false;
  let opus = false;
  let candidates = 0;
  for (const line of lines) {
    if (!LINE.test(line)) {
      return false;
    }
    if (line.startsWith("m=")) {
      media.push(line);
    } else if (line.startsWith("a=fingerprint:")) {
      if (!/^a=fingerprint:sha-256 (?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(line)) {
        return false;
      }
      fingerprint = true;
    } else if (line.startsWith("a=rtpmap:")) {
      opus ||= /^a=rtpmap:\d{1,3} opus\/48000\/2$/i.test(line) && media.length === 1;
    } else if (line.startsWith("a=candidate:")) {
      candidates++;
      if (candidates > MAX_CANDIDATES || !isAcceptableCandidate(line.slice("a=".length), scope)) {
        return false;
      }
    }
  }
  return (
    media.length === 2 &&
    /^m=audio \d{1,5} UDP\/TLS\/RTP\/SAVPF( \d{1,3})+$/.test(media[0] ?? "") &&
    /^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[1] ?? "") &&
    fingerprint &&
    opus &&
    candidates > 0
  );
}

/**
 * `candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...`.
 * Only UDP and IP literals: names, including mDNS `.local`, are never resolved.
 */
function isAcceptableCandidate(candidate: string, scope: CandidateScope): boolean {
  const fields = candidate.split(" ");
  if (fields.length < 8 || fields.length > 32 || fields[6] !== "typ") {
    return false;
  }
  const [, component, transport, priority, address, port, , type] = fields;
  return (
    transport?.toLowerCase() === "udp" &&
    (component === "1" || component === "2") &&
    /^\d{1,10}$/.test(priority ?? "") &&
    isPort(port) &&
    (type === "host" || type === "srflx" || type === "prflx" || type === "relay") &&
    address !== undefined &&
    isAllowedAddress(address, scope)
  );
}

function isPort(value: string | undefined): boolean {
  if (value === undefined || !/^\d{1,5}$/.test(value)) {
    return false;
  }
  const port = Number(value);
  return port >= 1 && port <= 65_535;
}

/** Whether a candidate address is an IP literal reachable within `scope`. */
export function isAllowedAddress(address: string, scope: CandidateScope): boolean {
  const family = isIP(address);
  if (family === 4) {
    return allowedIPv4(ipv4Octets(address), scope);
  }
  if (family === 6) {
    return allowedIPv6(address.toLowerCase(), scope);
  }
  return false;
}

function ipv4Octets(address: string): number[] {
  return address.split(".").map(Number);
}

function allowedIPv4(octets: readonly number[], scope: CandidateScope): boolean {
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  // Never valid as a peer: unspecified, "this network", multicast, reserved and broadcast.
  if (a === 0 || a >= 224 || (a === 255 && b === 255 && c === 255 && d === 255)) {
    return false;
  }
  if (scope === "local") {
    return true;
  }
  const local =
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
  return !local;
}

function allowedIPv6(address: string, scope: CandidateScope): boolean {
  if (address === "::" || address.startsWith("ff")) {
    return false;
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped?.[1] !== undefined) {
    return isIP(mapped[1]) === 4 && allowedIPv4(ipv4Octets(mapped[1]), scope);
  }
  if (scope === "local") {
    return true;
  }
  const first = Number.parseInt(address.split(":")[0] ?? "", 16);
  // Public IPv6 unicast is 2000::/3. Everything else (loopback, link-local, unique local,
  // documentation, NAT64 and other mapped forms) stays private.
  return (
    address.includes(":") &&
    Number.isInteger(first) &&
    first >= 0x2000 &&
    first <= 0x3fff &&
    !address.startsWith("2001:db8:") &&
    !address.startsWith("2001:0db8:")
  );
}
