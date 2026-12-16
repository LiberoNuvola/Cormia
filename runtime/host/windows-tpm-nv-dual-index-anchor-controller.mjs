import {
  classifyWindowsTpmNvAnchorPair,
  decodeWindowsTpmNvAnchorRecord,
  digestWindowsTpmNvCheckpointToken,
  encodeWindowsTpmNvAnchorRecord,
  expectedWindowsTpmNvCounterHex,
  WINDOWS_TPM_NV_ANCHOR_PROFILE_ID
} from "../reference-worker/windows-tpm-nv-anchor-record-codec.mjs";

export const WINDOWS_TPM_NV_DUAL_INDEX_CONTROLLER_VERSION = "0.1.0";
export const WINDOWS_TPM_NV_DUAL_INDEX_CONTROLLER_PRODUCTION_ELIGIBLE = false;

export const WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE = Object.freeze({
  nameAlgorithm: 0x000b,
  counter: Object.freeze({
    // AUTHREAD | AUTHWRITE | NO_DA | TPM_NT_COUNTER | WRITTEN
    attributes: 0x22040014,
    dataSizeBytes: 8
  }),
  digestRecord: Object.freeze({
    // AUTHREAD | AUTHWRITE | NO_DA | WRITEALL | TPM_NT_ORDINARY | WRITTEN
    attributes: 0x22041004,
    dataSizeBytes: 136
  })
});

const CONTROLLERS = new WeakSet();
const AUTH_REF_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;
const NAME_PATTERN = /^000b[0-9a-f]{64}$/;
const COUNTER_PATTERN = /^[0-9a-f]{16}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHECKPOINT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CHECKPOINT_KEYS = Object.freeze([
  "schemaVersion",
  "issuerId",
  "anchorProviderId",
  "sequence",
  "headEventDigest",
  "issuedAt",
  "checkpointId"
]);

function fail(code) {
  const error = new Error("Windows TPM NV dual-index candidate operation failed.");
  error.name = "WindowsTpmNvDualIndexControllerError";
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactDataObject(value, expectedKeys) {
  if (!isPlainObject(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string")) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => !descriptors[key]?.enumerable ||
      !Object.hasOwn(descriptors[key], "value"))) return false;
  const actual = keys.sort();
  const expected = [...expectedKeys].sort();
  return actual.length === expected.length &&
    actual.every((key, index) => key === expected[index]);
}

function boundedText(value, max = 256) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value.trim() === value;
}

function validAnchor(value, allowPending = true) {
  if (!isPlainObject(value)) return false;
  const hasPending = Object.hasOwn(value, "pendingAnchor");
  if (hasPending && !allowPending) return false;
  const keys = hasPending
    ? ["providerId", "sequence", "headEventDigest", "pendingAnchor"]
    : ["providerId", "sequence", "headEventDigest"];
  if (!exactDataObject(value, keys) ||
      !boundedText(value.providerId) ||
      !Number.isSafeInteger(value.sequence) ||
      value.sequence < 0 ||
      (value.sequence === 0
        ? value.headEventDigest !== null
        : typeof value.headEventDigest !== "string" ||
          !DIGEST_PATTERN.test(value.headEventDigest))) {
    return false;
  }
  if (!hasPending) return true;
  return exactDataObject(value.pendingAnchor, ["sequence", "headEventDigest"]) &&
    value.pendingAnchor.sequence === value.sequence + 1 &&
    Number.isSafeInteger(value.pendingAnchor.sequence) &&
    value.pendingAnchor.sequence > 0 &&
    typeof value.pendingAnchor.headEventDigest === "string" &&
    DIGEST_PATTERN.test(value.pendingAnchor.headEventDigest);
}

function anchorsEqual(left, right) {
  return validAnchor(left, false) && validAnchor(right, false) &&
    left.providerId === right.providerId &&
    left.sequence === right.sequence &&
    left.headEventDigest === right.headEventDigest;
}

function copyBytes(value, expectedLength, label) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array)) {
    fail("TPM_" + label + "_BYTES_INVALID");
  }
  const bytes = Buffer.from(value);
  if (bytes.length !== expectedLength) {
    fail("TPM_" + label + "_SIZE_INVALID");
  }
  return bytes;
}

