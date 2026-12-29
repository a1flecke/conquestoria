import type { Result } from '@/kernel/result';

/**
 * Synchronous, dependency-free LZ77 (LZ4-style 64 KB sliding window) + 15-bit BMP UTF-16 codec
 * designed for fast, Unicode-safe emergency persistence inside browser `localStorage` (#2458 M1.4).
 *
 * Output code units stay strictly inside U+0020..U+801F (32,768 printable/BMP code points,
 * zero NULs, zero C0 control chars, zero UTF-16 surrogates), packing 15 bits per UTF-16 code unit
 * (1.875 payload bytes per UTF-16 character).
 */

const LZ_UTF16_CODEC_VERSION = 1 as const;
const DEFAULT_MAX_LZ_INPUT_CHARS = 2_400_000;
const DEFAULT_MAX_LZ_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

const HEADER_BYTES = 22;
const MAGIC_0 = 0x43; // 'C'
const MAGIC_1 = 0x51; // 'Q'
const MAGIC_2 = 0x4c; // 'L'
const MAGIC_3 = 0x5a; // 'Z'
const MODE_LZ = 0;
const MODE_RAW = 1;

const UTF16_OFFSET = 0x0020;
const UTF16_MAX = UTF16_OFFSET + 0x7fff; // 0x801F (< 0xD800 surrogate range)

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 4;
const MAX_OFFSET = 65535;
const MFLIMIT = 12;
const LAST_LITERALS = 5;

export type LzUtf16ErrorCode =
  | 'invalid-input'
  | 'unsupported-version'
  | 'corrupt-stream'
  | 'length-limit'
  | 'checksum-mismatch'
  | 'invalid-utf8';

export interface LzUtf16Error {
  readonly code: LzUtf16ErrorCode;
  readonly message: string;
}

export type LzUtf16CompressResult = Result<
  {
    readonly encoded: string;
    readonly rawUtf8Bytes: number;
    readonly compressedBytes: number;
  },
  LzUtf16Error
>;

export type LzUtf16DecompressResult = Result<
  {
    readonly text: string;
    readonly rawUtf8Bytes: number;
    readonly compressedBytes: number;
  },
  LzUtf16Error
>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const reusableHashTable = new Int32Array(HASH_SIZE);

function fail(code: LzUtf16ErrorCode, message: string): { readonly ok: false; readonly reason: LzUtf16Error } {
  return { ok: false, reason: { code, message } };
}

function computeDualChecksum(bytes: Uint8Array): { readonly a: number; readonly b: number } {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    h1 ^= byte;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= byte ^ ((i & 0xff) + 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h2 ^= h2 >>> 13;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;
  return { a: h1 >>> 0, b: h2 >>> 0 };
}

function writeUint32LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  const b0 = buf[offset] ?? 0;
  const b1 = buf[offset + 1] ?? 0;
  const b2 = buf[offset + 2] ?? 0;
  const b3 = buf[offset + 3] ?? 0;
  return ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0);
}

function hash4(src: Uint8Array, pos: number): number {
  const b0 = src[pos] ?? 0;
  const b1 = src[pos + 1] ?? 0;
  const b2 = src[pos + 2] ?? 0;
  const b3 = src[pos + 3] ?? 0;
  const val = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  return (Math.imul(val, 2654435761) >>> (32 - HASH_BITS)) & HASH_MASK;
}

