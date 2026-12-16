import {
  createHash,
  createPublicKey,
  verify as cryptoVerify
} from 'node:crypto';
import { canonicalizeLocalClaims } from './local-runtime-capability-grants.mjs';

export const LOCAL_ES256_ASYNC_PROFILE_VERSION = '0.1.0';
const ALGORITHM = 'ES256';
const MAX_TOKEN_LENGTH = 131072;
const MAX_SEGMENT_LENGTH = 98304;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const FINGERPRINT_DOMAIN = 'IMMORTAL-AEP|LOCAL-HOST-AUTHORITY-SPKI|v0.1|';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function decodeBase64Url(segment) {
  if (typeof segment !== 'string' || segment.length < 1 || segment.length > MAX_SEGMENT_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(segment)) throw new TypeError('invalid-base64url-segment');
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new TypeError('non-canonical-base64url-segment');
  return bytes;
}

function parseCanonicalJson(bytes) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new TypeError('invalid-utf8-json');
  const value = JSON.parse(text);
  if (canonicalizeLocalClaims(value) !== text) throw new TypeError('non-canonical-json');
  return value;
}

function validTyp(typ) {
  return typeof typ === 'string' && typ.length >= 1 && typ.length <= 256 &&
    /^[A-Za-z0-9!#$%&'*+.^_`|~-]+\/[A-Za-z0-9!#$%&'*+.^_`|~-]+(?:\+[A-Za-z0-9!#$%&'*+.^_`|~-]+)?$/.test(typ);
}

function calculateFingerprint(spkiBytes) {
  return 'sha256:' + createHash('sha256').update(FINGERPRINT_DOMAIN, 'utf8').update(spkiBytes).digest('hex');
}

function decodeCanonicalBase64(value) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new TypeError('invalid-public-key-encoding');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.toString('base64') !== value) throw new TypeError('invalid-public-key-encoding');
  return bytes;
}

/**
 * Async ES256 JWS Compact signer for operating-system key providers.
 * `provider.getPublicKey`, `getProviderIdentity`, `getTrustedBootstrapPin`,
 * and `sign` may be asynchronous. The provider never returns private material.
 */
export async function signLocalEs256CompactJwsAsync(claims, { provider, keyRef, typ, allowExperimentalProvider = false } = {}) {
  if (!validTyp(typ)) throw new TypeError('invalid-jws-type');
  if (!provider || typeof provider.getPublicKey !== 'function' ||
      typeof provider.sign !== 'function' ||
      typeof provider.getProviderIdentity !== 'function' ||
      typeof provider.getTrustedBootstrapPin !== 'function') {
    throw new TypeError('invalid-local-host-signing-provider');
  }
  const metadata = await provider.getPublicKey(keyRef);
  const identity = await provider.getProviderIdentity();
  const issuerId = metadata?.issuerId || identity?.issuerId;
  if (!metadata || metadata.algorithm !== ALGORITHM || metadata.status !== 'active' ||
      typeof metadata.keyId !== 'string' || metadata.keyId.length < 1 || metadata.keyId.length > 256 ||
      typeof metadata.publicKeySpkiDerBase64 !== 'string' ||
      typeof metadata.publicKeySha256 !== 'string' || !SHA256_PATTERN.test(metadata.publicKeySha256) ||
      typeof issuerId !== 'string' || issuerId.length < 1 ||
      !identity || typeof identity.providerId !== 'string') {
    throw new TypeError('invalid-or-inactive-es256-public-key-metadata');
  }
  if (identity.productionEligible !== true && allowExperimentalProvider !== true) {
    throw new TypeError('experimental-es256-provider-requires-explicit-opt-in');
  }
  const pin = await provider.getTrustedBootstrapPin(issuerId);
  if (!pin || pin.providerId !== identity.providerId || pin.issuerId !== issuerId ||
      pin.keyId !== metadata.keyId || pin.algorithm !== ALGORITHM ||
      pin.publicKeySha256 !== metadata.publicKeySha256) {
    throw new TypeError('signing-key-not-bound-to-independent-bootstrap-pin');
  }
  const spkiBytes = decodeCanonicalBase64(metadata.publicKeySpkiDerBase64);
  const publicKey = createPublicKey({ key: spkiBytes, format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new TypeError('wrong-es256-public-key-type');
  }
  if (calculateFingerprint(spkiBytes) !== metadata.publicKeySha256) {
    throw new TypeError('public-key-fingerprint-mismatch');
  }

  const payload = canonicalizeLocalClaims(claims);
  const protectedHeader = { alg: ALGORITHM, kid: metadata.keyId, typ };
  const protectedSegment = encodeBase64Url(Buffer.from(canonicalizeLocalClaims(protectedHeader), 'utf8'));
  const payloadSegment = encodeBase64Url(Buffer.from(payload, 'utf8'));
  const signingInput = Buffer.from(`${protectedSegment}.${payloadSegment}`, 'ascii');
  const signature = Buffer.from(await provider.sign(keyRef, signingInput));
  if (signature.length !== 64) throw new TypeError('provider-returned-invalid-es256-signature-size');
  if (!cryptoVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)) {
    throw new TypeError('provider-returned-invalid-es256-signature');
  }
  return `${protectedSegment}.${payloadSegment}.${encodeBase64Url(signature)}`;
}

