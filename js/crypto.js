/**
 * Format v1 binary wire layout (base64url-encoded, unpadded, stored in URL #fragment):
 *
 *   Offset  Len  Field
 *   ------  ---  ---------------------------------------------------------------
 *   0       1    ver_flags   High nibble: format version (0x10 = v1)
 *                            Low nibble:  bit 0 = deflate-raw compressed
 *                                         bit 1 = PADMÉ padded
 *                                         bits 2–3 = reserved (must be 0)
 *   1       1    suite_id    0x01 = PBKDF2-HMAC-SHA-512 + HKDF-SHA-512 + AES-256-GCM
 *                            0x02 = reserved for Argon2id (RFC 9106)
 *   2       3    kdf_params  24-bit big-endian PBKDF2 iteration count in 1,000-iter units
 *   5       16   salt        128-bit random KDF & HKDF salt
 *   21      12   iv          96-bit random AES-GCM IV
 *   33      32   commit_tag  256-bit HKDF-SHA-512 key-commitment tag (CMT-4)
 *   65      N    ciphertext  AES-256-GCM ciphertext + 16-byte GCM auth tag
 *
 * The entire 65-byte prefix (header || salt || iv || commit_tag) is authenticated
 * as AES-GCM AAD to prevent header/parameter tampering or downgrade attacks.
 */

export const FORMAT_VERSION = 1;
const VERSION_NIBBLE = FORMAT_VERSION << 4; // 0x10

export const FLAG_COMPRESSED = 0x01;
export const FLAG_PADDED = 0x02;
export const RESERVED_FLAGS_MASK = 0x0c;

// Suite 0x02 is reserved in the Format v1 specification for future Argon2id (RFC 9106).
export const SUITE_PBKDF2_SHA512_AES256GCM = 0x01;

export const HEADER_LENGTH = 5; // 1B ver_flags + 1B suite_id + 3B kdf_params
export const SALT_LENGTH = 16; // 128-bit random salt
export const IV_LENGTH = 12; // 96-bit random AES-GCM IV
export const COMMIT_TAG_LENGTH = 32; // 256-bit HKDF-SHA-512 key-commitment tag
export const GCM_TAG_LENGTH = 16; // 128-bit AES-GCM authentication tag

export const PREFIX_LENGTH =
  HEADER_LENGTH + SALT_LENGTH + IV_LENGTH + COMMIT_TAG_LENGTH; // 65 bytes
export const CRYPTO_OVERHEAD_BYTES = PREFIX_LENGTH + GCM_TAG_LENGTH; // 81 bytes

export const PBKDF2_ITERATIONS = 1_000_000;
export const PBKDF2_ITERATIONS_UNIT = 1_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 10_000_000;

export const PADDING_LEN_PREFIX_BYTES = 4;
export const MIN_PADDED_BYTES = 64;

export const MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB decompression-bomb guard
export const MAX_URL_LENGTH = 32_000;

export const URL_TIERS = Object.freeze([
  Object.freeze({
    id: 'universal',
    label: 'Universal',
    max: 2_000,
    severity: 'ok',
    tip: 'Fits SMS, QR, chat'
  }),
  Object.freeze({
    id: 'standard',
    label: 'Standard',
    max: 4_000,
    severity: 'info',
    tip: 'Email & chat'
  }),
  Object.freeze({
    id: 'long',
    label: 'Long',
    max: 8_000,
    severity: 'warn',
    tip: 'Discord, Slack, browsers'
  }),
  Object.freeze({
    id: 'browser',
    label: 'Browser-only',
    max: MAX_URL_LENGTH,
    severity: 'caution',
    tip: 'Browser-only — chat apps may truncate'
  }),
  Object.freeze({
    id: 'overflow',
    label: 'Too large',
    max: Infinity,
    severity: 'error',
    tip: 'Over 32k limit'
  })
]);

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const HKDF_ENC_LABEL = TEXT_ENCODER.encode('catbin-v1-aes256gcm-key');
const HKDF_COMMIT_LABEL = TEXT_ENCODER.encode('catbin-v1-key-commit');

