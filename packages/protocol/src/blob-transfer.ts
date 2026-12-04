import {
  BLOB_DATA_CHANNEL, BLOB_LIMITS, BLOB_METHOD, blobChunkCount, blobChunkLength, decodeBlobFrame, encodeBlobFrame, isBlobName, isBlobType,
  validateBlobMessage, type BlobFailureReason, type BlobMessage, type BlobMethod, type BlobOffer, type BlobSendResult, type BlobSignal,
  type BlobVia,
} from "./blob.js";
import { isPluginId } from "./plugin.js";

/**
 * One side of the blob protocol over one channel (see `blob.ts` for the wire). The browser's client and the
 * runner each make one endpoint per channel; it carries every transfer of that channel, in both directions.
 * Everything environmental is injected: the channel (`send`, and `handle` for what arrives), the chunk cipher
 * (`BlobCrypto`, from bridge-crypto) and WebRTC (`rtc`, absent for relay only).
 */

/** Seals and opens the chunks of one blob. Implemented by `createBlobCodec` in bridge-crypto. */
export interface BlobCodec {
  /** `blobChunkCount(size)`. */
  readonly count: number;
  /** `ciphertext || tag` of chunk `index`; the plaintext must be exactly `blobChunkLength(size, index)` bytes. */
  seal(index: number, plaintext: Uint8Array): Promise<Uint8Array>;
  /** The plaintext of chunk `index`. Rejects when the chunk does not open: the transfer is over. */
  open(index: number, sealed: Uint8Array): Promise<Uint8Array>;
  destroy(): void;
}

export interface BlobCrypto {
  /** A fresh 32-byte key, for one blob only. */
  newKey(): Uint8Array;
  codec(key: Uint8Array, blobId: string, size: number): Promise<BlobCodec>;
}

/** The parts of the W3C `RTCPeerConnection` the endpoint uses. Browsers and `node-datachannel/polyfill` both fit. */
export interface RtcIceServer { urls: string | string[]; username?: string; credential?: string }
export interface RtcDescription { type: string; sdp?: string }
export interface RtcCandidate { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
export interface RtcDataChannelLike {
  readonly label: string;
  binaryType: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onbufferedamountlow: ((event: unknown) => void) | null;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
}
export interface RtcPeerConnectionLike {
  readonly connectionState: string;
  readonly localDescription: RtcDescription | null;
  onicecandidate: ((event: { candidate: RtcCandidate | null }) => void) | null;
  ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null;
  onconnectionstatechange: ((event: unknown) => void) | null;
  createDataChannel(label: string, init?: { ordered?: boolean }): RtcDataChannelLike;
  createOffer(): Promise<RtcDescription>;
  createAnswer(): Promise<RtcDescription>;
  setLocalDescription(description?: RtcDescription): Promise<void>;
  setRemoteDescription(description: RtcDescription): Promise<void>;
  addIceCandidate(candidate?: RtcCandidate): Promise<void>;
  close(): void;
}
/** Makes a peer connection; it may throw, and the transfer then goes through the relay. */
export type RtcPeerConnectionFactory = (config: { iceServers: RtcIceServer[] }) => RtcPeerConnectionLike;

/** Where a sender reads a blob. `read` must return exactly `length` bytes. */
export interface BlobSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Called once when the transfer ends, whatever the outcome. */
  close?(): void | Promise<void>;
}

/** Where a receiver stores a blob. Writes come in order, each at most once. */
export interface BlobSink {
  write(offset: number, bytes: Uint8Array): Promise<void>;
  /** Every chunk is written; `done` goes to the sender after this resolves. */
  finish(): Promise<void>;
  /** The transfer failed: drop what was written. */
  abort(): void | Promise<void>;
}

/** How a transfer ended, on either side. */
export type BlobOutcome = BlobSendResult;

/** Bytes the receiver holds (sender: acknowledged; receiver: stored) and the path in use. */
export interface BlobProgress { bytes: number; size: number; via: BlobVia }

/** An offer from the peer, handed to `onOffer`. Exactly one of `accept` or `reject` should follow, or it times out. */
export interface IncomingBlobOffer {
  readonly blobId: string;
  readonly pluginId: string;
  readonly name: string;
  readonly type?: string;
  readonly size: number;
  /** Takes the blob into `sink`. Resolves when the transfer ends, never rejects. A second call resolves `invalid`. */
  accept(sink: BlobSink, onProgress?: (progress: BlobProgress) => void): Promise<BlobOutcome>;
  reject(reason?: "declined" | "no_receiver" | "too_large" | "busy"): void;
  /** Ends an accepted transfer with `cancelled`. */
  cancel(): void;
}

