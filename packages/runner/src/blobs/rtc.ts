import type { RtcPeerConnectionFactory, RtcPeerConnectionLike } from "@berdyh/bridge-protocol";

/**
 * WebRTC for the runner: the W3C `RTCPeerConnection` of `node-datachannel` (libdatachannel), an optional dependency
 * of this package that ships prebuilt binaries per platform and runs no install script. Resolves undefined when it
 * is not installed or does not load here; blobs then go through the relay only. Loaded once per process.
 */
let loading: Promise<RtcPeerConnectionFactory | undefined> | undefined;

export function loadRunnerRtc(log?: (message: string, fields?: Record<string, unknown>) => void): Promise<RtcPeerConnectionFactory | undefined> {
  return loading ??= (async () => {
    try {
      const { RTCPeerConnection } = await import("node-datachannel/polyfill");
      // Its config type extends the DOM's `RTCConfiguration`, which this package (no DOM lib) does not see.
      type Config = ConstructorParameters<typeof RTCPeerConnection>[0];
      return (config) => new RTCPeerConnection({ iceServers: config.iceServers } as Config) as unknown as RtcPeerConnectionLike;
    } catch (error) {
      log?.("WebRTC is not available; blobs use the relay only", { error: (error as Error).message });
      return undefined;
    }
  })();
}

/**
 * Stops libdatachannel's threads, if it was loaded. Once a peer connection has existed they keep the process alive
 * even after it closed, so a runner that stops calls this. A later peer connection starts them again.
 */
export async function closeRunnerRtc(): Promise<void> {
  if (!loading || !(await loading)) return;
  try { (await import("node-datachannel")).cleanup(); } catch { /* Nothing left to stop. */ }
}
