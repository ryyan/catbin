import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CRYPTO_OVERHEAD_BYTES,
  FLAG_COMPRESSED,
  FLAG_PADDED,
  FORMAT_VERSION,
  HEADER_LENGTH,
  IV_LENGTH,
  InvalidKeyError,
  MAX_URL_LENGTH,
  MIN_PADDED_BYTES,
  PBKDF2_ITERATIONS,
  PREFIX_LENGTH,
  RESERVED_FLAGS_MASK,
  SALT_LENGTH,
  SUITE_PBKDF2_SHA512_AES256GCM,
  decrypt,
  encrypt,
  estimateUrlLength,
  fromBase64Url,
  getUrlTier,
  normalizePassword,
  padPayload,
  padmeLength,
  toBase64Url,
  unpadPayload,
  validatePayload
} from '../js/crypto.js';

// Frozen v1 payloads generated before the ES2025 refactor to guarantee wire compatibility.
const FROZEN_V1_SHORT = {
  key: 'correct-horse-battery-staple',
  plaintext: 'hello catbin',
  payload:
    'EgEAA-gqdEUZsioZAIBlxM9kcLkfTB6FRdDYRKPJXcmb3_jAFDlxaUyRSEYgPfCTvMUyKz-fUfVA1eDOtG_un2Qj9Jwku3CZMOruLpXuoFTle9kJR5NBNkIIs3ox7hRUuGGK9bzzZSzHEJM9x5ssUQiPLppzKTlGUDv8Dsd9cVUjQEMoXCclExRrAI2niBVeKQ'
};

const FROZEN_V1_LONG = {
  // NFD equivalent of the original key '  café\u200B  secret  '
  key: 'cafe\u0301  secret',
  plaintext: 'catbin '.repeat(120),
  payload:
    'EwEAA-i64dz9qTfBeNKM3lIErC8tm-D16Aijgg6vWQXJjQ-J_1GYesNKk_oQ4AOIczH9ocvtQW4nUhipxyVXsypNVtEQD_2fdVIYQ3T_fI_sY9T3OvaxtB_aBfqbDZu0SjRMB9CIynFut3eaRic-d-WlJ9bXlmf3E7Mm7JE5Et-ikWLZyczpB-2nU7xRRbfiCA'
};

describe('frozen v1 compatibility vectors', () => {
  test('decrypts frozen v1 uncompressed payload', async () => {
    const meta = validatePayload(FROZEN_V1_SHORT.payload);
    assert.equal(meta.valid, true);
    assert.equal(meta.version, FORMAT_VERSION);
    assert.equal(meta.suiteId, SUITE_PBKDF2_SHA512_AES256GCM);
    assert.equal(meta.compressed, false);
    assert.equal(meta.padded, true);
    assert.equal(meta.kdfParams.iterations, PBKDF2_ITERATIONS);

    const plaintext = await decrypt(FROZEN_V1_SHORT.key, FROZEN_V1_SHORT.payload);
    assert.equal(plaintext, FROZEN_V1_SHORT.plaintext);
  });

  test('decrypts frozen v1 compressed payload with Unicode key normalization', async () => {
    const meta = validatePayload(FROZEN_V1_LONG.payload);
    assert.equal(meta.valid, true);
    assert.equal(meta.compressed, true);
    assert.equal(meta.padded, true);

    const plaintext = await decrypt(FROZEN_V1_LONG.key, FROZEN_V1_LONG.payload);
    assert.equal(plaintext, FROZEN_V1_LONG.plaintext);
  });
});

describe('normalizePassword', () => {
  test('applies NFC, strips invisible copy-paste chars, maps spaces, and trims', () => {
    assert.equal(
      normalizePassword('  \uFEFFcafe\u0301\u200B\u200E\u00A0secret\r\n  '),
      'café secret'
    );
  });

  test('preserves ZWJ and variation selector in emoji keys', () => {
    const emojiKey = '👩\u200D🔬❤️\uFE0F';
    assert.equal(normalizePassword(`  ${emojiKey}  `), emojiKey);
  });

  test('throws TypeError on non-string input', () => {
    assert.throws(() => normalizePassword(123), TypeError);
    assert.throws(() => normalizePassword(null), TypeError);
  });
});

describe('PADMÉ padding', () => {
  test('respects minimum bucket size and power-of-two boundaries', () => {
    assert.equal(padmeLength(0), 0);
    assert.equal(padmeLength(1), MIN_PADDED_BYTES);
    assert.equal(padmeLength(MIN_PADDED_BYTES), MIN_PADDED_BYTES);
    assert.equal(padmeLength(65), 72);
    assert.equal(padmeLength(1024), 1024);
  });

  test('round-trips padPayload and unpadPayload', () => {
    const input = new Uint8Array([1, 2, 3, 4, 5]);
    const padded = padPayload(input);
    assert.equal(padded.length, MIN_PADDED_BYTES);
    assert.deepEqual(unpadPayload(padded), input);
  });

  test('rejects truncated or non-zero-padded buffers', () => {
    assert.throws(() => unpadPayload(new Uint8Array([0, 0])), /Corrupted padded payload/);

    const padded = padPayload(new Uint8Array([9, 8, 7]));
    padded[padded.length - 1] = 1;
    assert.throws(() => unpadPayload(padded), /Corrupted padded payload/);
  });
});