export class InvalidKeyError extends Error {
  constructor(message = 'Incorrect key.') {
    super(message);
    this.name = 'OperationError';
    this.code = 'INVALID_KEY';
  }
}

function getCrypto() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.subtle) {
    throw new Error(
      'Web Crypto API requires a secure context (HTTPS or localhost).'
    );
  }
  return cryptoObj;
}

function concatBytes(...arrays) {
  let total = 0;
  for (const arr of arrays) {
    total += arr.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

// Constant-time comparison as defense-in-depth when verifying the key-commitment tag.
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Normalize a password/key according to RFC 8265 (PRECIS OpaqueString, §4.2)
 * plus copy-paste hygiene:
 * - Strip line breaks and invisible copy-paste characters (preserving ZWJ \u200D and \uFE0F).
 * - Map Unicode Space_Separator characters (\p{Zs}) to ASCII space (0x20).
 * - Apply Unicode NFC canonical composition.
 * - Trim accidental leading/trailing whitespace.
 */
export function normalizePassword(password) {
  if (typeof password !== 'string') {
    throw new TypeError('Key must be a string.');
  }
  return password
    .replace(/[\r\n\u2028\u2029\uFEFF\u200B\u200E\u200F]/g, '')
    .replace(/\p{Zs}/gu, ' ')
    .normalize('NFC')
    .trim();
}

/**
 * PADMÉ length-hiding bucket function (PURBs, USENIX Security 2019)
 * with a minimum bucket size of MIN_PADDED_BYTES (64 bytes).
 */
export function padmeLength(len) {
  if (len <= 0) return 0;
  if (len <= MIN_PADDED_BYTES) return MIN_PADDED_BYTES;
  const e = Math.floor(Math.log2(len));
  const s = Math.floor(Math.log2(e)) + 1;
  const lastBits = e - s;
  if (lastBits <= 0) return len;
  const step = 2 ** lastBits;
  return Math.ceil(len / step) * step;
}

export function padPayload(payloadBytes) {
  const frameLen = PADDING_LEN_PREFIX_BYTES + payloadBytes.length;
  const paddedLen = padmeLength(frameLen);
  const out = new Uint8Array(paddedLen);
  const view = new DataView(out.buffer, out.byteOffset, PADDING_LEN_PREFIX_BYTES);
  view.setUint32(0, payloadBytes.length, false);
  out.set(payloadBytes, PADDING_LEN_PREFIX_BYTES);
  return out;
}

export function unpadPayload(paddedBytes) {
  if (paddedBytes.length < PADDING_LEN_PREFIX_BYTES) {
    throw new Error('Corrupted padded payload.');
  }
  const view = new DataView(
    paddedBytes.buffer,
    paddedBytes.byteOffset,
    PADDING_LEN_PREFIX_BYTES
  );
  const payloadLen = view.getUint32(0, false);
  const payloadEnd = PADDING_LEN_PREFIX_BYTES + payloadLen;
  if (payloadEnd > paddedBytes.length) {
    throw new Error('Corrupted padded payload.');
  }
  for (let i = payloadEnd; i < paddedBytes.length; i++) {
    if (paddedBytes[i] !== 0) {
      throw new Error('Corrupted padded payload.');
    }
  }
  return paddedBytes.subarray(PADDING_LEN_PREFIX_BYTES, payloadEnd);
}

export function base64UrlLength(byteLength) {
  if (byteLength <= 0) return 0;
  return Math.ceil((byteLength * 4) / 3);
}

export function toBase64Url(bytes) {
  return bytes.toBase64({ alphabet: 'base64url', omitPadding: true });
}

export function fromBase64Url(str) {
  if (typeof str !== 'string' || str.length === 0) {
    throw new Error('Payload is empty.');
  }
  // Reject padding ('='), whitespace, and non-base64url chars explicitly before decoding.
  if (!BASE64URL_RE.test(str) || str.length % 4 === 1) {
    throw new Error('Invalid base64url encoding.');
  }
  return Uint8Array.fromBase64(str, { alphabet: 'base64url' });
}

async function readStreamToBytes(stream, maxBytes = Infinity) {
  const reader = stream.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error('Decompressed payload exceeds safety limit.');
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function compressPayload(text) {
  const rawBytes = TEXT_ENCODER.encode(text);

  if (typeof CompressionStream === 'function' && rawBytes.length > 0) {
    try {
      const stream = new Blob([rawBytes])
        .stream()
        .pipeThrough(new CompressionStream('deflate-raw'));
      const compressedBytes = await readStreamToBytes(stream);

      if (compressedBytes.length < rawBytes.length) {
        return {
          bytes: compressedBytes,
          compressed: true,
          rawLength: rawBytes.length
        };
      }
    } catch {
      // Fallback to uncompressed UTF-8 if stream compression is unavailable.
    }
  }

  return {
    bytes: rawBytes,
    compressed: false,
    rawLength: rawBytes.length
  };
}

export async function decompressPayload(bytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser lacks DecompressionStream support.');
  }

  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const combined = await readStreamToBytes(stream, MAX_DECOMPRESSED_BYTES);

  return TEXT_DECODER.decode(combined);
}

export async function estimateUrlLength(text, baseUrl = '') {
  const payload = await compressPayload(text);
  const paddedBytes = padmeLength(PADDING_LEN_PREFIX_BYTES + payload.bytes.length);
  const totalBytes = CRYPTO_OVERHEAD_BYTES + paddedBytes;
  const encodedLength = base64UrlLength(totalBytes);
  const urlLength = baseUrl.length + 1 + encodedLength; // +1 for '#'
  const savedPercent =
    payload.compressed && payload.rawLength > 0
      ? Math.round((1 - payload.bytes.length / payload.rawLength) * 100)
      : 0;

  return {
    urlLength,
    encodedLength,
    rawBytes: payload.rawLength,
    payloadBytes: payload.bytes.length,
    paddedBytes,
    compressed: payload.compressed,
    savedPercent
  };
}

export function getUrlTier(urlLength) {
  for (const tier of URL_TIERS) {
    if (urlLength <= tier.max) {
      return tier;
    }
  }
  return URL_TIERS.at(-1);
}

// Store PBKDF2 iterations in units of 1,000 so up to ~16.7B iterations fit in 3 bytes.
function encodePbkdf2Params(iterations) {
  const units = Math.round(iterations / PBKDF2_ITERATIONS_UNIT);
  if (units <= 0 || units > 0xffffff) {
    throw new RangeError('PBKDF2 iteration count out of encodable range.');
  }
  return new Uint8Array([
    (units >> 16) & 0xff,
    (units >> 8) & 0xff,
    units & 0xff
  ]);
}

function parsePbkdf2Params(paramBytes) {
  if (paramBytes.length !== 3) {
    return { valid: false, error: 'Invalid PBKDF2 parameter block.' };
  }
  const units = (paramBytes[0] << 16) | (paramBytes[1] << 8) | paramBytes[2];
  const iterations = units * PBKDF2_ITERATIONS_UNIT;
  if (units === 0 || iterations < MIN_PBKDF2_ITERATIONS) {
    return {
      valid: false,
      error: 'Unsafe KDF iteration count.'
    };
  }
  if (iterations > MAX_PBKDF2_ITERATIONS) {
    return {
      valid: false,
      error: 'Excessive KDF iteration count.'
    };
  }
  return { valid: true, params: { iterations } };
}

async function derivePbkdf2Ikm(crypto, normalizedPassword, salt, params) {
  const passwordBytes = TEXT_ENCODER.encode(normalizedPassword);
  let keyMaterial;
  try {
    keyMaterial = await crypto.subtle.importKey(
      'raw',
      passwordBytes,
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
  } finally {
    passwordBytes.fill(0);
  }

  const ikmBuf = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: params.iterations,
      hash: 'SHA-512'
    },
    keyMaterial,
    256
  );

  return new Uint8Array(ikmBuf);
}

const V1_SUITES = Object.freeze({
  [SUITE_PBKDF2_SHA512_AES256GCM]: Object.freeze({
    name: 'PBKDF2-HMAC-SHA-512 + HKDF-SHA-512 + AES-256-GCM',
    parseParams: parsePbkdf2Params,
    deriveIkm: derivePbkdf2Ikm
  })
});

function validateV1(bytes) {
  if (bytes.length < CRYPTO_OVERHEAD_BYTES) {
    return {
      valid: false,
      error: 'Link is incomplete or truncated.'
    };
  }

  const verFlags = bytes[0];
  if ((verFlags & RESERVED_FLAGS_MASK) !== 0) {
    return {
      valid: false,
      error: 'Corrupted link header or unsupported flags.'
    };
  }

  const suiteId = bytes[1];
  const suite = V1_SUITES[suiteId];
  if (!suite) {
    return {
      valid: false,
      error: `Unsupported cipher suite (0x${suiteId.toString(16).padStart(2, '0')}).`
    };
  }

  const parsedParams = suite.parseParams(bytes.subarray(2, HEADER_LENGTH));
  if (!parsedParams.valid) {
    return { valid: false, error: parsedParams.error };
  }

  const compressed = (verFlags & FLAG_COMPRESSED) !== 0;
  const padded = (verFlags & FLAG_PADDED) !== 0;
  if (padded && bytes.length < CRYPTO_OVERHEAD_BYTES + PADDING_LEN_PREFIX_BYTES) {
    return {
      valid: false,
      error: 'Link is incomplete or truncated.'
    };
  }

  return {
    valid: true,
    version: FORMAT_VERSION,
    suiteId,
    compressed,
    padded,
    kdfParams: parsedParams.params,
    byteLength: bytes.length
  };
}

const FORMAT_VALIDATORS = Object.freeze({
  [FORMAT_VERSION]: validateV1
});

// Single-pass decode + validation so decrypt() does not base64url-decode twice.
function parsePayload(payloadStr) {
  if (typeof payloadStr !== 'string' || payloadStr.trim().length === 0) {
    return { valid: false, error: 'Missing encrypted payload.' };
  }

  let bytes;
  try {
    bytes = fromBase64Url(payloadStr.trim());
  } catch {
    return {
      valid: false,
      error: 'Invalid characters or truncated link.'
    };
  }

  if (bytes.length < 1) {
    return {
      valid: false,
      error: 'Link is incomplete or truncated.'
    };
  }

  const version = (bytes[0] & 0xf0) >> 4;
  const validator = FORMAT_VALIDATORS[version];
  if (!validator) {
    return {
      valid: false,
      error: `Unsupported link format version (v${version}).`
    };
  }

  const result = validator(bytes);
  if (!result.valid) {
    return result;
  }

  return { ...result, bytes };
}

export function validatePayload(payloadStr) {
  const parsed = parsePayload(payloadStr);
  if (!parsed.valid) {
    return parsed;
  }
  const { bytes: _bytes, ...meta } = parsed;
  return meta;
}

/**
 * Derive domain-separated AES-256-GCM encryption key and 256-bit CMT-4 key-commitment
 * tag bound to (header || salt || iv), preventing invisible-salamander multi-key attacks.
 */
async function expandKeys(crypto, ikm, header, salt, iv, usage) {
  let hkdfKey;
  try {
    hkdfKey = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, [
      'deriveKey',
      'deriveBits'
    ]);
  } finally {
    ikm.fill(0);
  }

  const context = concatBytes(header, salt, iv);
  const encInfo = concatBytes(HKDF_ENC_LABEL, context);
  const commitInfo = concatBytes(HKDF_COMMIT_LABEL, context);

  const [encKey, commitTagBuf] = await Promise.all([
    crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-512',
        salt,
        info: encInfo
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage]
    ),
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-512',
        salt,
        info: commitInfo
      },
      hkdfKey,
      COMMIT_TAG_LENGTH * 8
    )
  ]);

  return {
    encKey,
    commitTag: new Uint8Array(commitTagBuf)
  };
}