function compressLzBlock(src: Uint8Array): Uint8Array | null {
  const len = src.length;
  if (len < MFLIMIT + 1) return null;

  // Worst-case compressed output buffer bounded to src.length so incompressible inputs fall back to MODE_RAW.
  const out = new Uint8Array(len);
  let outPos = 0;

  reusableHashTable.fill(-1);
  const matchLimit = len - LAST_LITERALS;
  const mfLimit = len - MFLIMIT;

  let anchor = 0;
  let pos = 0;

  while (pos <= mfLimit) {
    const h = hash4(src, pos);
    const ref = reusableHashTable[h] ?? -1;
    reusableHashTable[h] = pos;

    if (
      ref < 0
      || pos - ref > MAX_OFFSET
      || (src[ref] ?? -1) !== (src[pos] ?? -2)
      || (src[ref + 1] ?? -1) !== (src[pos + 1] ?? -2)
      || (src[ref + 2] ?? -1) !== (src[pos + 2] ?? -2)
      || (src[ref + 3] ?? -1) !== (src[pos + 3] ?? -2)
    ) {
      pos += 1;
      continue;
    }

    const offset = pos - ref;
    let matchLen = MIN_MATCH;
    while (pos + matchLen < matchLimit && (src[ref + matchLen] ?? -1) === (src[pos + matchLen] ?? -2)) {
      matchLen += 1;
    }

    const litLen = pos - anchor;
    const matchExtra = matchLen - MIN_MATCH;
    const needed = 1
      + (litLen >= 15 ? Math.floor((litLen - 15) / 255) + 1 : 0)
      + litLen
      + 2
      + (matchExtra >= 15 ? Math.floor((matchExtra - 15) / 255) + 1 : 0);
    if (outPos + needed >= len) return null;

    const tokenLit = litLen >= 15 ? 15 : litLen;
    const tokenMatch = matchExtra >= 15 ? 15 : matchExtra;
    out[outPos++] = (tokenLit << 4) | tokenMatch;

    if (litLen >= 15) {
      let rem = litLen - 15;
      while (rem >= 255) {
        out[outPos++] = 255;
        rem -= 255;
      }
      out[outPos++] = rem;
    }

    if (litLen > 0) {
      out.set(src.subarray(anchor, pos), outPos);
      outPos += litLen;
    }

    out[outPos++] = offset & 0xff;
    out[outPos++] = (offset >>> 8) & 0xff;

    if (matchExtra >= 15) {
      let rem = matchExtra - 15;
      while (rem >= 255) {
        out[outPos++] = 255;
        rem -= 255;
      }
      out[outPos++] = rem;
    }

    pos += matchLen;
    anchor = pos;
    if (pos <= mfLimit) {
      // Index the byte right before the new anchor to catch adjacent matches.
      reusableHashTable[hash4(src, pos - 2)] = pos - 2;
    }
  }

  // Emit trailing literals
  const lastLitLen = len - anchor;
  const tailNeeded = 1 + (lastLitLen >= 15 ? Math.floor((lastLitLen - 15) / 255) + 1 : 0) + lastLitLen;
  if (outPos + tailNeeded >= len) return null;

  out[outPos++] = (lastLitLen >= 15 ? 15 : lastLitLen) << 4;
  if (lastLitLen >= 15) {
    let rem = lastLitLen - 15;
    while (rem >= 255) {
      out[outPos++] = 255;
      rem -= 255;
    }
    out[outPos++] = rem;
  }
  if (lastLitLen > 0) {
    out.set(src.subarray(anchor, len), outPos);
    outPos += lastLitLen;
  }

  return out.subarray(0, outPos);
}

function decompressLzBlock(
  stream: Uint8Array,
  start: number,
  end: number,
  uncompressedBytes: number,
): Result<{ readonly bytes: Uint8Array }, LzUtf16Error> {
  const out = new Uint8Array(uncompressedBytes);
  let inPos = start;
  let outPos = 0;

  while (inPos < end) {
    const token = stream[inPos++];
    if (token === undefined) {
      return fail('corrupt-stream', 'Unexpected end of LZ stream while reading token.');
    }

    let litLen = token >>> 4;
    if (litLen === 15) {
      let extra = 255;
      while (extra === 255) {
        if (inPos >= end) {
          return fail('corrupt-stream', 'Truncated literal length extension in LZ stream.');
        }
        extra = stream[inPos++] ?? 0;
        litLen += extra;
        if (litLen > uncompressedBytes - outPos) {
          return fail('corrupt-stream', 'LZ literal length exceeds declared uncompressed size.');
        }
      }
    }

    if (inPos + litLen > end) {
      return fail('corrupt-stream', 'LZ literal run extends past compressed payload.');
    }
    if (outPos + litLen > uncompressedBytes) {
      return fail('corrupt-stream', 'LZ literal run overflows uncompressed output buffer.');
    }
    if (litLen > 0) {
      out.set(stream.subarray(inPos, inPos + litLen), outPos);
      inPos += litLen;
      outPos += litLen;
    }

    if (inPos === end) break;

    if (inPos + 2 > end) {
      return fail('corrupt-stream', 'Truncated match offset in LZ stream.');
    }
    const lo = stream[inPos++] ?? 0;
    const hi = stream[inPos++] ?? 0;
    const offset = lo | (hi << 8);
    if (offset === 0 || offset > outPos) {
      return fail('corrupt-stream', `Invalid LZ match offset ${offset} at output position ${outPos}.`);
    }

    let matchLen = (token & 0x0f) + MIN_MATCH;
    if ((token & 0x0f) === 15) {
      let extra = 255;
      while (extra === 255) {
        if (inPos >= end) {
          return fail('corrupt-stream', 'Truncated match length extension in LZ stream.');
        }
        extra = stream[inPos++] ?? 0;
        matchLen += extra;
        if (matchLen > uncompressedBytes - outPos) {
          return fail('corrupt-stream', 'LZ match length exceeds declared uncompressed size.');
        }
      }
    }

    if (outPos + matchLen > uncompressedBytes) {
      return fail('corrupt-stream', 'LZ match run overflows uncompressed output buffer.');
    }

    let copySrc = outPos - offset;
    for (let i = 0; i < matchLen; i++) {
      out[outPos++] = out[copySrc++] ?? 0;
    }
  }

  if (outPos !== uncompressedBytes) {
    return fail('corrupt-stream', `Decompressed byte count ${outPos} does not match header (${uncompressedBytes}).`);
  }
  return { ok: true, bytes: out };
}

