import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BLOB_LIMITS, BLOB_METHOD, blobChunkAad, blobChunkCount, blobChunkLength, blobChunkNonce, bytesToBase64Url, createBlobEndpoint,
  decodeBlobFrame, encodeBlobFrame, isBlobName, validateBlobMessage,
  type BlobCodec, type BlobCrypto, type BlobEndpoint, type BlobEndpointOptions, type BlobOutcome, type BlobSink, type BlobSource,
  type IncomingBlobOffer, type RtcDataChannelLike, type RtcPeerConnectionFactory, type RtcPeerConnectionLike,
} from "./index.js";

const ID = "AAAAAAAAAAAAAAAAAAAAAA";
const KEY = "A".repeat(43);

describe("blob wire", () => {
  it("cuts a blob into fixed chunks, the last one shorter, an empty blob into one empty chunk", () => {
    const c = BLOB_LIMITS.chunkBytes;
    expect([blobChunkCount(0), blobChunkCount(1), blobChunkCount(c), blobChunkCount(c + 1)]).toEqual([1, 1, 1, 2]);
    expect([blobChunkLength(0, 0), blobChunkLength(c + 5, 0), blobChunkLength(c + 5, 1)]).toEqual([0, c, 5]);
    expect(() => blobChunkLength(c, 1)).toThrow(RangeError);
  });

  it("binds the index into the nonce and the blob, index and count into the associated data", () => {
    expect([...blobChunkNonce(0)]).toEqual(new Array(12).fill(0));
    expect([...blobChunkNonce(258).subarray(10)]).toEqual([1, 2]);
    expect(new TextDecoder().decode(blobChunkAad(ID, 3, 9))).toBe(JSON.stringify(["bridge blob v1", ID, 3, 9]));
  });

  it("frames a data-channel chunk with its index, and refuses one too short to hold a tag", () => {
    const sealed = new Uint8Array(20).fill(9);
    const decoded = decodeBlobFrame(encodeBlobFrame(70_000, sealed));
    expect(decoded?.index).toBe(70_000);
    expect([...decoded!.sealed]).toEqual([...sealed]);
    expect(decodeBlobFrame(new Uint8Array(19))).toBeUndefined();
  });

  it("takes a file name, never a path or a control character", () => {
    for (const name of ["report.pdf", "a b (1).tar.gz", "Отчёт.txt"]) expect(isBlobName(name)).toBe(true);
    for (const name of ["", ".", "..", "a/b", "a\\b", "x\u0000", "x‮.txt", "n".repeat(256), 7]) expect(isBlobName(name)).toBe(false);
  });

  it("validates every message strictly: known fields only, bounded values", () => {
    const offer = { blobId: ID, pluginId: "alpha", name: "a.txt", size: 3, key: KEY, p2p: true };
    expect(validateBlobMessage(BLOB_METHOD.offer, offer).ok).toBe(true);
    expect(validateBlobMessage(BLOB_METHOD.offer, { ...offer, path: "/etc/passwd" }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.offer, { ...offer, size: BLOB_LIMITS.maxBytes + 1 }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.offer, { ...offer, key: "short" }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.offer, { ...offer, pluginId: "bridge/x" }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.offer, { ...offer, blobId: "x" }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.cancel, { blobId: ID, reason: "cancelled" }).ok).toBe(true);
    expect(validateBlobMessage(BLOB_METHOD.cancel, { blobId: ID, reason: "because" }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.signal, { blobId: ID, candidate: null }).ok).toBe(true);
    expect(validateBlobMessage(BLOB_METHOD.signal, { blobId: ID, description: { type: "offer", sdp: "v=0" } }).ok).toBe(true);
    expect(validateBlobMessage(BLOB_METHOD.signal, { blobId: ID, description: { type: "rollback", sdp: "v=0" } }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.signal, { blobId: ID, description: { type: "offer", sdp: "x".repeat(BLOB_LIMITS.sdpLength + 1) } }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.chunk, { blobId: ID, index: 0, data: "A".repeat(87_400) }).ok).toBe(true);
    expect(validateBlobMessage(BLOB_METHOD.chunk, { blobId: ID, index: 0, data: "A".repeat(87_500) }).ok).toBe(false);
    expect(validateBlobMessage(BLOB_METHOD.ack, { blobId: ID, next: -1 }).ok).toBe(false);
    expect(validateBlobMessage("_bridge/blob/other", { blobId: ID }).ok).toBe(false);
  });
});