export interface OutgoingBlob {
  readonly blobId: string;
  /** Resolves when the receiver confirmed every chunk (`done`) or the transfer failed. Never rejects. */
  readonly result: Promise<BlobOutcome>;
  cancel(): void;
}

export interface BlobEndpointOptions {
  /** Sends one blob notification into the channel. May throw when the channel is gone. */
  send(method: BlobMethod, params: Record<string, unknown>): void;
  crypto: BlobCrypto;
  /** WebRTC. Absent: this side offers and accepts relay only. */
  rtc?: RtcPeerConnectionFactory;
  iceServers?: RtcIceServer[];
  /** The largest blob this side receives. Default and ceiling `BLOB_LIMITS.maxBytes`. */
  maxBytes?: number;
  /** A peer's offer. Not calling `accept` or `reject` lets it time out. */
  onOffer(offer: IncomingBlobOffer): void;
  /** Test seams. */
  random?: (n: number) => Uint8Array;
  timing?: { p2pConnectMs?: number; idleMs?: number };
  log?: (level: "debug" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export interface BlobEndpoint {
  /**
   * Consumes a notification from the peer. True for every `_bridge/blob/` method, valid or not, so the caller
   * passes nothing in that namespace on; false for anything else.
   */
  handle(method: string, params: unknown): boolean;
  /** Offers a blob to the peer. A full endpoint (`BLOB_LIMITS.maxActive`) resolves `busy` at once. */
  send(meta: { pluginId: string; name: string; type?: string }, source: BlobSource, onProgress?: (progress: BlobProgress) => void): OutgoingBlob;
  /** The channel is gone: every transfer ends with `closed`. Idempotent. */
  close(): void;
}

const B64_CHUNK = 0x2000;
export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += B64_CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** A data-channel message as bytes; undefined for text or anything else. */
function binaryOf(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
}

type Timer = ReturnType<typeof setTimeout>;
const unref = (timer: Timer): Timer => { (timer as { unref?: () => void }).unref?.(); return timer; };

/**
 * One side's peer connection for one blob. Local candidates are held until this side's description is sent, so
 * the peer never gets a candidate before the description it belongs to; remote descriptions and candidates are
 * applied one after the other (`remote`), so a candidate never races the description before it.
 */
interface P2p {
  pc: RtcPeerConnectionLike;
  dc?: RtcDataChannelLike;
  signals: number;
  described: boolean;
  held: (Record<string, unknown> | null)[];
  remote: Promise<void>;
}

function newP2p(pc: RtcPeerConnectionLike): P2p {
  return { pc, signals: 0, described: false, held: [], remote: Promise.resolve() };
}

function closeP2p(p2p: P2p | undefined): void {
  if (!p2p) return;
  for (const close of [() => p2p.dc?.close(), () => p2p.pc.close()]) {
    try { close(); } catch { /* Already closed. */ }
  }
  if (p2p.dc) p2p.dc.onopen = p2p.dc.onclose = p2p.dc.onerror = p2p.dc.onmessage = p2p.dc.onbufferedamountlow = null;
  p2p.pc.onicecandidate = p2p.pc.ondatachannel = p2p.pc.onconnectionstatechange = null;
}

function iceOf(candidate: RtcCandidate | null): Record<string, unknown> | null {
  if (!candidate || !candidate.candidate) return null;
  return {
    candidate: candidate.candidate,
    ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
    ...(candidate.sdpMLineIndex !== undefined ? { sdpMLineIndex: candidate.sdpMLineIndex } : {}),
  };
}

export function createBlobEndpoint(options: BlobEndpointOptions): BlobEndpoint {
  const p2pConnectMs = options.timing?.p2pConnectMs ?? BLOB_LIMITS.p2pConnectMs;
  const idleMs = options.timing?.idleMs ?? BLOB_LIMITS.idleMs;
  const maxBytes = Math.min(options.maxBytes ?? BLOB_LIMITS.maxBytes, BLOB_LIMITS.maxBytes);
  const random = options.random ?? ((n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)));
  const iceServers = options.iceServers ?? [];
  const log = options.log ?? (() => undefined);
  const outgoing = new Map<string, Outgoing>();
  const incoming = new Map<string, Incoming>();
  let closed = false;

  const send = (method: BlobMethod, params: Record<string, unknown>): void => {
    if (closed) return;
    try { options.send(method, params); } catch { /* The channel is gone; its close ends the transfers. */ }
  };
  const newPeer = (): RtcPeerConnectionLike | undefined => {
    try { return options.rtc?.({ iceServers }); } catch (error) {
      log("warn", "peer connection unavailable", { error: (error as Error).message });
      return undefined;
    }
  };
  /** Sends a local candidate, or holds it until this side's description has gone out. */
  const candidateOut = (blobId: string, p2p: P2p, current: () => boolean) => (event: { candidate: RtcCandidate | null }) => {
    if (!current()) return;
    const candidate = iceOf(event.candidate);
    if (p2p.described) send(BLOB_METHOD.signal, { blobId, candidate });
    else p2p.held.push(candidate);
  };
  const describe = (blobId: string, p2p: P2p, description: { type: "offer" | "answer"; sdp: string }): void => {
    send(BLOB_METHOD.signal, { blobId, description });
    p2p.described = true;
    for (const candidate of p2p.held.splice(0)) send(BLOB_METHOD.signal, { blobId, candidate });
  };
  /** Applies a remote description or candidate after the ones before it. */
  const remote = (p2p: P2p, apply: () => Promise<void>, onError: () => void): void => {
    p2p.remote = p2p.remote.then(apply).catch(onError);
  };

  // ---- sender -------------------------------------------------------------------------------------------

  class Outgoing {
    readonly count: number;
    state: "offered" | "sending" | "ended" = "offered";
    /** `idle` until accepted; `connecting`: waiting for the data channel. Chunks flow on `p2p` or `relay` only. */
    path: "idle" | "connecting" | BlobVia = "idle";
    /** The next index to send on the current path, and the receiver's `next`. */
    next = 0;
    acked = 0;
    /** Highest index sent on any path, plus one: an ack above it is invalid. */
    sentTo = 0;
    /** Bumped on every path change, so a chunk sealed for the old path is not sent on the new one. */
    epoch = 0;
    pumping = false;
    lastVia: BlobVia = "relay";
    p2p?: P2p;
    idle?: Timer;
    connectTimer?: Timer;
    resolve!: (outcome: BlobOutcome) => void;
    readonly result = new Promise<BlobOutcome>((resolve) => { this.resolve = resolve; });
    constructor(readonly blobId: string, readonly source: BlobSource, readonly codec: Promise<BlobCodec>, readonly offerP2p: boolean,
      readonly onProgress?: (progress: BlobProgress) => void) {
      // A refused offer (unsound size) still gets a transfer object, which ends before anything is sent.
      this.count = Number.isSafeInteger(source.size) && source.size >= 0 ? blobChunkCount(source.size) : 1;
      this.touch();
    }
    touch(): void {
      clearTimeout(this.idle);
      if (this.state !== "ended") this.idle = unref(setTimeout(() => this.fail("timeout", true), idleMs));
    }
    end(outcome: BlobOutcome): void {
      if (this.state === "ended") return;
      this.state = "ended";
      clearTimeout(this.idle);
      clearTimeout(this.connectTimer);
      closeP2p(this.p2p);
      this.p2p = undefined;
      outgoing.delete(this.blobId);
      void this.codec.then((codec) => codec.destroy(), () => undefined);
      void Promise.resolve().then(() => this.source.close?.()).catch(() => undefined);
      this.resolve(outcome);
    }
    fail(reason: BlobFailureReason, tell: boolean): void {
      if (this.state === "ended") return;
      if (tell) send(BLOB_METHOD.cancel, { blobId: this.blobId, reason });
      this.end({ ok: false, reason });
    }
    accepted(p2p: boolean): void {
      if (this.state !== "offered") return this.fail("invalid", true);
      this.state = "sending";
      this.touch();
      if (p2p && this.offerP2p) this.connect();
      else this.use("relay");
    }
    use(path: BlobVia): void {
      if (this.state !== "sending" || this.path === path) return;
      if (path === "relay") { closeP2p(this.p2p); this.p2p = undefined; clearTimeout(this.connectTimer); }
      this.path = path;
      this.epoch++;
      // Resume where the receiver is: it drops what it already holds.
      this.next = this.acked;
      void this.pump();
    }
    connect(): void {
      const pc = newPeer();
      if (!pc) return this.use("relay");
      this.path = "connecting";
      const p2p = newP2p(pc);
      this.p2p = p2p;
      const fallBack = () => { if (this.p2p === p2p) this.use("relay"); };
      this.connectTimer = unref(setTimeout(() => { if (this.path === "connecting") fallBack(); }, p2pConnectMs));
      try {
        const dc = pc.createDataChannel(BLOB_DATA_CHANNEL, { ordered: true });
        p2p.dc = dc;
        dc.binaryType = "arraybuffer";
        dc.bufferedAmountLowThreshold = BLOB_LIMITS.p2pLowWater;
        dc.onopen = () => { if (this.p2p === p2p) { clearTimeout(this.connectTimer); this.use("p2p"); } };
        dc.onclose = dc.onerror = fallBack;
        dc.onbufferedamountlow = () => { if (this.p2p === p2p) { this.touch(); void this.pump(); } };
        // The receiver acknowledges data-channel chunks on the data channel, as decimal text.
        dc.onmessage = (event) => {
          if (this.p2p !== p2p || typeof event.data !== "string" || !/^\d{1,10}$/.test(event.data)) return;
          this.ack(Number(event.data));
        };
        pc.onicecandidate = candidateOut(this.blobId, p2p, () => this.p2p === p2p);
        pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") fallBack(); };
        void (async () => {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          const sdp = pc.localDescription?.sdp ?? offer.sdp;
          if (this.p2p !== p2p) return;
          if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > BLOB_LIMITS.sdpLength) return fallBack();
          describe(this.blobId, p2p, { type: "offer", sdp });
        })().catch(fallBack);
      } catch { fallBack(); }
    }
    signal(params: BlobSignal): void {
      const p2p = this.p2p;
      if (this.state !== "sending" || !p2p) return;
      if (++p2p.signals > BLOB_LIMITS.maxSignals) return this.fail("invalid", true);
      this.touch();
      const fallBack = () => { if (this.p2p === p2p) this.use("relay"); };
      if ("description" in params) {
        const { description } = params;
        if (description.type !== "answer") return this.fail("invalid", true);
        remote(p2p, () => p2p.pc.setRemoteDescription(description), fallBack);
      } else if (params.candidate) {
        const { candidate } = params;
        remote(p2p, () => p2p.pc.addIceCandidate(candidate), () => undefined);
      }
    }
    ack(next: number): void {
      if (this.state !== "sending" || next < this.acked) return;
      if (next > this.sentTo) return this.fail("invalid", true);
      this.acked = next;
      this.touch();
      try { this.onProgress?.({ bytes: Math.min(next * BLOB_LIMITS.chunkBytes, this.source.size), size: this.source.size, via: this.lastVia }); }
      catch { /* A progress handler does not own the transfer. */ }
      void this.pump();
    }
    done(): void {
      if (this.state !== "sending" || this.sentTo !== this.count) return this.fail("invalid", true);
      this.end({ ok: true, via: this.lastVia, size: this.source.size });
    }
    room(): boolean {
      if (this.path === "p2p") {
        const dc = this.p2p?.dc;
        return !!dc && dc.readyState === "open" && dc.bufferedAmount < BLOB_LIMITS.p2pHighWater &&
          this.next - this.acked < BLOB_LIMITS.p2pWindow;
      }
      return this.path === "relay" && this.next - this.acked < BLOB_LIMITS.relayWindow;
    }
    async pump(): Promise<void> {
      if (this.pumping) return;
      this.pumping = true;
      try {
        while (this.state === "sending" && this.next < this.count && this.room()) {
          const { epoch, next: index } = this;
          const length = blobChunkLength(this.source.size, index);
          let sealed: Uint8Array;
          try {
            const plain = await this.source.read(index * BLOB_LIMITS.chunkBytes, length);
            if (plain.byteLength !== length) throw new Error("short read");
            sealed = await (await this.codec).seal(index, plain);
          } catch (error) {
            log("warn", "blob read failed", { error: (error as Error).message });
            return this.fail("io_error", true);
          }
          if (this.state !== "sending" || epoch !== this.epoch) continue;
          if (this.path === "p2p") {
            try { this.p2p!.dc!.send(encodeBlobFrame(index, sealed)); } catch { this.use("relay"); continue; }
          } else send(BLOB_METHOD.chunk, { blobId: this.blobId, index, data: bytesToBase64Url(sealed) });
          this.lastVia = this.path as BlobVia;
          this.next = index + 1;
          this.sentTo = Math.max(this.sentTo, this.next);
        }
      } finally { this.pumping = false; }
    }
  }

