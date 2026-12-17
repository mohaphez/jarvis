import { isIP } from "node:net";

import type { AnswerRejection } from "./attempt.js";
import type { CandidateScope } from "./routes.js";

/** Largest session description accepted in either direction, in bytes. */
export const SDP_MAX_BYTES = 32 * 1024;
/** Remote ICE candidates an answer may leave for the peer. */
const MAX_CANDIDATES = 16;
const MAX_LINES = 512;
const LINE = /^[a-z]=[\x20-\x7e]*$/;
/** The hash name is case-insensitive (RFC 8122); the value is 32 hex bytes. */
const FINGERPRINT = /^a=fingerprint:sha-256 (?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;

/** ICE candidates in an answer: how many it carried and how many the peer receives. */
export interface CandidateCounts {
  readonly seen: number;
  readonly used: number;
}

export type AnswerCheck =
  | { readonly ok: true; readonly sdp: string; readonly candidates: CandidateCounts }
  | { readonly ok: false; readonly rejection: AnswerRejection; readonly candidates: CandidateCounts };

/**
 * Check a provider answer and return the description the peer may receive. It must be a plain
 * audio-plus-data description: exactly one Opus audio section followed by one SCTP
 * data-channel section and a SHA-256 DTLS fingerprint.
 *
 * Every ICE candidate line must follow the candidate grammar, or the whole answer is
 * rejected. A well-formed candidate Jarvis never uses (not UDP, not component 1 or 2, an
 * unknown type, a name instead of an IP literal, or an address outside `scope`) is removed
 * before the peer sees it, as the live-verified Python driver did: the peer can never be
 * pointed at local services or resolve names. At least one and at most
 * {@link MAX_CANDIDATES} candidates must remain.
 */
export function checkAnswer(sdp: string, scope: CandidateScope): AnswerCheck {
  let seen = 0;
  let used = 0;
  const reject = (rejection: AnswerRejection): AnswerCheck => ({ ok: false, rejection, candidates: { seen, used } });
  if (sdp.length > SDP_MAX_BYTES || Buffer.byteLength(sdp, "utf8") > SDP_MAX_BYTES) {
    return reject("sdp_size");
  }
  const lines = sdp.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length === 0 || lines.length > MAX_LINES || lines[0] !== "v=0") {
    return reject("sdp_structure");
  }
  const media: string[] = [];
  const kept: string[] = [];
  let fingerprint = false;
  let opus = false;
  for (const line of lines) {
    if (!LINE.test(line)) {
      return reject("sdp_structure");
    }
    if (line.startsWith("m=")) {
      media.push(line);
    } else if (line.startsWith("a=fingerprint:")) {
      if (!FINGERPRINT.test(line)) {
        return reject("sdp_fingerprint");
      }
      fingerprint = true;
    } else if (line.startsWith("a=rtpmap:")) {
      opus ||= /^a=rtpmap:\d{1,3} opus\/48000\/2$/i.test(line) && media.length === 1;
    } else if (line.startsWith("a=candidate:")) {
      seen++;
      const use = candidateUse(line.slice("a=".length), scope);
      if (use === "malformed") {
        return reject("sdp_candidate_malformed");
      }
      if (use === "skip") {
        continue;
      }
      used++;
      if (used > MAX_CANDIDATES) {
        return reject("sdp_too_many_candidates");
      }
    }
    kept.push(line);
  }
  if (
    media.length !== 2 ||
    !/^m=audio \d{1,5} UDP\/TLS\/RTP\/SAVPF( \d{1,3})+$/.test(media[0] ?? "") ||
    !/^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[1] ?? "")
  ) {
    return reject("sdp_media");
  }
  if (!fingerprint) {
    return reject("sdp_fingerprint");
  }
  if (!opus) {
    return reject("sdp_codec");
  }
  if (used === 0) {
    return reject("sdp_no_usable_candidate");
  }
  // Unchanged answers pass through byte for byte; a filtered one is rebuilt with CRLF.
  const answer = used === seen ? sdp : `${kept.join("\r\n")}\r\n`;
  return { ok: true, sdp: answer, candidates: { seen, used } };
}

/**
 * `candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...`
 * (RFC 8839). `malformed` breaks that grammar; `skip` is well-formed but never used. Only UDP
 * and IP literals are used: names, including mDNS `.local`, are never resolved.
 */
function candidateUse(candidate: string, scope: CandidateScope): "use" | "skip" | "malformed" {
  const fields = candidate.split(" ");
  if (fields.length < 8 || fields.length > 32 || fields[6] !== "typ") {
    return "malformed";
  }
  const [foundation, component, transport, priority, address, port, , type] = fields;
  if (
    foundation === "candidate:" ||
    !/^\d{1,3}$/.test(component ?? "") ||
    !transport ||
    !/^\d{1,10}$/.test(priority ?? "") ||
    !address ||
    !/^\d{1,5}$/.test(port ?? "") ||
    !type
  ) {
    return "malformed";
  }
  const usable =
    transport.toLowerCase() === "udp" &&
    (component === "1" || component === "2") &&
    isPort(port) &&
    (type === "host" || type === "srflx" || type === "prflx" || type === "relay") &&
    isAllowedAddress(address, scope);
  return usable ? "use" : "skip";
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