// ---- the endpoint, over an in-memory channel ----------------------------------------------------------------

/** A stand-in cipher: the 16-byte tag names the blob, the index and a checksum of the body. */
function fakeCrypto(): BlobCrypto {
  const tag = (blobId: string, index: number, body: Uint8Array) => {
    let sum = 0;
    for (const byte of body) sum = (sum * 31 + byte) >>> 0;
    return new TextEncoder().encode(`${sum}:${index}:${blobId}`.padEnd(64, "#")).subarray(0, 16);
  };
  return {
    newKey: () => new Uint8Array(32).fill(1),
    async codec(_key, blobId, size): Promise<BlobCodec> {
      const count = blobChunkCount(size);
      return {
        count,
        async seal(index, plain) {
          if (plain.byteLength !== blobChunkLength(size, index)) throw new Error("length");
          const out = new Uint8Array(plain.byteLength + 16);
          out.set(plain);
          out.set(tag(blobId, index, plain), plain.byteLength);
          return out;
        },
        async open(index, sealed) {
          const body = sealed.subarray(0, sealed.byteLength - 16);
          if (body.byteLength !== blobChunkLength(size, index) ||
            bytesToBase64Url(sealed.subarray(body.byteLength)) !== bytesToBase64Url(tag(blobId, index, body))) throw new Error("auth");
          return body.slice();
        },
        destroy() {},
      };
    },
  };
}

function sourceOf(bytes: Uint8Array): BlobSource & { closed: number } {
  return {
    size: bytes.byteLength, closed: 0,
    async read(offset, length) { return bytes.slice(offset, offset + length); },
    close() { this.closed++; },
  };
}

function memorySink(): BlobSink & { bytes(): Uint8Array; finished: boolean; aborted: boolean } {
  const parts: Uint8Array[] = [];
  return {
    finished: false, aborted: false,
    async write(offset, bytes) {
      expect(offset).toBe(parts.reduce((n, p) => n + p.byteLength, 0));
      parts.push(bytes);
    },
    async finish() { this.finished = true; },
    abort() { this.aborted = true; },
    bytes() {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
      let at = 0;
      for (const p of parts) { out.set(p, at); at += p.byteLength; }
      return out;
    },
  };
}

/** Equal bytes, compared without handing megabytes to the assertion diff. */
const same = (a: Uint8Array, b: Uint8Array): string => {
  if (a.byteLength !== b.byteLength) return `length ${a.byteLength} != ${b.byteLength}`;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return `differs at ${i}`;
  return "same";
};

const pattern = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);

interface Wire { method: string; params: Record<string, unknown>; from: "a" | "b" }

/**
 * Two endpoints joined by an ordered, asynchronous channel. `tap` sees every message; returning false drops it.
 */
function pair(options: {
  a?: Partial<BlobEndpointOptions>; b?: Partial<BlobEndpointOptions>;
  onOfferB?: (offer: IncomingBlobOffer) => void; tap?: (wire: Wire) => boolean | void;
} = {}) {
  const log: Wire[] = [];
  let a!: BlobEndpoint;
  let b!: BlobEndpoint;
  const deliver = (to: () => BlobEndpoint, from: "a" | "b") => (method: string, params: Record<string, unknown>) => {
    const wire = { method, params: structuredClone(params), from };
    log.push(wire);
    if (options.tap?.(wire) === false) return;
    setTimeout(() => to().handle(method, wire.params), 0);
  };
  const offers: IncomingBlobOffer[] = [];
  a = createBlobEndpoint({ crypto: fakeCrypto(), onOffer: () => { throw new Error("a takes no blobs"); }, send: deliver(() => b, "a"), ...options.a });
  b = createBlobEndpoint({
    crypto: fakeCrypto(), send: deliver(() => a, "b"),
    onOffer: options.onOfferB ?? ((offer) => { offers.push(offer); }), ...options.b,
  });
  return { a, b, log, offers };
}

