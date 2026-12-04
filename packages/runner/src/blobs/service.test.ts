import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { blobCrypto } from "@berdyh/bridge-crypto";
import {
  createBlobEndpoint, type BlobEndpoint, type BlobSink, type IncomingBlobOffer, type PluginBlobOfferParams, type PluginBlobReceivedParams,
  type RtcPeerConnectionFactory,
} from "@berdyh/bridge-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ExtensionCaller } from "../acp/contracts.js";
import { BlobPathError } from "./files.js";
import { closeRunnerRtc, loadRunnerRtc } from "./rtc.js";
import { DEFAULT_BLOB_SETTINGS, createBlobService, type BlobService, type BlobSettings } from "./service.js";

let rtc: RtcPeerConnectionFactory | undefined;
beforeAll(async () => { rtc = await loadRunnerRtc(); });
afterAll(async () => { await closeRunnerRtc(); });

const caller: ExtensionCaller = { appId: "app", channelId: "c1", browserKeyId: "K".repeat(22) };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

let root: string;
let dataDir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "bridge-blobs-"));
  dataDir = path.join(root, "data", "plugin-a");
  await mkdir(dataDir, { recursive: true });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function memorySink(): BlobSink & { bytes(): Buffer } {
  const parts: Buffer[] = [];
  return {
    async write(_offset, bytes) { parts.push(Buffer.from(bytes)); },
    async finish() {},
    abort() { parts.length = 0; },
    bytes: () => Buffer.concat(parts),
  };
}

interface World {
  service: BlobService;
  browser: BlobEndpoint;
  offers: IncomingBlobOffer[];
  plugin: { offers: PluginBlobOfferParams[]; received: PluginBlobReceivedParams[]; accept: boolean };
  close(): void;
}

/**
 * The runner's service on one side of an in-memory channel, a browser endpoint on the other. The browser uses
 * the same WebRTC implementation as the runner (`withRtc`), so a peer connection is real, over loopback.
 */
function world(options: { settings?: Partial<BlobSettings>; browserRtc?: boolean; receiver?: boolean; freeBytes?: number; onOffer?: (offer: IncomingBlobOffer) => void } = {}): World {
  const plugin = { offers: [] as PluginBlobOfferParams[], received: [] as PluginBlobReceivedParams[], accept: true };
  const offers: IncomingBlobOffer[] = [];
  const service = createBlobService({
    appId: "app",
    settings: { ...DEFAULT_BLOB_SETTINGS, ...options.settings },
    ...(rtc ? { rtc } : {}),
    receiverOf: (pluginId) => (options.receiver === false || pluginId !== "plugin-a" ? undefined : {
      dataDir,
      offer: async (params) => { plugin.offers.push(params); return plugin.accept; },
      received: async (params) => { plugin.received.push(params); },
    }),
    ...(options.freeBytes !== undefined ? { freeBytes: async () => options.freeBytes! } : {}),
    timing: { p2pConnectMs: 5_000, idleMs: 10_000 },
  });
  let browser!: BlobEndpoint;
  const link = service.attach(caller, (method, params) => {
    const copy = structuredClone(params);
    setImmediate(() => browser.handle(method, copy));
  });
  browser = createBlobEndpoint({
    send: (method, params) => {
      const copy = structuredClone(params);
      setImmediate(() => link.handle(method, copy));
    },
    crypto: blobCrypto,
    ...(options.browserRtc !== false && rtc ? { rtc } : {}),
    onOffer: options.onOffer ?? ((offer) => { offers.push(offer); }),
    timing: { p2pConnectMs: 5_000, idleMs: 10_000 },
  });
  return { service, browser, offers, plugin, close: () => { link.close(); browser.close(); } };
}

const send = (w: World, file: string, extra: { name?: string; type?: string } = {}) =>
  w.service.send({ pluginId: "plugin-a", dataDir, browserKeyId: caller.browserKeyId, path: file, ...extra });