export async function encrypt(password, text) {
  const normalizedPassword = normalizePassword(password);
  if (normalizedPassword.length === 0) {
    throw new Error('Key cannot be empty.');
  }

  const crypto = getCrypto();
  const payload = await compressPayload(text);
  const paddedPlaintext = padPayload(payload.bytes);

  const verFlags =
    VERSION_NIBBLE | (payload.compressed ? FLAG_COMPRESSED : 0) | FLAG_PADDED;
  const kdfParamBytes = encodePbkdf2Params(PBKDF2_ITERATIONS);

  const header = new Uint8Array(HEADER_LENGTH);
  header[0] = verFlags;
  header[1] = SUITE_PBKDF2_SHA512_AES256GCM;
  header.set(kdfParamBytes, 2);

  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));

  const suite = V1_SUITES[SUITE_PBKDF2_SHA512_AES256GCM];
  const ikm = await suite.deriveIkm(crypto, normalizedPassword, salt, {
    iterations: PBKDF2_ITERATIONS
  });
  const { encKey, commitTag } = await expandKeys(
    crypto,
    ikm,
    header,
    salt,
    iv,
    'encrypt'
  );

  const aad = concatBytes(header, salt, iv, commitTag);
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
    encKey,
    paddedPlaintext
  );

  const encryptedBytes = new Uint8Array(encryptedBuf);
  const result = concatBytes(aad, encryptedBytes);
  return toBase64Url(result);
}

