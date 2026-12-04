import { blobCrypto } from "@berdyh/bridge-crypto";
import {
  BLOB_LIMITS, createBlobEndpoint, isBlobName,
  type BlobEndpoint, type BlobSendResult, type IncomingBlobOffer, type PluginBlobOfferParams, type RtcIceServer, type RtcPeerConnectionFactory,
} from "@berdyh/bridge-protocol";

import type { BlobChannelHost, ExtensionCaller } from "../acp/contracts.js";
import type { PluginBlobBroker, PluginBlobReceiver, PluginBlobSendRequest } from "../plugins/contracts.js";
import { BlobSpaceError, createBlobFileSink, openPluginFile } from "./files.js";

/**
 * What the runner's local policy lets blobs do (`blobs` in `policy.json`, narrowed by an app's `config.json`).
 *  - `enabled`: false refuses every offer (`declined`) and every plugin send.
 *  - `p2p`: false keeps every transfer on the relay; the runner then never opens a peer connection.
 *  - `maxBytes`: the largest blob in either direction.
 *  - `iceServers`: STUN/TURN servers for the runner's side of a peer connection. None by default, so the runner
 *    gathers host candidates only and contacts no server it was not told about.
 */
export interface BlobSettings {
  enabled: boolean;
  p2p: boolean;
  maxBytes: number;
  iceServers: RtcIceServer[];
}

export const DEFAULT_BLOB_SETTINGS: Readonly<BlobSettings> = Object.freeze({ enabled: true, p2p: true, maxBytes: 2 * 1024 ** 3, iceServers: [] });

export interface BlobServiceOptions {
  appId: string;
  settings: BlobSettings;
  /** WebRTC (`loadRunnerRtc`); absent or `settings.p2p` false: relay only. */
  rtc?: RtcPeerConnectionFactory;
  /** The receiving side of a plugin of this app (`PluginHost.blobReceiver`). */
  receiverOf(pluginId: string): PluginBlobReceiver | undefined;
  log?: (level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
  /** Test seams. */
  timing?: { p2pConnectMs?: number; idleMs?: number };
  freeBytes?: (dir: string) => Promise<number>;
}

/** The proxy's side (`attach`) and the plugin host's (`send`) of one app's blobs. */
export interface BlobService extends BlobChannelHost, PluginBlobBroker {}

/**
 * Blobs for one app. Every channel the proxy attaches gets an endpoint; a plugin's send goes to the newest open
 * channel of the browser it names, and a browser's offer to the plugin it names, if that plugin of this app takes
 * blobs and says yes. Nothing here reads or writes outside a plugin's data folder.
 */
export function createBlobService(options: BlobServiceOptions): BlobService {
  const { settings } = options;
  const log = options.log ?? (() => undefined);
  const maxBytes = Math.min(settings.maxBytes, BLOB_LIMITS.maxBytes);
  const rtc = settings.enabled && settings.p2p ? options.rtc : undefined;
  const channels = new Map<string, { caller: ExtensionCaller; endpoint: BlobEndpoint }>();

  async function receive(caller: ExtensionCaller, offer: IncomingBlobOffer): Promise<void> {
    const fields = { blobId: offer.blobId, pluginId: offer.pluginId, size: offer.size };
    if (!settings.enabled) return offer.reject("declined");
    const receiver = options.receiverOf(offer.pluginId);
    if (!receiver) return offer.reject("no_receiver");
    const info: PluginBlobOfferParams = {
      blobId: offer.blobId, name: offer.name, size: offer.size, ...(offer.type !== undefined ? { type: offer.type } : {}),
      caller: { appId: caller.appId, browserKeyId: caller.browserKeyId },
    };
    try {
      if (!(await receiver.offer(info))) return offer.reject("declined");
    } catch (error) {
      log("warn", "plugin did not answer a blob offer", { ...fields, error: (error as Error).message });
      return offer.reject("no_receiver");
    }
    let sink: Awaited<ReturnType<typeof createBlobFileSink>>;
    try { sink = await createBlobFileSink(receiver.dataDir, offer.size, options.freeBytes); }
    catch (error) {
      log("warn", "cannot store a blob", { ...fields, error: (error as Error).message });
      return offer.reject(error instanceof BlobSpaceError ? "too_large" : "declined");
    }
    const outcome = await offer.accept(sink);
    log("info", "blob received", { ...fields, ...outcome });
    if (!outcome.ok) return;
    try { await receiver.received({ ...info, path: sink.path }); }
    catch (error) { log("warn", "plugin did not take a received blob; it stays in its blobs folder", { ...fields, error: (error as Error).message }); }
  }

  return {
    attach(caller, notify) {
      const endpoint = createBlobEndpoint({
        send: (method, params) => notify(method, params),
        crypto: blobCrypto,
        ...(rtc ? { rtc, iceServers: settings.iceServers } : {}),
        maxBytes,
        onOffer: (offer) => {
          void receive(caller, offer).catch((error: unknown) => {
            log("warn", "blob offer failed", { blobId: offer.blobId, error: (error as Error).message });
            offer.reject("declined");
          });
        },
        ...(options.timing ? { timing: options.timing } : {}),
        log: (level, message, fields) => log(level, message, { channelId: caller.channelId, ...fields }),
      });
      channels.set(caller.channelId, { caller, endpoint });
      return {
        handle: (method, params) => endpoint.handle(method, params),
        close() {
          channels.delete(caller.channelId);
          endpoint.close();
        },
      };
    },
    async send(request: PluginBlobSendRequest): Promise<BlobSendResult> {
      if (!settings.enabled) return { ok: false, reason: "declined" };
      // The newest open channel of that browser (the map keeps attach order).
      let target: BlobEndpoint | undefined;
      for (const { caller, endpoint } of channels.values()) if (caller.browserKeyId === request.browserKeyId) target = endpoint;
      if (!target) return { ok: false, reason: "closed" };
      // Throws BlobPathError for a path the plugin may not send; the host turns it into -32602.
      const file = await openPluginFile(request.dataDir, request.path);
      if (file.size > maxBytes) {
        await file.close();
        return { ok: false, reason: "too_large" };
      }
      const name = request.name ?? (isBlobName(file.name) ? file.name : "file");
      const result = await target.send({ pluginId: request.pluginId, name, ...(request.type !== undefined ? { type: request.type } : {}) }, file).result;
      log("info", "blob sent", { pluginId: request.pluginId, size: file.size, ...result });
      return result;
    },
  };
}
