import { isBase64Url, isNonNegInt, isObj, isStr, type Obj, type ValidationResult } from "./guards.js";
import { isPluginId } from "./plugin.js";

/**
 * Blobs: files exchanged between an app's page and one of that app's plugins, inside the browser's
 * channel to the runner. The browser never names a path on the machine: a plugin hands the runner a
 * file it owns, or receives one into its own data folder.
 *
 * Every message is a JSON-RPC notification in the reserved `_bridge/` namespace (never a request: the
 * page's ACP connection owns the id space of the channel). A transfer is identified by `blobId`, which
 * the sender picks.
 *
 *   sender                                  receiver
 *     offer {blobId, pluginId, name, size, key, p2p} ->
 *                                       <- accept {blobId, p2p}  |  reject {blobId, reason}
 *     signal {description | candidate}  <-> signal (only when both said p2p)
 *     chunks: binary on a WebRTC data channel, or `chunk` notifications through the channel
 *                                       <- ack {blobId, next}     (progress, and the relay window)
 *                                       <- done {blobId}          (every chunk opened and stored)
 *     cancel {blobId, reason}           <-> cancel                (either side, at any time)
 *
 * Content. The file is cut into chunks of `BLOB_LIMITS.chunkBytes` (the last one shorter; an empty file is one
 * empty chunk). Each chunk is sealed with AES-256-GCM under a key the sender draws for this blob alone and sends
 * in the offer, which travels inside the end-to-end encrypted channel. The nonce is the chunk index and the
 * associated data binds the blob id, the index and the chunk count (`blobChunkAad`), so chunks cannot be
 * reordered, replayed into another blob, or dropped from the end: the receiver knows the count from the
 * authenticated `size` and needs every index. Neither the relay nor a TURN server sees plaintext.
 *
 * Paths. When both sides offer `p2p`, the sender opens a WebRTC data channel and signals through `signal`
 * notifications; the DTLS fingerprints in those descriptions arrive over the authenticated channel, so the peer
 * connection is bound to the enrolled browser and the runner. If the data channel does not open within
 * `p2pConnectMs`, or closes before `done`, the sender continues through the relay from the receiver's last `ack`.
 * Once a relay chunk arrives the receiver stops reading the data channel.
 */
export const BLOB_METHOD = {
  offer: "_bridge/blob/offer",
  accept: "_bridge/blob/accept",
  reject: "_bridge/blob/reject",
  signal: "_bridge/blob/signal",
  chunk: "_bridge/blob/chunk",
  ack: "_bridge/blob/ack",
  done: "_bridge/blob/done",
  cancel: "_bridge/blob/cancel",
} as const;
export type BlobMethod = (typeof BLOB_METHOD)[keyof typeof BLOB_METHOD];

const BLOB_METHODS: ReadonlySet<string> = new Set(Object.values(BLOB_METHOD));
export function isBlobMethod(method: unknown): method is BlobMethod {
  return typeof method === "string" && BLOB_METHODS.has(method);
}

export const BLOB_LIMITS = {
  /** Plaintext bytes per chunk. Fixed: both sides derive the chunk count from `size`. */
  chunkBytes: 64 * 1024,
  /** Largest `size` any endpoint accepts (each side may set a lower one). 16 GiB. */
  maxBytes: 16 * 1024 ** 3,
  /** Sealed chunks a sender keeps in flight through the relay: the relay and the browser cap a socket's queue at 4 MiB. */
  relayWindow: 8,
  /** The receiver acknowledges every this many relay chunks. */
  relayAckEvery: 4,
  /** The receiver acknowledges every this many data-channel chunks (progress, and where a fallback resumes). */
  p2pAckEvery: 64,
  /** Data-channel chunks a sender keeps beyond the receiver's last ack: what a receiver may have to buffer (8 MiB). */
  p2pWindow: 128,
  /** Bytes a sender lets queue on the data channel before it waits for `bufferedamountlow`. */
  p2pHighWater: 4 * 1024 * 1024,
  p2pLowWater: 1024 * 1024,
  /** How long the sender waits for the data channel to open before it falls back to the relay. */
  p2pConnectMs: 10_000,
  /** A transfer with no message for this long ends with `timeout`, on both sides. */
  idleMs: 60_000,
  /** Transfers in progress per channel and direction; another offer is refused with `busy`. */
  maxActive: 4,
  nameLength: 255,
  typeLength: 255,
  sdpLength: 64 * 1024,
  candidateLength: 1024,
  /** Signals per transfer and side: descriptions plus trickled candidates. */
  maxSignals: 256,
} as const;