function requireTpmSuccess(response, label) {
  if (!exactDataObject(response, ["tbsStatus", "tpmResponseCode"])) {
    fail("TPM_" + label + "_RESPONSE_SHAPE_INVALID");
  }
  if (response.tbsStatus !== 0) fail("TPM_" + label + "_TBS_FAILURE");
  if (response.tpmResponseCode !== 0) fail("TPM_" + label + "_COMMAND_FAILURE");
}

async function validateCheckpointToken({
  token,
  verifyCheckpointToken,
  issuerId,
  providerId,
  next
}) {
  if (typeof token !== "string" ||
      Buffer.byteLength(token, "utf8") > 131072 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) ||
      token.split(".").some(segment => {
        const bytes = Buffer.from(segment, "base64url");
        return bytes.length < 1 || bytes.toString("base64url") !== segment;
      })) {
    fail("TPM_CHECKPOINT_TOKEN_INVALID");
  }
  let verified;
  try {
    verified = await verifyCheckpointToken(token);
  } catch {
    fail("TPM_CHECKPOINT_VERIFIER_FAILED");
  }
  if (!isPlainObject(verified) ||
      verified.valid !== true ||
      verified.issuerId !== issuerId ||
      !exactDataObject(verified.claims, CHECKPOINT_KEYS)) {
    fail("TPM_CHECKPOINT_SIGNATURE_OR_CLAIMS_INVALID");
  }
  const claims = verified.claims;
  if (claims.schemaVersion !== "0.1.0" ||
      claims.issuerId !== issuerId ||
      claims.anchorProviderId !== providerId ||
      claims.sequence !== next.sequence ||
      claims.headEventDigest !== next.headEventDigest ||
      typeof claims.issuedAt !== "string" ||
      !Number.isFinite(Date.parse(claims.issuedAt)) ||
      new Date(Date.parse(claims.issuedAt)).toISOString() !== claims.issuedAt ||
      typeof claims.checkpointId !== "string" ||
      !CHECKPOINT_UUID_PATTERN.test(claims.checkpointId)) {
    fail("TPM_CHECKPOINT_BINDING_INVALID");
  }
  return digestWindowsTpmNvCheckpointToken(token);
}

function validateDescriptor(descriptor) {
  const keys = [
    "providerId",
    "issuerId",
    "generationId",
    "counterIndexHandle",
    "counterIndexNameHex",
    "recordIndexHandle",
    "recordIndexNameHex",
    "counterBaseHex",
    "counterAuthorizationRef",
    "recordAuthorizationRef"
  ];
  if (!exactDataObject(descriptor, keys) ||
      !boundedText(descriptor.providerId) ||
      !boundedText(descriptor.issuerId) ||
      typeof descriptor.generationId !== "string" ||
      !UUID_PATTERN.test(descriptor.generationId) ||
      !Number.isInteger(descriptor.counterIndexHandle) ||
      descriptor.counterIndexHandle < 0x01000000 ||
      descriptor.counterIndexHandle > 0x01ffffff ||
      !Number.isInteger(descriptor.recordIndexHandle) ||
      descriptor.recordIndexHandle < 0x01000000 ||
      descriptor.recordIndexHandle > 0x01ffffff ||
      descriptor.counterIndexHandle === descriptor.recordIndexHandle ||
      typeof descriptor.counterIndexNameHex !== "string" ||
      !NAME_PATTERN.test(descriptor.counterIndexNameHex) ||
      typeof descriptor.recordIndexNameHex !== "string" ||
      !NAME_PATTERN.test(descriptor.recordIndexNameHex) ||
      !COUNTER_PATTERN.test(descriptor.counterBaseHex) ||
      !AUTH_REF_PATTERN.test(descriptor.counterAuthorizationRef) ||
      !AUTH_REF_PATTERN.test(descriptor.recordAuthorizationRef) ||
      descriptor.counterAuthorizationRef === descriptor.recordAuthorizationRef ||
      descriptor.counterIndexNameHex === descriptor.recordIndexNameHex) {
    fail("TPM_PINNED_DESCRIPTOR_INVALID");
  }
  return Object.freeze({ ...descriptor });
}