function expectedUtf16CharsForBytes(byteLength: number): number {
  return Math.ceil((byteLength * 8) / 15);
}

function packBytesToUtf16(bytes: Uint8Array): string {
  const charCount = expectedUtf16CharsForBytes(bytes.length);
  const chunks: string[] = [];
  const CHUNK = 4096;
  const codes = new Array<number>(Math.min(CHUNK, charCount));
  let codePos = 0;

  let bitBuf = 0;
  let bitCount = 0;

  for (let i = 0; i < bytes.length; i++) {
    bitBuf = (bitBuf << 8) | (bytes[i] ?? 0);
    bitCount += 8;
    while (bitCount >= 15) {
      bitCount -= 15;
      const val = (bitBuf >>> bitCount) & 0x7fff;
      codes[codePos++] = UTF16_OFFSET + val;
      if (codePos === CHUNK) {
        chunks.push(String.fromCharCode(...codes));
        codePos = 0;
      }
    }
  }

  if (bitCount > 0) {
    const val = (bitBuf << (15 - bitCount)) & 0x7fff;
    codes[codePos++] = UTF16_OFFSET + val;
  }

  if (codePos > 0) {
    chunks.push(String.fromCharCode(...codes.slice(0, codePos)));
  }

  return chunks.join('');
}

function unpackUtf16ToBytes(encoded: string): Result<{ readonly bytes: Uint8Array; readonly trailingBitsNonZero: boolean }, LzUtf16Error> {
  const maxBytes = Math.floor((encoded.length * 15) / 8);
  const out = new Uint8Array(maxBytes);
  let outPos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  for (let i = 0; i < encoded.length; i++) {
    const code = encoded.charCodeAt(i);
    if (code < UTF16_OFFSET || code > UTF16_MAX) {
      return fail('corrupt-stream', `Invalid UTF-16 codec symbol 0x${code.toString(16)} at index ${i}.`);
    }
    bitBuf = (bitBuf << 15) | (code - UTF16_OFFSET);
    bitCount += 15;
    while (bitCount >= 8) {
      bitCount -= 8;
      out[outPos++] = (bitBuf >>> bitCount) & 0xff;
    }
  }

  const remainderMask = bitCount > 0 ? ((1 << bitCount) - 1) : 0;
  const trailingBitsNonZero = bitCount > 0 && (bitBuf & remainderMask) !== 0;
  return { ok: true, bytes: out.subarray(0, outPos), trailingBitsNonZero };
}

export function compressToUtf16(
  input: string,
  options: { readonly maxOutputChars?: number } = {},
): LzUtf16CompressResult {
  const utf8 = textEncoder.encode(input);
  if (utf8.length > DEFAULT_MAX_LZ_UNCOMPRESSED_BYTES) {
    return fail('length-limit', `Input UTF-8 byte length (${utf8.length}) exceeds maximum (${DEFAULT_MAX_LZ_UNCOMPRESSED_BYTES}).`);
  }

  const checksum = computeDualChecksum(utf8);
  const compressedPayload = compressLzBlock(utf8);
  const mode = compressedPayload !== null ? MODE_LZ : MODE_RAW;
  const payload = compressedPayload ?? utf8;
  const totalBytes = HEADER_BYTES + payload.length;
  const outputChars = expectedUtf16CharsForBytes(totalBytes);
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_LZ_INPUT_CHARS;
  if (outputChars > maxOutputChars) {
    return fail('length-limit', `Compressed UTF-16 output (${outputChars} chars) exceeds limit (${maxOutputChars}).`);
  }

  const framed = new Uint8Array(totalBytes);
  framed[0] = MAGIC_0;
  framed[1] = MAGIC_1;
  framed[2] = MAGIC_2;
  framed[3] = MAGIC_3;
  framed[4] = LZ_UTF16_CODEC_VERSION;
  framed[5] = mode;
  writeUint32LE(framed, 6, utf8.length);
  writeUint32LE(framed, 10, payload.length);
  writeUint32LE(framed, 14, checksum.a);
  writeUint32LE(framed, 18, checksum.b);
  framed.set(payload, HEADER_BYTES);

  return {
    ok: true,
    encoded: packBytesToUtf16(framed),
    rawUtf8Bytes: utf8.length,
    compressedBytes: totalBytes,
  };
}