/** The data-channel label. Only the blob's sender creates one. */
export const BLOB_DATA_CHANNEL = "bridge-blob";

/**
 * Why a transfer ended without `done`. One list for `reject` and `cancel`:
 *  - `declined`: the receiver said no; `no_receiver`: the named plugin takes no blobs (runner);
 *  - `too_large`: `size` above the receiver's limit; `busy`: `BLOB_LIMITS.maxActive` reached;
 *  - `cancelled`: either side gave up; `closed`: the channel or the runner went away;
 *  - `timeout`: no message for `BLOB_LIMITS.idleMs`; `invalid`: a message broke the protocol;
 *  - `integrity`: a chunk failed to open; `io_error`: the file could not be read or stored.
 */
export const BLOB_FAILURE_REASONS = [
  "declined", "no_receiver", "too_large", "busy", "cancelled", "closed", "timeout", "invalid", "integrity", "io_error",
] as const;
export type BlobFailureReason = (typeof BLOB_FAILURE_REASONS)[number];
export function isBlobFailureReason(v: unknown): v is BlobFailureReason {
  return typeof v === "string" && (BLOB_FAILURE_REASONS as readonly string[]).includes(v);
}

/** Which path carried a transfer's last chunk. */
export type BlobVia = "p2p" | "relay";

export type BlobOffer = {
  blobId: string;
  /** browser -> runner: the plugin that receives it. runner -> browser: the plugin that sends it. */
  pluginId: string;
  /** A display name and a suggested file name. Never a path: no separators, no control characters. */
  name: string;
  /** A media type, display only. */
  type?: string;
  size: number;
  /** The blob's AES-256-GCM key, 32 bytes, base64url. */
  key: string;
  /** The sender can open a data channel. */
  p2p: boolean;
};
export type BlobAccept = { blobId: string; p2p: boolean };
export type BlobReject = { blobId: string; reason: BlobFailureReason };
/** One WebRTC description or trickled candidate (`candidate: null` is end of candidates). */
export type BlobSignal =
  | { blobId: string; description: { type: "offer" | "answer"; sdp: string } }
  | { blobId: string; candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null };
/** A sealed chunk through the relay: `data` is base64url of `ciphertext || tag`. */
export type BlobChunk = { blobId: string; index: number; data: string };
/** The receiver holds every chunk below `next`. */
export type BlobAck = { blobId: string; next: number };
export type BlobDone = { blobId: string };
export type BlobCancel = { blobId: string; reason: BlobFailureReason };

export type BlobMessage =
  | { method: typeof BLOB_METHOD.offer; params: BlobOffer }
  | { method: typeof BLOB_METHOD.accept; params: BlobAccept }
  | { method: typeof BLOB_METHOD.reject; params: BlobReject }
  | { method: typeof BLOB_METHOD.signal; params: BlobSignal }
  | { method: typeof BLOB_METHOD.chunk; params: BlobChunk }
  | { method: typeof BLOB_METHOD.ack; params: BlobAck }
  | { method: typeof BLOB_METHOD.done; params: BlobDone }
  | { method: typeof BLOB_METHOD.cancel; params: BlobCancel };

/** 16 random bytes, base64url: 22 characters. */
export const isBlobId = (v: unknown): v is string => isBase64Url(v) && v.length === 22;

/** The number of chunks of a blob of `size` bytes: at least one. */
export function blobChunkCount(size: number): number {
  return Math.max(1, Math.ceil(size / BLOB_LIMITS.chunkBytes));
}

/** The plaintext length of chunk `index` of a blob of `size` bytes. */
export function blobChunkLength(size: number, index: number): number {
  const count = blobChunkCount(size);
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) throw new RangeError("chunk index out of range");
  return index < count - 1 ? BLOB_LIMITS.chunkBytes : size - (count - 1) * BLOB_LIMITS.chunkBytes;
}

/** The AES-GCM associated data of one chunk. */
export function blobChunkAad(blobId: string, index: number, count: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(["bridge blob v1", blobId, index, count]));
}