function anchorProjection(providerId, record, status) {
  if (status === "COMMITTED") {
    return Object.freeze({
      providerId,
      sequence: record.sequence,
      headEventDigest: record.headEventDigest
    });
  }
  if (status === "PENDING" && record.sequence > 0) {
    return Object.freeze({
      providerId,
      sequence: record.sequence - 1,
      headEventDigest: record.previousEventDigest,
      pendingAnchor: Object.freeze({
        sequence: record.sequence,
        headEventDigest: record.headEventDigest
      })
    });
  }
  fail("TPM_ANCHOR_PAIR_NOT_RECOVERABLE");
}

/**
 * Candidate host-side controller for the ADR-0009 Windows TPM NV dual-index
 * profile. This is NOT a TBS implementation and cannot provision NV indices.
 *
 * The injected TPM port must expose only:
 *   readNvPublic(handle)
 *   readNv({ handle, size, offset, authorizationRef })
 *   writeNv({ handle, offset, data, authorizationRef })
 *   incrementNv({ handle, authorizationRef })
 *
 * Every command response is normalized to include both TBS and TPM result
 * codes. Authorization references are opaque identifiers; secret values
 * never cross this interface.
 *
 * The controller is permanently test-only until a separately reviewed native
 * TBS/HMAC adapter and protected Host Authority composition are qualified.
 */
