/**
 * Number of bytes `text` occupies when encoded as UTF-8.
 *
 * Every retained-text bound in Jarvis is a UTF-8 byte bound, not a JavaScript string length:
 * a Persian letter is one UTF-16 code unit but two UTF-8 bytes. Lone surrogates count as the
 * three-byte replacement character an encoder would emit. Counts without allocating.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && isLowSurrogate(text.charCodeAt(index + 1))) {
      bytes += 4;
      index++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** True when `text` contains C0/C1 controls, line separators or bidirectional overrides. */
export function hasControlCharacters(text: string): boolean {
  return CONTROL_CHARACTER.test(text);
}