/** The 12-byte nonce of chunk `index`: four zero bytes, then the index as a 64-bit big-endian integer. */
export function blobChunkNonce(index: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(index) || index < 0) throw new RangeError("chunk index out of range");
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(index));
  return nonce;
}

/**
 * A data-channel message: the chunk index as a 32-bit big-endian integer, then `ciphertext || tag`. The index is
 * also inside the associated data, so a rewritten header fails to open.
 */
export function encodeBlobFrame(index: number, sealed: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff) throw new RangeError("chunk index out of range");
  const frame = new Uint8Array(4 + sealed.byteLength);
  new DataView(frame.buffer).setUint32(0, index);
  frame.set(sealed, 4);
  return frame;
}

/** Splits a data-channel message; undefined when it is too short to hold a tag. */
export function decodeBlobFrame(frame: Uint8Array): { index: number; sealed: Uint8Array } | undefined {
  if (frame.byteLength < 4 + 16) return undefined;
  return { index: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0), sealed: frame.subarray(4) };
}

/** A file name to show and to suggest: no path separators, no control or format characters, not `.` or `..`. */
export function isBlobName(v: unknown): v is string {
  return isStr(v) && v.length > 0 && v.length <= BLOB_LIMITS.nameLength && !/[/\\\p{Cc}\p{Cf}]/u.test(v) && v !== "." && v !== "..";
}

/** A media type to show: printable, bounded. */
export function isBlobType(v: unknown): v is string {
  return isStr(v) && v.length <= BLOB_LIMITS.typeLength && !/[\p{Cc}\p{Cf}]/u.test(v);
}

const isKey = (v: unknown): v is string => isBase64Url(v) && v.length === 43;
const onlyKeys = (o: Obj, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));

function signalOk(p: Obj): boolean {
  if ("description" in p) {
    const d = p.description;
    return onlyKeys(p, ["blobId", "description"]) && isObj(d) && onlyKeys(d, ["type", "sdp"]) &&
      (d.type === "offer" || d.type === "answer") && isStr(d.sdp) && d.sdp.length > 0 && d.sdp.length <= BLOB_LIMITS.sdpLength;
  }
  if (!("candidate" in p) || !onlyKeys(p, ["blobId", "candidate"])) return false;
  const c = p.candidate;
  if (c === null) return true;
  return isObj(c) && onlyKeys(c, ["candidate", "sdpMid", "sdpMLineIndex"]) && isStr(c.candidate) &&
    c.candidate.length <= BLOB_LIMITS.candidateLength &&
    (c.sdpMid === undefined || c.sdpMid === null || (isStr(c.sdpMid) && c.sdpMid.length <= 64)) &&
    (c.sdpMLineIndex === undefined || c.sdpMLineIndex === null || (isNonNegInt(c.sdpMLineIndex) && c.sdpMLineIndex < 1024));
}

// ---- plugin <-> host (see `PLUGIN_RPC`) ----------------------------------------------------------------------

/** The browser a plugin call came from (`PluginCallParams.caller`). */
export type BlobCaller = { appId: string; browserKeyId: string };

/**
 * Params of the plugin's `host/blobSend` request: offer the file at `path` to the enrolled browser `browserKeyId` of
 * the plugin's app, through that browser's open channel. `path` is inside the plugin's data folder (absolute, or
 * relative to it); the host refuses anything else, a symbolic link on the way, or something that is not a regular
 * file. `name` defaults to the file's base name. Result: `BlobSendResult`.
 */
export type PluginBlobSendParams = { browserKeyId: string; path: string; name?: string; type?: string };
/** How a send ended; also what `OutgoingBlob.result` resolves with. */
export type BlobSendResult = { ok: true; via: BlobVia; size: number } | { ok: false; reason: BlobFailureReason };

/** Params of the host's `plugin/blobOffer` request: a browser offers this blob to the plugin. Result: `{ accept: boolean }`. */
export type PluginBlobOfferParams = { blobId: string; name: string; type?: string; size: number; caller: BlobCaller };
/**
 * Params of the host's `plugin/blobReceived` request: the blob is stored at `path`, a file of its own in
 * `<dataDir>/blobs/` that the plugin now owns (move it, read it, delete it). Result: ignored.
 */
export type PluginBlobReceivedParams = PluginBlobOfferParams & { path: string };

