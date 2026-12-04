import type { BlobSink, BlobSource, RtcPeerConnectionFactory, RtcPeerConnectionLike } from "@berdyh/bridge-protocol";

/** A `BlobSource` over a browser `Blob` (or `File`): each chunk is one `slice`, read when it is sent. */
export function blobSourceOf(blob: Blob): BlobSource {
  return {
    size: blob.size,
    read: async (offset, length) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
  };
}

/** A `BlobSink` that keeps the chunks in memory and makes a `Blob` of them at the end. */
export function memoryBlobSink(type?: string): BlobSink & { blob(): Blob | undefined } {
  let parts: Uint8Array<ArrayBuffer>[] = [];
  let result: Blob | undefined;
  return {
    async write(_offset, bytes) { parts.push(new Uint8Array(bytes)); },
    async finish() {
      result = new Blob(parts, type !== undefined ? { type } : {});
      parts = [];
    },
    abort() { parts = []; },
    blob: () => result,
  };
}

/** The page's own `RTCPeerConnection`, when it has one (browsers); undefined in Node. */
export function nativeRtc(): RtcPeerConnectionFactory | undefined {
  const Ctor = (globalThis as { RTCPeerConnection?: new (config: RTCConfiguration) => RTCPeerConnection }).RTCPeerConnection;
  if (typeof Ctor !== "function") return undefined;
  return (config) => new Ctor({ iceServers: config.iceServers }) as unknown as RtcPeerConnectionLike;
}