  // ---- receiver -----------------------------------------------------------------------------------------

  class Incoming implements IncomingBlobOffer {
    readonly count: number;
    state: "offered" | "receiving" | "ended" = "offered";
    next = 0;
    bytes = 0;
    p2pAllowed = false;
    relaySeen = false;
    p2p?: P2p;
    sink?: BlobSink;
    codec?: Promise<BlobCodec>;
    queue: Promise<void> = Promise.resolve();
    /** Chunks enqueued and not yet stored or dropped. */
    queued = 0;
    idle?: Timer;
    onProgress?: (progress: BlobProgress) => void;
    resolve!: (outcome: BlobOutcome) => void;
    readonly result = new Promise<BlobOutcome>((resolve) => { this.resolve = resolve; });
    readonly blobId: string;
    readonly pluginId: string;
    readonly name: string;
    readonly type?: string;
    readonly size: number;
    constructor(readonly offer: BlobOffer) {
      this.blobId = offer.blobId;
      this.pluginId = offer.pluginId;
      this.name = offer.name;
      if (offer.type !== undefined) this.type = offer.type;
      this.size = offer.size;
      this.count = blobChunkCount(offer.size);
      this.touch();
    }
    touch(): void {
      clearTimeout(this.idle);
      if (this.state !== "ended") this.idle = unref(setTimeout(() => this.fail("timeout", true), idleMs));
    }
    end(outcome: BlobOutcome): void {
      if (this.state === "ended") return;
      this.state = "ended";
      clearTimeout(this.idle);
      closeP2p(this.p2p);
      this.p2p = undefined;
      incoming.delete(this.blobId);
      void this.codec?.then((codec) => codec.destroy(), () => undefined);
      if (!outcome.ok) void Promise.resolve().then(() => this.sink?.abort()).catch(() => undefined);
      this.resolve(outcome);
    }
    fail(reason: BlobFailureReason, tell: boolean): void {
      if (this.state === "ended") return;
      if (tell) send(BLOB_METHOD.cancel, { blobId: this.blobId, reason });
      this.end({ ok: false, reason });
    }
    accept(sink: BlobSink, onProgress?: (progress: BlobProgress) => void): Promise<BlobOutcome> {
      if (this.state !== "offered") return Promise.resolve({ ok: false, reason: "invalid" });
      this.state = "receiving";
      this.sink = sink;
      if (onProgress) this.onProgress = onProgress;
      this.p2pAllowed = this.offer.p2p && options.rtc !== undefined;
      this.codec = options.crypto.codec(base64UrlToBytes(this.offer.key), this.blobId, this.size);
      this.codec.catch(() => this.fail("invalid", true));
      this.touch();
      send(BLOB_METHOD.accept, { blobId: this.blobId, p2p: this.p2pAllowed });
      return this.result;
    }
    reject(reason: "declined" | "no_receiver" | "too_large" | "busy" = "declined"): void {
      if (this.state !== "offered") return;
      send(BLOB_METHOD.reject, { blobId: this.blobId, reason });
      this.end({ ok: false, reason });
    }
    cancel(): void { this.fail("cancelled", true); }
    signal(params: BlobSignal): void {
      if (this.state !== "receiving" || !this.p2pAllowed || this.relaySeen) return;
      this.touch();
      if ("description" in params) {
        const { description } = params;
        if (description.type !== "offer" || this.p2p) return this.fail("invalid", true);
        const pc = newPeer();
        if (!pc) return;
        const p2p = newP2p(pc);
        p2p.signals = 1;
        this.p2p = p2p;
        const drop = () => { if (this.p2p === p2p) { closeP2p(p2p); this.p2p = undefined; } };
        pc.onicecandidate = candidateOut(this.blobId, p2p, () => this.p2p === p2p);
        pc.ondatachannel = ({ channel }) => {
          if (this.p2p !== p2p || p2p.dc || channel.label !== BLOB_DATA_CHANNEL) { try { channel.close(); } catch { /* Not ours. */ } return; }
          p2p.dc = channel;
          channel.binaryType = "arraybuffer";
          channel.onmessage = (event) => {
            if (this.p2p !== p2p) return;
            const frame = binaryOf(event.data);
            const parts = frame && decodeBlobFrame(frame);
            if (!parts) return this.fail("invalid", true);
            this.enqueue(parts.index, parts.sealed, "p2p");
          };
        };
        // On the remote chain, so candidates that arrive meanwhile wait for the offer they belong to.
        remote(p2p, async () => {
          await pc.setRemoteDescription(description);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          const sdp = pc.localDescription?.sdp ?? answer.sdp;
          if (this.p2p !== p2p || typeof sdp !== "string" || sdp.length === 0 || sdp.length > BLOB_LIMITS.sdpLength) return drop();
          describe(this.blobId, p2p, { type: "answer", sdp });
        }, drop);
        return;
      }
      const p2p = this.p2p;
      if (!p2p) return;
      if (++p2p.signals > BLOB_LIMITS.maxSignals) return this.fail("invalid", true);
      if (params.candidate) {
        const { candidate } = params;
        remote(p2p, () => p2p.pc.addIceCandidate(candidate), () => undefined);
      }
    }
    chunk(index: number, data: string): void {
      if (this.state !== "receiving") return;
      if (!this.relaySeen) {
        // The sender fell back: whatever the data channel still holds is resent here.
        this.relaySeen = true;
        closeP2p(this.p2p);
        this.p2p = undefined;
      }
      this.enqueue(index, base64UrlToBytes(data), "relay");
    }
    enqueue(index: number, sealed: Uint8Array, via: BlobVia): void {
      // An honest sender keeps at most its window in flight (plus what a dead data channel still delivers after a
      // fallback); a peer that ignores the window would make this side buffer without bound.
      if (++this.queued > BLOB_LIMITS.p2pWindow + BLOB_LIMITS.relayWindow * 2) return this.fail("invalid", true);
      const p2p = this.p2p;
      this.queue = this.queue.then(() => this.store(index, sealed, via, p2p)).finally(() => { this.queued--; });
    }
    async store(index: number, sealed: Uint8Array, via: BlobVia, p2p: P2p | undefined): Promise<void> {
      if (this.state !== "receiving" || (via === "p2p" && this.relaySeen)) return;
      if (index < this.next) {
        // After a fallback the sender resends from an older ack; tell it where this side is, or its window stalls.
        if (via === "relay") send(BLOB_METHOD.ack, { blobId: this.blobId, next: this.next });
        return;
      }
      if (index > this.next) return this.fail("invalid", true);
      let plain: Uint8Array;
      try { plain = await (await this.codec!).open(index, sealed); }
      catch { return this.fail("integrity", true); }
      if (this.state !== "receiving") return;
      try { await this.sink!.write(index * BLOB_LIMITS.chunkBytes, plain); }
      catch (error) {
        log("warn", "blob write failed", { error: (error as Error).message });
        return this.fail("io_error", true);
      }
      if (this.state !== "receiving") return;
      this.next = index + 1;
      this.bytes += plain.byteLength;
      this.touch();
      try { this.onProgress?.({ bytes: this.bytes, size: this.size, via }); } catch { /* Not the transfer's concern. */ }
      const every = via === "p2p" ? BLOB_LIMITS.p2pAckEvery : BLOB_LIMITS.relayAckEvery;
      if (this.next % every === 0 || this.next === this.count) {
        if (via === "p2p" && p2p?.dc && this.p2p === p2p) {
          try { p2p.dc.send(String(this.next)); } catch { /* The sender falls back and resumes from an older ack. */ }
        } else send(BLOB_METHOD.ack, { blobId: this.blobId, next: this.next });
      }
      if (this.next < this.count) return;
      try { await this.sink!.finish(); }
      catch (error) {
        log("warn", "blob finish failed", { error: (error as Error).message });
        return this.fail("io_error", true);
      }
      if (this.state !== "receiving") return;
      send(BLOB_METHOD.done, { blobId: this.blobId });
      this.end({ ok: true, via, size: this.size });
    }
  }

