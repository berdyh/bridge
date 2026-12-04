import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ClientConnection } from "@agentclientprotocol/sdk";
import { closeRunnerRtc, loadRunnerRtc } from "@berdyh/bridge-runner";
import type { RtcPeerConnectionFactory } from "@berdyh/bridge-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findFiles } from "./containment-world.js";
import { Machine, SAMPLE_PLUGIN_DIR, type BridgeProcess } from "./machine.js";
import { HeadlessPage, enrollBrowser } from "./page.js";
import { collectingApp, connectApp, deployApp, startRunner, type AppDeployment } from "./world.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BLOB_PLUGIN_DIR = path.resolve(here, "..", "fixtures", "blob-plugin");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A file whose plaintext would be recognizable on the wire, in the clear or base64 at any alignment. */
const MARKER = "BRIDGE-BLOB-PLAINTEXT-MARKER";
function markedFile(size: number): Buffer {
  const bytes = randomBytes(size);
  for (let at = 0; at + MARKER.length < size; at += 4096) bytes.write(MARKER, at, "latin1");
  return bytes;
}
// Whatever its offset, some 3-aligned run of the marker's bytes encodes to one of these.
const markerForms = [0, 1, 2].map((k) => Buffer.from(MARKER.slice(k, k + 3 * Math.floor((MARKER.length - k) / 3))).toString("base64"));
const carriesMarker = (raw: string) => raw.includes(MARKER) || markerForms.some((form) => raw.includes(form) || raw.includes(form.replace(/\+/g, "-").replace(/\//g, "_")));

/** The fixture with the built SDK and protocol next to it, as the sample plugin's build lays them out. */
async function assembleBlobPlugin(dest: string): Promise<string> {
  await mkdir(dest, { recursive: true });
  for (const name of ["plugin.mjs", "bridge-plugin.json", "package.json"]) await cp(path.join(BLOB_PLUGIN_DIR, name), path.join(dest, name));
  await cp(path.join(SAMPLE_PLUGIN_DIR, "dist", "sdk"), path.join(dest, "sdk"), { recursive: true });
  await cp(path.join(SAMPLE_PLUGIN_DIR, "dist", "protocol"), path.join(dest, "protocol"), { recursive: true });
  return dest;
}

describe("blobs between an enrolled page and a plugin, through the real runner and relay (E2EE)", () => {
  let app: AppDeployment;
  let machine: Machine;
  let runner: BridgeProcess;
  let rtc: RtcPeerConnectionFactory | undefined;
  let page: HeadlessPage;
  let connection: ClientConnection;
  let runnerId: string;
  const relayBytes = () => app.traffic.reduce((n, t) => n + t.raw.length, 0);
  const open = async (options: { rtc: RtcPeerConnectionFactory | false }) => {
    page?.close();
    page = await HeadlessPage.open(app, { ...(page ? { keyStore: page.keyStore } : {}), blobs: { rtc: options.rtc } });
    runnerId = (await page.waitForState("ready")).runner!.runnerId;
    connection = await page.bridge.acp(collectingApp([]), runnerId);
  };

  beforeAll(async () => {
    rtc = await loadRunnerRtc();
    app = await deployApp("blob-app", { enrollPage: "/enroll" });
    machine = await Machine.create();
    await connectApp(machine, app);
    const added = await machine.exec(["plugin", "add", await assembleBlobPlugin(path.join(machine.root, "blob-plugin")), "--yes"]);
    expect(added.code, added.stderr).toBe(0);
    runner = await startRunner(machine, [app], { e2ee: true });
    page = await HeadlessPage.open(app, { blobs: { rtc: rtc ?? false } });
    await page.waitForState("online_not_enrolled");
    await enrollBrowser(machine, page, app.appId);
    await open({ rtc: rtc ?? false });
  });
  afterAll(async () => {
    page?.close();
    await runner?.stop();
    await machine?.dispose();
    await app?.close();
    await closeRunnerRtc();
  });

  it("has WebRTC on this machine (node-datachannel)", () => { expect(rtc).toBeDefined(); });

  it("a page's file reaches the plugin whole, over a direct connection: the relay carries the signals, not the content", async () => {
    const data = markedFile(5 * 1024 * 1024 + 3);
    const before = relayBytes();
    const sent = page.bridge.blobs.send("blobplug", new Blob([data], { type: "application/x-e2e" }), { name: "page.bin" });
    expect(await sent.result).toEqual({ ok: true, via: "p2p", size: data.byteLength });
    const received = await connection.agent.request("_blobplug/received", {}) as { name: string; sha256: string; size: number; stored: number; inBlobsFolder: boolean; type?: string }[];
    expect(received).toEqual([expect.objectContaining({ name: "page.bin", type: "application/x-e2e", size: data.byteLength, stored: data.byteLength, sha256: sha256(data), inBlobsFolder: true })]);
    // Signals, acks and the offer went through the relay; the 5 MiB did not.
    expect(relayBytes() - before).toBeLessThan(256 * 1024);
    expect(app.traffic.some((t) => carriesMarker(t.raw))).toBe(false);
  });

  it("a plugin's file reaches the page whole, over a direct connection", async () => {
    let size = 0;
    const accepted = new Promise<Blob | undefined>((resolve) => {
      const off = page.bridge.blobs.onOffer((offer) => {
        off();
        size = offer.size;
        expect(offer).toMatchObject({ pluginId: "blobplug", name: "out.bin", type: "application/x-e2e", runnerId });
        void offer.accept().then((outcome) => resolve(outcome.ok ? outcome.blob : undefined));
      });
    });
    const answer = await connection.agent.request("_blobplug/send", { size: 3 * 1024 * 1024 + 1 }) as { result: unknown; sha256: string };
    expect(answer.result).toEqual({ ok: true, via: "p2p", size: 3 * 1024 * 1024 + 1 });
    const blob = await accepted;
    expect(size).toBe(3 * 1024 * 1024 + 1);
    expect(sha256(new Uint8Array(await blob!.arrayBuffer()))).toBe(answer.sha256);
  });

  it("the plugin decides on an offer, and the runner refuses a path outside the plugin's data folder", async () => {
    expect(await page.bridge.blobs.send("blobplug", new Blob(["no"]), { name: "refuse.me" }).result).toEqual({ ok: false, reason: "declined" });
    expect(await page.bridge.blobs.send("nosuchplugin", new Blob(["x"]), { name: "x" }).result).toEqual({ ok: false, reason: "no_receiver" });
    const outside = path.join(machine.root, "outside.txt");
    await writeFile(outside, "not the plugin's");
    await expect(connection.agent.request("_blobplug/send", { path: outside })).rejects.toMatchObject({ code: -32602 });
    await expect(connection.agent.request("_blobplug/send", { path: "../../../../outside.txt" })).rejects.toMatchObject({ code: -32602 });
  });

  it("a page without WebRTC sends through the relay, which still sees only ciphertext", async () => {
    await open({ rtc: false });
    const data = markedFile(1024 * 1024 + 9);
    const before = relayBytes();
    expect(await page.bridge.blobs.send("blobplug", new Blob([data]), { name: "relayed.bin" }).result).toEqual({ ok: true, via: "relay", size: data.byteLength });
    const received = await connection.agent.request("_blobplug/received", {}) as { name: string; sha256: string }[];
    expect(received.at(-1)).toMatchObject({ name: "relayed.bin", sha256: sha256(data) });
    expect(relayBytes() - before).toBeGreaterThan(data.byteLength);
    expect(app.traffic.some((t) => carriesMarker(t.raw))).toBe(false);
  });

  it("a page that keeps no channel open gets closed at once", async () => {
    page.close();
    const detached = await HeadlessPage.open(app, { keyStore: page.keyStore, blobs: { rtc: false } });
    try {
      expect(await detached.bridge.blobs.send("blobplug", new Blob(["x"]), { name: "x" }).result).toEqual({ ok: false, reason: "closed" });
    } finally { detached.close(); }
    // Nothing a page sent stayed on disk unclaimed: the plugin removed what it took, and refusals left no partial file.
    const stored = (await findFiles(machine.root, () => true)).filter((file) => file.split(path.sep).includes("blobs"));
    expect(stored).toEqual([]);
  });
});