/** Validates the untrusted params of `host/blobSend`. Unknown keys are refused. */
export function validatePluginBlobSendParams(v: unknown): ValidationResult<PluginBlobSendParams> {
  const bad = (what: string): ValidationResult<PluginBlobSendParams> => ({ ok: false, errors: [`host/blobSend: ${what}`] });
  if (!isObj(v) || !onlyKeys(v, ["browserKeyId", "path", "name", "type"])) return bad("params must be {browserKeyId, path, name?, type?}");
  if (!isBase64Url(v.browserKeyId) || v.browserKeyId.length < 22 || v.browserKeyId.length > 64) return bad("browserKeyId is not a browser key id");
  if (!isStr(v.path) || v.path.length === 0 || v.path.length > 4096 || v.path.includes("\0")) return bad("path must be a file path");
  if (v.name !== undefined && !isBlobName(v.name)) return bad("name is not a file name");
  if (v.type !== undefined && !isBlobType(v.type)) return bad("type is not a media type");
  return { ok: true, value: v as PluginBlobSendParams };
}

/** The longest `data` of a relay chunk: one full sealed chunk in unpadded base64url. */
const MAX_CHUNK_DATA = Math.ceil(((BLOB_LIMITS.chunkBytes + 16) * 4) / 3);

/**
 * Validates one blob notification from the peer. Unknown keys are refused at every level, so nothing a peer
 * adds is carried along. An error names the field, never the value.
 */
export function validateBlobMessage(method: string, params: unknown): ValidationResult<BlobMessage> {
  const bad = (what: string): ValidationResult<BlobMessage> => ({ ok: false, errors: [`${method}: ${what}`] });
  if (!isBlobMethod(method)) return { ok: false, errors: ["not a blob method"] };
  if (!isObj(params)) return bad("params must be an object");
  if (!isBlobId(params.blobId)) return bad("blobId must be 16 bytes of base64url");
  const p = params;
  switch (method) {
    case BLOB_METHOD.offer:
      if (!onlyKeys(p, ["blobId", "pluginId", "name", "type", "size", "key", "p2p"])) return bad("unknown field");
      if (!isPluginId(p.pluginId)) return bad("pluginId is not a plugin id");
      if (!isBlobName(p.name)) return bad("name is not a file name");
      if (p.type !== undefined && !isBlobType(p.type)) return bad("type is not a media type");
      if (!isNonNegInt(p.size) || p.size > BLOB_LIMITS.maxBytes) return bad("size out of range");
      if (!isKey(p.key)) return bad("key must be 32 bytes of base64url");
      if (typeof p.p2p !== "boolean") return bad("p2p must be a boolean");
      return { ok: true, value: { method, params: p as BlobOffer } };
    case BLOB_METHOD.accept:
      if (!onlyKeys(p, ["blobId", "p2p"]) || typeof p.p2p !== "boolean") return bad("p2p must be a boolean");
      return { ok: true, value: { method, params: p as BlobAccept } };
    case BLOB_METHOD.reject:
    case BLOB_METHOD.cancel:
      if (!onlyKeys(p, ["blobId", "reason"]) || !isBlobFailureReason(p.reason)) return bad("reason is not a blob failure reason");
      return { ok: true, value: { method, params: p as BlobCancel } };
    case BLOB_METHOD.signal:
      if (!signalOk(p)) return bad("not a description or a candidate");
      return { ok: true, value: { method, params: p as BlobSignal } };
    case BLOB_METHOD.chunk:
      if (!onlyKeys(p, ["blobId", "index", "data"]) || !isNonNegInt(p.index)) return bad("index must be a non-negative integer");
      if (!isBase64Url(p.data) || p.data.length > MAX_CHUNK_DATA) return bad("data must be one sealed chunk of base64url");
      return { ok: true, value: { method, params: p as BlobChunk } };
    case BLOB_METHOD.ack:
      if (!onlyKeys(p, ["blobId", "next"]) || !isNonNegInt(p.next)) return bad("next must be a non-negative integer");
      return { ok: true, value: { method, params: p as BlobAck } };
    case BLOB_METHOD.done:
      if (!onlyKeys(p, ["blobId"])) return bad("unknown field");
      return { ok: true, value: { method, params: p as BlobDone } };
  }
  return bad("unknown method");
}