  // ---- dispatch -----------------------------------------------------------------------------------------

  function receiveOffer(offer: BlobOffer): void {
    if (incoming.has(offer.blobId)) return;
    const refuse = (reason: BlobFailureReason) => send(BLOB_METHOD.reject, { blobId: offer.blobId, reason });
    if (incoming.size >= BLOB_LIMITS.maxActive) return refuse("busy");
    if (offer.size > maxBytes) return refuse("too_large");
    const transfer = new Incoming(offer);
    incoming.set(offer.blobId, transfer);
    try { options.onOffer(transfer); } catch { transfer.reject("declined"); }
  }

  function dispatch(message: BlobMessage): void {
    const { blobId } = message.params;
    switch (message.method) {
      case BLOB_METHOD.offer: return receiveOffer(message.params);
      case BLOB_METHOD.chunk: return incoming.get(blobId)?.chunk(message.params.index, message.params.data);
      case BLOB_METHOD.accept: return outgoing.get(blobId)?.accepted(message.params.p2p);
      case BLOB_METHOD.reject: {
        const transfer = outgoing.get(blobId);
        if (transfer?.state === "offered") transfer.end({ ok: false, reason: message.params.reason });
        else transfer?.fail("invalid", true);
        return;
      }
      case BLOB_METHOD.ack: return outgoing.get(blobId)?.ack(message.params.next);
      case BLOB_METHOD.done: return outgoing.get(blobId)?.done();
      case BLOB_METHOD.signal:
        // A signal names a blob of either direction: the sender's offer and candidates, the receiver's answer.
        outgoing.get(blobId)?.signal(message.params);
        incoming.get(blobId)?.signal(message.params);
        return;
      case BLOB_METHOD.cancel:
        outgoing.get(blobId)?.end({ ok: false, reason: message.params.reason });
        incoming.get(blobId)?.end({ ok: false, reason: message.params.reason });
        return;
    }
  }