describe('base64url encoding', () => {
  test('round-trips arbitrary bytes without padding', () => {
    const bytes = new Uint8Array([0, 1, 62, 63, 128, 254, 255]);
    const encoded = toBase64Url(bytes);
    assert.doesNotMatch(encoded, /[+/=]/);
    assert.deepEqual(fromBase64Url(encoded), bytes);
  });

  test('rejects empty, padded, whitespace, invalid chars, and length % 4 === 1', () => {
    assert.throws(() => fromBase64Url(''), /empty/i);
    assert.throws(() => fromBase64Url('AAAA='), /Invalid base64url/);
    assert.throws(() => fromBase64Url(' AAAA'), /Invalid base64url/);
    assert.throws(() => fromBase64Url('AA+A'), /Invalid base64url/);
    assert.throws(() => fromBase64Url('A'), /Invalid base64url/);
  });
});

describe('validatePayload', () => {
  function makeValidHeaderBytes() {
    const bytes = new Uint8Array(CRYPTO_OVERHEAD_BYTES + 4);
    bytes[0] = (FORMAT_VERSION << 4) | FLAG_PADDED;
    bytes[1] = SUITE_PBKDF2_SHA512_AES256GCM;
    // 1,000,000 iterations = 1,000 units = 0x0003e8
    bytes[2] = 0x00;
    bytes[3] = 0x03;
    bytes[4] = 0xe8;
    return bytes;
  }

  test('accepts well-formed v1 header and rejects malformed payloads', () => {
    const valid = makeValidHeaderBytes();
    assert.equal(validatePayload(toBase64Url(valid)).valid, true);

    assert.equal(validatePayload('').valid, false);
    assert.equal(validatePayload('not valid base64!').valid, false);

    // Unsupported version
    const badVer = makeValidHeaderBytes();
    badVer[0] = (2 << 4) | FLAG_PADDED;
    assert.match(validatePayload(toBase64Url(badVer)).error, /Unsupported link format version/);

    // Reserved flags set
    const badFlags = makeValidHeaderBytes();
    badFlags[0] |= RESERVED_FLAGS_MASK;
    assert.match(validatePayload(toBase64Url(badFlags)).error, /unsupported flags/i);

    // Unsupported suite
    const badSuite = makeValidHeaderBytes();
    badSuite[1] = 0x02;
    assert.match(validatePayload(toBase64Url(badSuite)).error, /Unsupported cipher suite/);

    // KDF iterations below minimum (< 100,000)
    const lowKdf = makeValidHeaderBytes();
    lowKdf[2] = 0x00;
    lowKdf[3] = 0x00;
    lowKdf[4] = 50; // 50,000
    assert.match(validatePayload(toBase64Url(lowKdf)).error, /Unsafe KDF/);

    // KDF iterations above maximum (> 10,000,000)
    const highKdf = makeValidHeaderBytes();
    highKdf[2] = 0x00;
    highKdf[3] = 0x27;
    highKdf[4] = 0x11; // 10,001,000
    assert.match(validatePayload(toBase64Url(highKdf)).error, /Excessive KDF/);

    // Truncated payload
    const truncated = valid.subarray(0, CRYPTO_OVERHEAD_BYTES - 1);
    assert.match(validatePayload(toBase64Url(truncated)).error, /incomplete or truncated/i);
  });
});

describe('encrypt / decrypt round-trip and tamper detection', () => {
  test('round-trips short, compressible, empty, and Unicode plaintexts', async () => {
    const cases = [
      ['short-key', 'hello world'],
      ['long-key', 'the quick brown fox jumps over the lazy dog\n'.repeat(40)],
      ['empty-key', ''],
      ['🔑-key', 'こんにちは catbin 🐱✨']
    ];

    for (const [key, plaintext] of cases) {
      const payload = await encrypt(key, plaintext);
      const decrypted = await decrypt(key, payload);
      assert.equal(decrypted, plaintext);
    }
  });

  test('rejects wrong key with InvalidKeyError', async () => {
    await assert.rejects(
      () => decrypt('wrong-key', FROZEN_V1_SHORT.payload),
      (err) => {
        assert.ok(err instanceof InvalidKeyError);
        assert.equal(err.code, 'INVALID_KEY');
        assert.equal(err.name, 'OperationError');
        return true;
      }
    );
  });

  test('detects bit flips in header, salt, IV, commit tag, and ciphertext', async () => {
    const originalBytes = fromBase64Url(FROZEN_V1_SHORT.payload);
    const offsets = [
      0, // header (ver_flags: flip FLAG_COMPRESSED)
      HEADER_LENGTH, // salt
      HEADER_LENGTH + SALT_LENGTH, // iv
      HEADER_LENGTH + SALT_LENGTH + IV_LENGTH, // commit_tag
      PREFIX_LENGTH // ciphertext
    ];

    for (const offset of offsets) {
      const tampered = originalBytes.slice();
      tampered[offset] ^= offset === 0 ? FLAG_COMPRESSED : 0x01;
      await assert.rejects(
        () => decrypt(FROZEN_V1_SHORT.key, toBase64Url(tampered)),
        (err) => err instanceof Error
      );
    }
  });
});

describe('URL length estimation and tiers', () => {
  test('estimates URL length and classifies tiers accurately', async () => {
    const est = await estimateUrlLength('hello catbin', 'https://catbin.example/');
    assert.ok(est.urlLength > 'https://catbin.example/#'.length);
    assert.equal(est.paddedBytes, MIN_PADDED_BYTES);

    assert.equal(getUrlTier(500).id, 'universal');
    assert.equal(getUrlTier(3_000).id, 'standard');
    assert.equal(getUrlTier(6_000).id, 'long');
    assert.equal(getUrlTier(MAX_URL_LENGTH).id, 'browser');
    assert.equal(getUrlTier(MAX_URL_LENGTH + 1).id, 'overflow');
  });
});