const until = async <T>(get: () => T | undefined, ms = 5_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 2));
  }
};

describe("blob endpoint, relay path", () => {
  it("moves a multi-chunk blob intact through the channel and both sides agree on the outcome", async () => {
    const data = pattern(BLOB_LIMITS.chunkBytes * 5 + 123);
    const sink = memorySink();
    const progress: number[] = [];
    const { a, b, log } = pair({ onOfferB: (offer) => { void offer.accept(sink, (p) => progress.push(p.bytes)); } });
    const source = sourceOf(data);
    const sent = a.send({ pluginId: "alpha", name: "data.bin", type: "application/octet-stream" }, source);
    const outcome = await sent.result;
    expect(outcome).toEqual({ ok: true, via: "relay", size: data.byteLength });
    expect(sink.finished).toBe(true);
    expect(same(sink.bytes(), data)).toBe("same");
    expect(progress.at(-1)).toBe(data.byteLength);
    expect(source.closed).toBe(1);
    // The key and the content never travel in the clear: chunks are sealed (here: tagged) and the offer names no path.
    const offer = log.find((w) => w.method === BLOB_METHOD.offer)!.params;
    expect(Object.keys(offer).sort()).toEqual(["blobId", "key", "name", "p2p", "pluginId", "size", "type"]);
    expect(offer.p2p).toBe(false);
    expect(log.filter((w) => w.method === BLOB_METHOD.chunk)).toHaveLength(blobChunkCount(data.byteLength));
    b.close(); a.close();
  });

  it("sends an empty blob as one empty chunk", async () => {
    const sink = memorySink();
    const { a } = pair({ onOfferB: (offer) => { void offer.accept(sink); } });
    expect(await a.send({ pluginId: "alpha", name: "empty" }, sourceOf(new Uint8Array(0))).result).toEqual({ ok: true, via: "relay", size: 0 });
    expect(sink.finished).toBe(true);
    expect(sink.bytes().byteLength).toBe(0);
  });

  it("never has more than the relay window of chunks beyond the ack the sender has heard", async () => {
    let heard = 0;
    let most = 0;
    const { a } = pair({
      onOfferB: (offer) => { void offer.accept(memorySink()); },
      tap: (w) => { if (w.method === BLOB_METHOD.chunk) most = Math.max(most, (w.params.index as number) + 1 - heard); },
    });
    const handle = a.handle.bind(a);
    a.handle = (method, params) => {
      if (method === BLOB_METHOD.ack) heard = (params as { next: number }).next;
      return handle(method, params);
    };
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(BLOB_LIMITS.chunkBytes * 40))).result).toMatchObject({ ok: true });
    expect(most).toBe(BLOB_LIMITS.relayWindow);
  });

  it("reports a refusal, a size above the receiver's limit and a full endpoint without moving content", async () => {
    const refused = pair({ onOfferB: (offer) => offer.reject("declined") });
    expect(await refused.a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(10))).result).toEqual({ ok: false, reason: "declined" });
    const small = pair({ b: { maxBytes: 5 } });
    expect(await small.a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(10))).result).toEqual({ ok: false, reason: "too_large" });
    expect(small.offers).toHaveLength(0);
    const { a } = pair({ onOfferB: () => {} });
    const held = Array.from({ length: BLOB_LIMITS.maxActive }, () => a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(1))));
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(1))).result).toEqual({ ok: false, reason: "busy" });
    for (const h of held) h.cancel();
    for (const w of [refused, small]) expect(w.log.some((m) => m.method === BLOB_METHOD.chunk)).toBe(false);
  });

  it("refuses an unsound offer locally: a path for a name, a foreign plugin id, a bad size", async () => {
    const { a, log } = pair();
    for (const meta of [{ pluginId: "alpha", name: "../x" }, { pluginId: "Alpha!", name: "x" }]) {
      expect(await a.send(meta, sourceOf(pattern(1))).result).toEqual({ ok: false, reason: "invalid" });
    }
    expect(await a.send({ pluginId: "alpha", name: "x" }, { size: -1, read: async () => new Uint8Array() }).result).toEqual({ ok: false, reason: "invalid" });
    expect(log).toHaveLength(0);
  });

  it("cancels on either side, and the receiver drops what it stored", async () => {
    const sink = memorySink();
    let incoming: Promise<BlobOutcome> | undefined;
    const { a } = pair({ onOfferB: (offer) => { incoming = offer.accept(sink, (p) => { if (p.bytes > 0) offer.cancel(); }); } });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(BLOB_LIMITS.chunkBytes * 20))).result).toEqual({ ok: false, reason: "cancelled" });
    expect(await incoming).toEqual({ ok: false, reason: "cancelled" });
    expect(sink.aborted).toBe(true);
  });

  it("ends a transfer whose chunk fails to open with integrity, and one that skips an index with invalid", async () => {
    const tampered = pair({
      onOfferB: (offer) => { void offer.accept(memorySink()); },
      tap: (w) => { if (w.method === BLOB_METHOD.chunk && w.params.index === 1) w.params.data = String(w.params.data).replace(/^./, (c) => (c === "A" ? "B" : "A")); },
    });
    expect(await tampered.a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(BLOB_LIMITS.chunkBytes * 3))).result).toEqual({ ok: false, reason: "integrity" });
    const gap = pair({
      onOfferB: (offer) => { void offer.accept(memorySink()); },
      tap: (w) => !(w.method === BLOB_METHOD.chunk && w.params.index === 1),
    });
    expect(await gap.a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(BLOB_LIMITS.chunkBytes * 3))).result).toEqual({ ok: false, reason: "invalid" });
  });

  it("ends a transfer whose sender ignores the window instead of buffering without bound", async () => {
    let incoming: Promise<BlobOutcome> | undefined;
    const slow: BlobSink = { write: () => new Promise((r) => setTimeout(r, 1_000)), finish: async () => {}, abort() {} };
    const { b } = pair({ onOfferB: (offer) => { incoming = offer.accept(slow); } });
    const size = BLOB_LIMITS.chunkBytes * 400;
    b.handle(BLOB_METHOD.offer, { blobId: ID, pluginId: "alpha", name: "flood", size, key: bytesToBase64Url(new Uint8Array(32)), p2p: false });
    expect(incoming).toBeDefined();
    const chunk = bytesToBase64Url(new Uint8Array(BLOB_LIMITS.chunkBytes + 16));
    for (let index = 0; index < 400; index++) b.handle(BLOB_METHOD.chunk, { blobId: ID, index, data: chunk });
    expect(await incoming).toEqual({ ok: false, reason: "invalid" });
  });

  it("ends a transfer that hears nothing within the idle limit, on both sides", async () => {
    const { a } = pair({ a: { timing: { idleMs: 30 } }, b: { timing: { idleMs: 30 } }, onOfferB: () => {} });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(1))).result).toEqual({ ok: false, reason: "timeout" });
  });

  it("ends every transfer with closed when the channel goes", async () => {
    const { a, b } = pair({ onOfferB: () => {} });
    const sent = a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(1)));
    a.close();
    expect(await sent.result).toEqual({ ok: false, reason: "closed" });
    await expect(a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(1))).result).resolves.toEqual({ ok: false, reason: "closed" });
    expect(b.handle("session/update", {})).toBe(false);
    expect(b.handle("_bridge/blob/bogus", {})).toBe(true);
  });

  it("answers a read failure with io_error and tells the receiver", async () => {
    let incoming: Promise<BlobOutcome> | undefined;
    const { a } = pair({ onOfferB: (offer) => { incoming = offer.accept(memorySink()); } });
    const broken: BlobSource = { size: 10, read: async () => { throw new Error("EIO"); } };
    expect(await a.send({ pluginId: "alpha", name: "x" }, broken).result).toEqual({ ok: false, reason: "io_error" });
    expect(await incoming).toEqual({ ok: false, reason: "io_error" });
  });
});