export function createWindowsTpmNvDualIndexAnchorController({
  descriptor,
  tpmPort,
  exclusiveLock,
  verifyCheckpointToken
} = {}) {
  const pinned = validateDescriptor(descriptor);
  if (!exactDataObject(tpmPort, [
        "readNvPublic", "readNv", "writeNv", "incrementNv"
      ]) ||
      typeof tpmPort.readNvPublic !== "function" ||
      typeof tpmPort.readNv !== "function" ||
      typeof tpmPort.writeNv !== "function" ||
      typeof tpmPort.incrementNv !== "function" ||
      !exactDataObject(exclusiveLock, ["runExclusive"]) ||
      typeof exclusiveLock.runExclusive !== "function" ||
      typeof verifyCheckpointToken !== "function") {
    fail("TPM_CONTROLLER_DEPENDENCY_INVALID");
  }

  async function readPublic(handle, expected, label) {
    let response;
    try {
      response = await tpmPort.readNvPublic(handle);
    } catch {
      fail("TPM_" + label + "_READ_PUBLIC_FAILED");
    }
    const keys = [
      "tbsStatus",
      "tpmResponseCode",
      "handle",
      "nameHex",
      "nameAlgorithm",
      "attributes",
      "dataSizeBytes",
      "written"
    ];
    if (!exactDataObject(response, keys)) {
      fail("TPM_" + label + "_PUBLIC_RESPONSE_INVALID");
    }
    if (response.tbsStatus !== 0) fail("TPM_" + label + "_TBS_FAILURE");
    if (response.tpmResponseCode !== 0) fail("TPM_" + label + "_COMMAND_FAILURE");
    if (response.handle !== handle ||
        response.nameHex !== expected.nameHex ||
        response.nameAlgorithm !== WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.nameAlgorithm ||
        response.attributes !== expected.attributes ||
        response.dataSizeBytes !== expected.dataSizeBytes ||
        response.written !== true) {
      fail("TPM_" + label + "_PUBLIC_AREA_NOT_PINNED");
    }
  }

  async function readIndex(handle, size, authorizationRef, label) {
    let response;
    try {
      response = await tpmPort.readNv({
        handle,
        size,
        offset: 0,
        authorizationRef
      });
    } catch {
      fail("TPM_" + label + "_READ_FAILED");
    }
    if (!exactDataObject(response, ["tbsStatus", "tpmResponseCode", "data"])) {
      fail("TPM_" + label + "_READ_RESPONSE_INVALID");
    }
    if (response.tbsStatus !== 0) fail("TPM_" + label + "_TBS_FAILURE");
    if (response.tpmResponseCode !== 0) fail("TPM_" + label + "_COMMAND_FAILURE");
    return copyBytes(response.data, size, label);
  }

  async function readStateUnlocked() {
    await readPublic(pinned.counterIndexHandle, {
      nameHex: pinned.counterIndexNameHex,
      ...WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.counter
    }, "COUNTER");
    await readPublic(pinned.recordIndexHandle, {
      nameHex: pinned.recordIndexNameHex,
      ...WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.digestRecord
    }, "RECORD");

    const counterBytes = await readIndex(
      pinned.counterIndexHandle,
      8,
      pinned.counterAuthorizationRef,
      "COUNTER"
    );
    const recordBytes = await readIndex(
      pinned.recordIndexHandle,
      136,
      pinned.recordAuthorizationRef,
      "RECORD"
    );
    const counterHex = counterBytes.toString("hex");
    let record;
    try {
      record = decodeWindowsTpmNvAnchorRecord(recordBytes);
    } catch {
      fail("TPM_DIGEST_RECORD_INVALID");
    }
    if (record.profileId !== WINDOWS_TPM_NV_ANCHOR_PROFILE_ID ||
        record.generationId !== pinned.generationId ||
        record.counterBaseHex !== pinned.counterBaseHex) {
      fail("TPM_DIGEST_RECORD_PIN_MISMATCH");
    }
    const classification = classifyWindowsTpmNvAnchorPair(record, counterHex);
    return Object.freeze({
      counterHex,
      record,
      recordBytes,
      classification: classification.status
    });
  }

  async function runExclusive(callback) {
    try {
      return await exclusiveLock.runExclusive(callback);
    } catch (error) {
      if (error?.name === "WindowsTpmNvDualIndexControllerError") throw error;
      fail("TPM_EXCLUSIVE_LOCK_FAILED");
    }
  }

  async function readAnchor() {
    return runExclusive(async () => {
      const state = await readStateUnlocked();
      return anchorProjection(
        pinned.providerId,
        state.record,
        state.classification
      );
    });
  }

  async function validateAdvance(expected, next, checkpointToken) {
    if (!validAnchor(expected, true) ||
        expected.providerId !== pinned.providerId ||
        !validAnchor(next, false) ||
        next.providerId !== pinned.providerId ||
        next.sequence !== expected.sequence + 1 ||
        typeof next.headEventDigest !== "string" ||
        !DIGEST_PATTERN.test(next.headEventDigest)) {
      fail("TPM_ANCHOR_ADVANCE_SHAPE_INVALID");
    }
    if (Object.hasOwn(expected, "pendingAnchor") &&
        (expected.pendingAnchor.sequence !== next.sequence ||
         expected.pendingAnchor.headEventDigest !== next.headEventDigest)) {
      fail("TPM_PENDING_CANDIDATE_MISMATCH");
    }
    const checkpointDigest = await validateCheckpointToken({
      token: checkpointToken,
      verifyCheckpointToken,
      issuerId: pinned.issuerId,
      providerId: pinned.providerId,
      next
    });
    return Object.freeze({
      profileId: WINDOWS_TPM_NV_ANCHOR_PROFILE_ID,
      generationId: pinned.generationId,
      counterBaseHex: pinned.counterBaseHex,
      sequence: next.sequence,
      headEventDigest: next.headEventDigest,
      previousEventDigest: expected.headEventDigest,
      checkpointDigest
    });
  }

  async function writeRecordCandidate(candidateBytes) {
    let writeError = false;
    try {
      const response = await tpmPort.writeNv({
        handle: pinned.recordIndexHandle,
        offset: 0,
        data: Buffer.from(candidateBytes),
        authorizationRef: pinned.recordAuthorizationRef
      });
      requireTpmSuccess(response, "RECORD_WRITE");
    } catch {
      writeError = true;
    }

    const readBack = await readStateUnlocked();
    if (readBack.recordBytes.equals(candidateBytes) &&
        readBack.classification === "PENDING") {
      return Object.freeze({ candidateVisible: true, writeResultAmbiguous: writeError });
    }
    if (readBack.classification === "COMMITTED") {
      return Object.freeze({ candidateVisible: false, writeResultAmbiguous: writeError });
    }
    fail("TPM_RECORD_WRITE_READBACK_MISMATCH");
  }

  async function incrementAndVerify(candidateRecord, candidateBytes, expectedCounterHex) {
    let incrementError = false;
    try {
      const response = await tpmPort.incrementNv({
        handle: pinned.counterIndexHandle,
        authorizationRef: pinned.counterAuthorizationRef
      });
      requireTpmSuccess(response, "COUNTER_INCREMENT");
    } catch {
      incrementError = true;
    }

    const finalState = await readStateUnlocked();
    const targetCounter = expectedWindowsTpmNvCounterHex(candidateRecord);
    if (finalState.recordBytes.equals(candidateBytes) &&
        finalState.classification === "COMMITTED" &&
        finalState.counterHex === targetCounter) {
      return true;
    }
    if (finalState.recordBytes.equals(candidateBytes) &&
        finalState.classification === "PENDING" &&
        finalState.counterHex === expectedCounterHex) {
      // Do not retry an ambiguous increment in this invocation. The next
      // reconciliation must re-verify the journal and checkpoint first.
      return false;
    }
    fail(incrementError
      ? "TPM_INCREMENT_AMBIGUOUS_STATE_QUARANTINED"
      : "TPM_INCREMENT_READBACK_MISMATCH");
  }

  async function advanceAnchor(expected, next, context = {}) {
    if (!exactDataObject(context, ["checkpointToken"])) {
      fail("TPM_ADVANCE_CHECKPOINT_CONTEXT_REQUIRED");
    }
    const candidateRecord = await validateAdvance(
      expected,
      next,
      context.checkpointToken
    );
    const candidateBytes = encodeWindowsTpmNvAnchorRecord(candidateRecord);

    return runExclusive(async () => {
      const state = await readStateUnlocked();
      const committedCounterForExpected = (
        BigInt("0x" + pinned.counterBaseHex) + BigInt(expected.sequence)
      ).toString(16).padStart(16, "0");

      if (state.classification === "COMMITTED") {
        const currentAnchor = anchorProjection(
          pinned.providerId,
          state.record,
          state.classification
        );
        if (Object.hasOwn(expected, "pendingAnchor") ||
            !anchorsEqual(currentAnchor, expected) ||
            state.counterHex !== committedCounterForExpected) {
          fail("TPM_ANCHOR_COMPARE_AND_SET_CONFLICT");
        }
        const writeResult = await writeRecordCandidate(candidateBytes);
        if (!writeResult.candidateVisible) {
          // A failed/ambiguous TPM write was read back as the old committed
          // state. Leave it unchanged and require a later verified retry.
          return false;
        }
      } else if (state.classification === "PENDING") {
        const pendingProjection = anchorProjection(
          pinned.providerId,
          state.record,
          state.classification
        );
        if (!Object.hasOwn(expected, "pendingAnchor") ||
            !anchorsEqual(
              {
                providerId: pendingProjection.providerId,
                sequence: pendingProjection.sequence,
                headEventDigest: pendingProjection.headEventDigest
              },
              {
                providerId: expected.providerId,
                sequence: expected.sequence,
                headEventDigest: expected.headEventDigest
              }
            ) ||
            pendingProjection.pendingAnchor.sequence !== next.sequence ||
            pendingProjection.pendingAnchor.headEventDigest !== next.headEventDigest ||
            !state.recordBytes.equals(candidateBytes) ||
            state.counterHex !== committedCounterForExpected) {
          fail("TPM_PENDING_RECORD_REVALIDATION_FAILED");
        }
      } else {
        fail("TPM_ANCHOR_STATE_QUARANTINED");
      }

      return incrementAndVerify(
        candidateRecord,
        candidateBytes,
        committedCounterForExpected
      );
    });
  }

  const controller = Object.freeze({
    version: WINDOWS_TPM_NV_DUAL_INDEX_CONTROLLER_VERSION,
    providerId: pinned.providerId,
    testOnly: true,
    productionEligible: WINDOWS_TPM_NV_DUAL_INDEX_CONTROLLER_PRODUCTION_ELIGIBLE,
    qualification: "candidate-only-tpm-port-controller-no-native-tbs",
    readAnchor,
    advanceAnchor
  });
  CONTROLLERS.add(controller);
  return controller;
}

export function isWindowsTpmNvDualIndexAnchorController(value) {
  return value !== null && typeof value === "object" &&
    CONTROLLERS.has(value);
}