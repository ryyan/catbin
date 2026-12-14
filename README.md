# catbin

Zero-server, zero-knowledge encrypted pastebin

## Getting started

Static HTML/CSS/JS with no build step required — serve the repository root directly, or use `just` + `bun` for testing, minified builds, and deployment:

```sh
just serve          # serve unbuilt source at http://localhost:8080
just test           # run crypto tests with Bun (or `just test-node` for Node)
just build          # bundle & minify into dist/ (includes Web Worker + _headers)
just preview        # build and preview dist/ at http://localhost:8080
just deploy         # test, build, and deploy dist/ to Cloudflare Pages
```

Without `just` or `bun`, any static server works (Web Crypto requires `localhost` or HTTPS):

```sh
python3 -m http.server 8080
```

## Security

* **Zero-server:** Encrypted payloads live in the URL `#fragment`, never sent to the server.
* **Zero-knowledge:** Keys stay out of the URL; encryption and decryption run locally in a Web Worker.
* **Encryption:** AES-256-GCM with 1,000,000 PBKDF2-HMAC-SHA-512 iterations, HKDF-SHA-512 key separation, 256-bit key commitment (CMT-4), and full prefix AAD.
* **Padding:** Optional `deflate-raw` compression with PADMÉ length-hiding padding (64-byte minimum).
* **Headers:** Deny-by-default CSP (`default-src 'none'`, `connect-src 'none'`) via `_headers`.

## Standards

* [RFC 8018](https://www.rfc-editor.org/rfc/rfc8018) / NIST SP 800-132: PBKDF2-HMAC-SHA-512 (1M iterations, 128-bit salt)
* [RFC 5869](https://www.rfc-editor.org/rfc/rfc5869): HKDF-SHA-512 (key derivation & CMT-4 key commitment)
* [RFC 5116](https://www.rfc-editor.org/rfc/rfc5116) / NIST SP 800-38D: `AEAD_AES_256_GCM` (96-bit IV, 128-bit tag, 65-byte AAD)
* [RFC 2104](https://www.rfc-editor.org/rfc/rfc2104) & [RFC 6234](https://www.rfc-editor.org/rfc/rfc6234): HMAC & SHA-512
* [RFC 8265](https://www.rfc-editor.org/rfc/rfc8265) (§4.2): PRECIS `OpaqueString` password normalization
* [RFC 1951](https://www.rfc-editor.org/rfc/rfc1951): Raw DEFLATE (`deflate-raw`, 10 MB limit)
* [RFC 4648](https://www.rfc-editor.org/rfc/rfc4648) (§5): Unpadded `base64url`
* [RFC 3629](https://www.rfc-editor.org/rfc/rfc3629): Strict UTF-8
* [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986) (§3.5): URI `#fragment`
* [RFC 9106](https://www.rfc-editor.org/rfc/rfc9106): Argon2id (reserved suite `0x02`)
* PADMÉ (PURBs, USENIX Security 2019): Length-hiding padding
* W3C Web Cryptography API & CSP Level 3