  return {
    handle(method, params) {
      if (typeof method !== "string" || !method.startsWith("_bridge/blob/")) return false;
      if (closed) return true;
      const checked = validateBlobMessage(method, params);
      if (!checked.ok) {
        log("debug", "invalid blob message", { method, errors: checked.errors });
        // A known transfer that receives garbage ends; an unknown one gets no reply.
        const blobId = (params as { blobId?: unknown } | null)?.blobId;
        if (typeof blobId === "string") {
          outgoing.get(blobId)?.fail("invalid", true);
          incoming.get(blobId)?.fail("invalid", true);
        }
        return true;
      }
      dispatch(checked.value);
      return true;
    },
    send(meta, source, onProgress) {
      const blobId = bytesToBase64Url(random(16));
      const key = options.crypto.newKey();
      const offerP2p = options.rtc !== undefined;
      const sound = isPluginId(meta.pluginId) && isBlobName(meta.name) && (meta.type === undefined || isBlobType(meta.type)) &&
        Number.isSafeInteger(source.size) && source.size >= 0 && source.size <= BLOB_LIMITS.maxBytes;
      // A codec is made only for a sound offer: `blobChunkCount` and the cipher need a valid size.
      const codec = sound ? options.crypto.codec(key.slice(), blobId, source.size) : Promise.reject(new Error("invalid offer"));
      codec.catch(() => undefined);
      const transfer = new Outgoing(blobId, source, codec, offerP2p, onProgress);
      const refused = (reason: BlobFailureReason): OutgoingBlob => {
        transfer.end({ ok: false, reason });
        return { blobId, result: transfer.result, cancel() {} };
      };
      if (!sound) return refused("invalid");
      if (closed) return refused("closed");
      if (outgoing.size >= BLOB_LIMITS.maxActive) return refused("busy");
      outgoing.set(blobId, transfer);
      send(BLOB_METHOD.offer, {
        blobId, pluginId: meta.pluginId, name: meta.name, ...(meta.type !== undefined ? { type: meta.type } : {}),
        size: source.size, key: bytesToBase64Url(key), p2p: offerP2p,
      });
      key.fill(0);
      return { blobId, result: transfer.result, cancel: () => transfer.fail("cancelled", true) };
    },
    close() {
      if (closed) return;
      closed = true;
      for (const transfer of [...outgoing.values(), ...incoming.values()]) transfer.end({ ok: false, reason: "closed" });
    },
  };
}