// ---- the data-channel path, over a fake WebRTC network --------------------------------------------------------

type Mode = "open" | "never" | { closeAfter: number };

/** Peer connections that find each other by the token in their SDP. */
function fakeRtc(mode: Mode): { factory: RtcPeerConnectionFactory; made: RtcPeerConnectionLike[] } {
  const offers = new Map<string, FakePc>();
  const made: RtcPeerConnectionLike[] = [];
  let tokens = 0;
  class FakeDc implements RtcDataChannelLike {
    binaryType = "blob";
    readyState = "connecting";
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    onopen: ((e: unknown) => void) | null = null;
    onclose: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onbufferedamountlow: ((e: unknown) => void) | null = null;
    peer?: FakeDc;
    sent = 0;
    constructor(readonly label: string) {}
    send(data: string | Uint8Array<ArrayBuffer>) {
      if (this.readyState !== "open") throw new Error("not open");
      const peer = this.peer!;
      // `closeAfter`: chunks past that many are lost, and the channel dies once the sender has heard an ack.
      if (typeof data !== "string" && typeof mode === "object" && ++this.sent > mode.closeAfter) return;
      const copy = typeof data === "string" ? data : data.slice().buffer;
      setTimeout(() => {
        if (peer.readyState !== "open") return;
        peer.onmessage?.({ data: copy });
        if (typeof data === "string" && typeof mode === "object") peer.close();
      }, 0);
    }
    close() {
      if (this.readyState === "closed") return;
      this.readyState = "closed";
      setTimeout(() => this.onclose?.({}), 0);
      this.peer?.close();
    }
  }
  class FakePc implements RtcPeerConnectionLike {
    connectionState = "new";
    localDescription: { type: string; sdp: string } | null = null;
    onicecandidate: RtcPeerConnectionLike["onicecandidate"] = null;
    ondatachannel: RtcPeerConnectionLike["ondatachannel"] = null;
    onconnectionstatechange: ((e: unknown) => void) | null = null;
    dc?: FakeDc;
    createDataChannel(label: string) { this.dc = new FakeDc(label); return this.dc; }
    async createOffer() { return { type: "offer", sdp: `fake ${++tokens}` }; }
    async createAnswer() { return { type: "answer", sdp: "fake answer" }; }
    async setLocalDescription(d?: { type: string; sdp?: string }) {
      this.localDescription = { type: d!.type, sdp: d!.sdp! };
      if (d!.type === "offer") offers.set(d!.sdp!, this);
      // Gathered before the caller could send its description: it must still reach the peer after it.
      this.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host", sdpMid: "0", sdpMLineIndex: 0 } });
      setTimeout(() => this.onicecandidate?.({ candidate: null }), 0);
    }
    async setRemoteDescription(d: { type: string; sdp?: string }) {
      if (d.type !== "offer" || mode === "never") return;
      const sender = offers.get(d.sdp!);
      if (!sender?.dc) return;
      const theirs = new FakeDc(sender.dc.label);
      theirs.peer = sender.dc;
      sender.dc.peer = theirs;
      setTimeout(() => {
        theirs.readyState = sender.dc!.readyState = "open";
        this.ondatachannel?.({ channel: theirs });
        sender.dc!.onopen?.({});
      }, 0);
    }
    async addIceCandidate() {}
    close() { this.connectionState = "closed"; this.dc?.close(); }
  }
  return { factory: () => { const pc = new FakePc(); made.push(pc); return pc; }, made };
}