async function decryptV1(crypto, normalizedPassword, bytes, meta) {
  const header = bytes.subarray(0, HEADER_LENGTH);
  const salt = bytes.subarray(HEADER_LENGTH, HEADER_LENGTH + SALT_LENGTH);
  const iv = bytes.subarray(
    HEADER_LENGTH + SALT_LENGTH,
    HEADER_LENGTH + SALT_LENGTH + IV_LENGTH
  );
  const storedCommitTag = bytes.subarray(
    HEADER_LENGTH + SALT_LENGTH + IV_LENGTH,
    PREFIX_LENGTH
  );
  const aad = bytes.subarray(0, PREFIX_LENGTH);
  const ciphertext = bytes.subarray(PREFIX_LENGTH);

  const suite = V1_SUITES[meta.suiteId];
  const ikm = await suite.deriveIkm(crypto, normalizedPassword, salt, meta.kdfParams);
  const { encKey, commitTag: expectedCommitTag } = await expandKeys(
    crypto,
    ikm,
    header,
    salt,
    iv,
    'decrypt'
  );

  let commitMatch = false;
  try {
    commitMatch = constantTimeEqual(expectedCommitTag, storedCommitTag);
  } finally {
    expectedCommitTag.fill(0);
  }

  if (!commitMatch) {
    throw new InvalidKeyError();
  }

  let decryptedBuf;
  try {
    decryptedBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      encKey,
      ciphertext
    );
  } catch (err) {
    if (err?.name === 'OperationError') {
      throw new InvalidKeyError();
    }
    throw err;
  }

  const plainBytes = new Uint8Array(decryptedBuf);
  const innerBytes = meta.padded ? unpadPayload(plainBytes) : plainBytes;

  if (meta.compressed) {
    return decompressPayload(innerBytes);
  }

  return TEXT_DECODER.decode(innerBytes);
}

const FORMAT_DECODERS = Object.freeze({
  [FORMAT_VERSION]: decryptV1
});

export async function decrypt(password, payloadStr) {
  const parsed = parsePayload(payloadStr);
  if (!parsed.valid) {
    throw new Error(parsed.error);
  }

  const normalizedPassword = normalizePassword(password);
  if (normalizedPassword.length === 0) {
    throw new Error('Key cannot be empty.');
  }

  const crypto = getCrypto();
  const decoder = FORMAT_DECODERS[parsed.version];
  return decoder(crypto, normalizedPassword, parsed.bytes, parsed);
}