export function decompressFromUtf16(
  encoded: string,
  options: { readonly maxInputChars?: number; readonly maxUncompressedBytes?: number } = {},
): LzUtf16DecompressResult {
  if (encoded.length === 0) {
    return fail('invalid-input', 'Encoded UTF-16 payload must be a non-empty string.');
  }
  const maxInputChars = options.maxInputChars ?? DEFAULT_MAX_LZ_INPUT_CHARS;
  if (encoded.length > maxInputChars) {
    return fail('length-limit', `Encoded UTF-16 payload (${encoded.length} chars) exceeds limit (${maxInputChars}).`);
  }

  const unpacked = unpackUtf16ToBytes(encoded);
  if (!unpacked.ok) return unpacked;
  const { bytes, trailingBitsNonZero } = unpacked;

  if (bytes.length < HEADER_BYTES) {
    return fail('corrupt-stream', 'Encoded stream is shorter than the codec header.');
  }
  if (
    bytes[0] !== MAGIC_0
    || bytes[1] !== MAGIC_1
    || bytes[2] !== MAGIC_2
    || bytes[3] !== MAGIC_3
  ) {
    return fail('corrupt-stream', 'Invalid LZ/UTF-16 codec magic header.');
  }
  const version = bytes[4] ?? 0;
  if (version !== LZ_UTF16_CODEC_VERSION) {
    return fail('unsupported-version', `Unsupported LZ/UTF-16 codec version ${version}.`);
  }
  const mode = bytes[5] ?? -1;
  if (mode !== MODE_LZ && mode !== MODE_RAW) {
    return fail('corrupt-stream', `Unknown LZ/UTF-16 codec mode ${mode}.`);
  }

  const uncompressedBytes = readUint32LE(bytes, 6);
  const payloadBytes = readUint32LE(bytes, 10);
  const expectedA = readUint32LE(bytes, 14);
  const expectedB = readUint32LE(bytes, 18);

  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_LZ_UNCOMPRESSED_BYTES;
  if (uncompressedBytes > maxUncompressedBytes) {
    return fail('length-limit', `Declared uncompressed size (${uncompressedBytes} bytes) exceeds limit (${maxUncompressedBytes}).`);
  }

  const expectedTotalBytes = HEADER_BYTES + payloadBytes;
  if (encoded.length !== expectedUtf16CharsForBytes(expectedTotalBytes)) {
    return fail('corrupt-stream', 'Encoded length does not match header payload length (truncated or trailing data).');
  }
  if (trailingBitsNonZero || bytes.length < expectedTotalBytes) {
    return fail('corrupt-stream', 'Encoded stream has invalid padding or truncated payload.');
  }
  // Ensure any trailing zero-padded byte beyond expectedTotalBytes (at most 1 byte due to 15-bit alignment) is 0.
  for (let i = expectedTotalBytes; i < bytes.length; i++) {
    if ((bytes[i] ?? 0) !== 0) {
      return fail('corrupt-stream', 'Encoded stream contains non-zero trailing padding bytes.');
    }
  }

  let rawUtf8: Uint8Array;
  if (mode === MODE_RAW) {
    if (payloadBytes !== uncompressedBytes) {
      return fail('corrupt-stream', 'Raw codec payload length does not match declared uncompressed size.');
    }
    rawUtf8 = bytes.subarray(HEADER_BYTES, expectedTotalBytes);
  } else {
    const decompressed = decompressLzBlock(bytes, HEADER_BYTES, expectedTotalBytes, uncompressedBytes);
    if (!decompressed.ok) return decompressed;
    rawUtf8 = decompressed.bytes;
  }

  const actualChecksum = computeDualChecksum(rawUtf8);
  if (actualChecksum.a !== expectedA || actualChecksum.b !== expectedB) {
    return fail('checksum-mismatch', 'LZ/UTF-16 payload checksum mismatch.');
  }

  let text: string;
  try {
    text = textDecoder.decode(rawUtf8);
  } catch {
    return fail('invalid-utf8', 'Decompressed bytes are not valid UTF-8.');
  }

  return {
    ok: true,
    text,
    rawUtf8Bytes: uncompressedBytes,
    compressedBytes: expectedTotalBytes,
  };
}