describe("blob endpoint, data-channel path", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("sends every chunk on the data channel when both sides can, with signals and acks only through the channel", async () => {
    const rtc = fakeRtc("open");
    const data = pattern(BLOB_LIMITS.chunkBytes * 9 + 1);
    const sink = memorySink();
    const { a, log } = pair({ a: { rtc: rtc.factory }, b: { rtc: rtc.factory }, onOfferB: (offer) => { void offer.accept(sink); } });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(data)).result).toEqual({ ok: true, via: "p2p", size: data.byteLength });
    expect(same(sink.bytes(), data)).toBe("same");
    expect(log.some((w) => w.method === BLOB_METHOD.chunk)).toBe(false);
    // Each side's description goes out before any of its candidates, even one gathered first.
    for (const from of ["a", "b"] as const) {
      const signals = log.filter((w) => w.method === BLOB_METHOD.signal && w.from === from).map((w) => w.params);
      expect(signals[0]).toHaveProperty("description");
      expect(signals.slice(1).every((s) => "candidate" in s)).toBe(true);
      expect(signals.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("stays on the relay when only one side can open a data channel", async () => {
    const rtc = fakeRtc("open");
    const { a, log } = pair({ a: { rtc: rtc.factory }, onOfferB: (offer) => { void offer.accept(memorySink()); } });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(100))).result).toMatchObject({ ok: true, via: "relay" });
    expect(log.find((w) => w.method === BLOB_METHOD.accept)!.params.p2p).toBe(false);
    expect(log.some((w) => w.method === BLOB_METHOD.signal)).toBe(false);
  });

  it("falls back to the relay when the data channel does not open in time", async () => {
    const rtc = fakeRtc("never");
    const sink = memorySink();
    const data = pattern(BLOB_LIMITS.chunkBytes * 3);
    const { a } = pair({ a: { rtc: rtc.factory, timing: { p2pConnectMs: 20 } }, b: { rtc: rtc.factory }, onOfferB: (offer) => { void offer.accept(sink); } });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(data)).result).toEqual({ ok: true, via: "relay", size: data.byteLength });
    expect(same(sink.bytes(), data)).toBe("same");
    expect(rtc.made.every((pc) => pc.connectionState === "closed")).toBe(true);
  });

  it("resumes through the relay from the last ack when the data channel closes midway, and the content is whole", async () => {
    const rtc = fakeRtc({ closeAfter: BLOB_LIMITS.p2pAckEvery + 10 });
    const sink = memorySink();
    const data = pattern(BLOB_LIMITS.chunkBytes * (BLOB_LIMITS.p2pAckEvery * 2) + 77);
    const { a, log } = pair({ a: { rtc: rtc.factory }, b: { rtc: rtc.factory }, onOfferB: (offer) => { void offer.accept(sink); } });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(data)).result).toEqual({ ok: true, via: "relay", size: data.byteLength });
    expect(same(sink.bytes(), data)).toBe("same");
    const relayed = log.filter((w) => w.method === BLOB_METHOD.chunk).map((w) => w.params.index as number);
    // Not from zero: from the receiver's last data-channel ack.
    expect(relayed[0]).toBe(BLOB_LIMITS.p2pAckEvery);
  });

  it("goes through the relay when the peer connection cannot even be made", async () => {
    const { a } = pair({
      a: { rtc: () => { throw new Error("no WebRTC here"); } }, b: { rtc: fakeRtc("open").factory },
      onOfferB: (offer) => { void offer.accept(memorySink()); },
    });
    expect(await a.send({ pluginId: "alpha", name: "x" }, sourceOf(pattern(10))).result).toMatchObject({ ok: true, via: "relay" });
  });
});