/** Async verifier for OS-backed trusted descriptor resolvers. */
export async function verifyLocalEs256CompactJwsAsync(token, { resolveKey, typ, validateClaims } = {}) {
  try {
    if (typeof token !== 'string' || token.length < 10 || token.length > MAX_TOKEN_LENGTH) {
      return { valid: false, reason: 'invalid-token-size' };
    }
    if (!validTyp(typ)) return { valid: false, reason: 'invalid-expected-jws-type' };
    if (typeof resolveKey !== 'function') return { valid: false, reason: 'missing-trusted-key-resolver' };
    if (typeof validateClaims !== 'function') return { valid: false, reason: 'missing-claims-validator' };
    const segments = token.split('.');
    if (segments.length !== 3) return { valid: false, reason: 'invalid-jws-serialization' };
    const header = parseCanonicalJson(decodeBase64Url(segments[0]));
    const payloadBytes = decodeBase64Url(segments[1]);
    const signature = decodeBase64Url(segments[2]);
    if (!hasExactKeys(header, ['alg', 'kid', 'typ'])) return { valid: false, reason: 'invalid-protected-header' };
    if (header.alg !== ALGORITHM) return { valid: false, reason: 'unsupported-signature-algorithm' };
    if (header.typ !== typ) return { valid: false, reason: 'wrong-token-type' };
    if (typeof header.kid !== 'string' || header.kid.length < 1 || header.kid.length > 256) {
      return { valid: false, reason: 'invalid-key-id' };
    }
    if (signature.length !== 64) return { valid: false, reason: 'invalid-es256-signature-size' };

    const keyInfo = await resolveKey(header.kid);
    if (!keyInfo || typeof keyInfo !== 'object' || keyInfo.algorithm !== ALGORITHM ||
        keyInfo.role !== 'local-host-authority' || keyInfo.status !== 'active' ||
        typeof keyInfo.issuerId !== 'string' || keyInfo.issuerId.length < 1 ||
        typeof keyInfo.publicKeySpkiDerBase64 !== 'string' ||
        typeof keyInfo.publicKeySha256 !== 'string' || !SHA256_PATTERN.test(keyInfo.publicKeySha256)) {
      return { valid: false, reason: 'untrusted-signing-key' };
    }
    const spkiBytes = decodeCanonicalBase64(keyInfo.publicKeySpkiDerBase64);
    const publicKey = createPublicKey({ key: spkiBytes, format: 'der', type: 'spki' });
    if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      return { valid: false, reason: 'wrong-es256-public-key-type' };
    }
    if (calculateFingerprint(spkiBytes) !== keyInfo.publicKeySha256) {
      return { valid: false, reason: 'public-key-fingerprint-mismatch' };
    }
    const signingInput = Buffer.from(`${segments[0]}.${segments[1]}`, 'ascii');
    if (!cryptoVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)) {
      return { valid: false, reason: 'invalid-signature' };
    }
    const claims = parseCanonicalJson(payloadBytes);
    const verdict = validateClaims(claims);
    if (!verdict || verdict.valid !== true) {
      return verdict && typeof verdict.reason === 'string'
        ? { valid: false, reason: verdict.reason }
        : { valid: false, reason: 'invalid-claims' };
    }
    if (claims.issuerId !== keyInfo.issuerId) return { valid: false, reason: 'issuer-key-mismatch' };
    return { valid: true, claims, keyId: header.kid, issuerId: keyInfo.issuerId, algorithm: ALGORITHM };
  } catch {
    return { valid: false, reason: 'invalid-signed-token' };
  }
}