describe("blob service, with WebRTC on both sides", () => {
  it("has node-datachannel on this platform", () => { expect(rtc).toBeDefined(); });

  it("stores a page's blob in the plugin's blobs folder, 0600, under a runner-drawn name, over a peer connection", async () => {
    const w = world();
    const data = randomBytes(3 * 1024 * 1024 + 17);
    const result = await w.browser.send({ pluginId: "plugin-a", name: "report.bin", type: "application/octet-stream" }, {
      size: data.byteLength, read: async (offset, length) => data.subarray(offset, offset + length),
    }).result;
    expect(result).toEqual({ ok: true, via: "p2p", size: data.byteLength });
    await expect.poll(() => w.plugin.received.length).toBe(1);
    const received = w.plugin.received[0]!;
    expect(received).toMatchObject({ name: "report.bin", type: "application/octet-stream", size: data.byteLength, caller: { appId: "app", browserKeyId: caller.browserKeyId } });
    expect(path.dirname(received.path)).toBe(path.join(dataDir, "blobs"));
    expect(path.basename(received.path)).toMatch(/^[0-9a-f-]{36}$/);
    expect(sha(await readFile(received.path))).toBe(sha(data));
    expect((await stat(received.path)).mode & 0o777).toBe(0o600);
    expect((await readdir(path.join(dataDir, "blobs"))).filter((n) => n.endsWith(".part"))).toEqual([]);
    w.close();
  });

  it("sends a plugin's file to the page over a peer connection", async () => {
    const w = world({ onOffer: (offer) => { void offer.accept(sink); } });
    const sink = memorySink();
    const data = randomBytes(2 * 1024 * 1024 + 5);
    await writeFile(path.join(dataDir, "out.tar"), data);
    expect(await send(w, path.join(dataDir, "out.tar"))).toEqual({ ok: true, via: "p2p", size: data.byteLength });
    expect(sha(sink.bytes())).toBe(sha(data));
    w.close();
  });

  it("uses the relay when the runner's policy turns peer connections off, and when the page has no WebRTC", async () => {
    for (const w of [world({ settings: { p2p: false }, onOffer: (o) => { void o.accept(memorySink()); } }), world({ browserRtc: false, onOffer: (o) => { void o.accept(memorySink()); } })]) {
      await writeFile(path.join(dataDir, "f"), randomBytes(200_000));
      expect(await send(w, "f")).toMatchObject({ ok: true, via: "relay" });
      w.close();
    }
  });
});

describe("blob service refusals", () => {
  it("refuses a path out of the data folder, through a link, to a directory or a FIFO", async () => {
    const w = world({ onOffer: (o) => { void o.accept(memorySink()); } });
    const outside = path.join(root, "secret");
    await writeFile(outside, "x");
    await symlink(outside, path.join(dataDir, "link"));
    await mkdir(path.join(dataDir, "dir"));
    await mkdir(path.join(dataDir, "real"));
    await symlink(path.join(dataDir, "real"), path.join(dataDir, "linkdir"));
    await writeFile(path.join(dataDir, "real", "f"), "y");
    let fifo: string | undefined;
    try { execFileSync("mkfifo", [path.join(dataDir, "fifo")]); fifo = "fifo"; } catch { /* No mkfifo here. */ }
    for (const bad of ["../secret", outside, "link", "linkdir/f", "dir", ".", "", "missing", ...(fifo ? [fifo] : [])]) {
      await expect(send(w, bad), bad).rejects.toBeInstanceOf(BlobPathError);
    }
    expect(w.offers).toHaveLength(0);
    w.close();
  });

  it("answers closed for a browser with no channel, declined when blobs are off, too_large above the limit", async () => {
    await writeFile(path.join(dataDir, "f"), randomBytes(1000));
    const w = world();
    expect(await w.service.send({ pluginId: "plugin-a", dataDir, browserKeyId: "Z".repeat(22), path: "f" })).toEqual({ ok: false, reason: "closed" });
    w.close();
    const off = world({ settings: { enabled: false } });
    expect(await send(off, "f")).toEqual({ ok: false, reason: "declined" });
    const small = world({ settings: { maxBytes: 999 } });
    expect(await send(small, "f")).toEqual({ ok: false, reason: "too_large" });
    off.close(); small.close();
  });

  it("refuses a page's blob for a plugin that takes none, that says no, when blobs are off, or with no room on disk", async () => {
    const blob = () => ({ size: 10, read: async () => new Uint8Array(10) });
    const none = world({ receiver: false });
    expect(await none.browser.send({ pluginId: "plugin-a", name: "x" }, blob()).result).toEqual({ ok: false, reason: "no_receiver" });
    expect(await none.browser.send({ pluginId: "other", name: "x" }, blob()).result).toEqual({ ok: false, reason: "no_receiver" });
    const no = world();
    no.plugin.accept = false;
    expect(await no.browser.send({ pluginId: "plugin-a", name: "x" }, blob()).result).toEqual({ ok: false, reason: "declined" });
    expect(no.plugin.offers).toHaveLength(1);
    const off = world({ settings: { enabled: false } });
    expect(await off.browser.send({ pluginId: "plugin-a", name: "x" }, blob()).result).toEqual({ ok: false, reason: "declined" });
    expect(off.plugin.offers).toHaveLength(0);
    const full = world({ freeBytes: 1000 });
    expect(await full.browser.send({ pluginId: "plugin-a", name: "x" }, blob()).result).toEqual({ ok: false, reason: "too_large" });
    for (const w of [none, no, off, full]) w.close();
    await expect(readdir(path.join(dataDir, "blobs")).then((names) => names.length)).resolves.toBe(0);
  });

  it("ends a transfer with closed when the channel goes, and leaves no partial file", async () => {
    const w = world();
    const data = randomBytes(8 * 1024 * 1024);
    const sent = w.browser.send({ pluginId: "plugin-a", name: "big" }, {
      size: data.byteLength,
      read: async (offset, length) => { if (offset > 1024 * 1024) w.close(); return data.subarray(offset, offset + length); },
    });
    expect((await sent.result).ok).toBe(false);
    await expect.poll(async () => (await readdir(path.join(dataDir, "blobs"))).length).toBe(0);
    expect(w.plugin.received).toHaveLength(0);
  });
});
