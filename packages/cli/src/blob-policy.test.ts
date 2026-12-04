import { DEFAULT_BLOB_SETTINGS } from "@berdyh/bridge-runner";
import { describe, expect, it } from "vitest";

import { parseAppConfig } from "./app-config.js";
import { effectiveBlobSettings, parseAppBlobOverride, validateMachineBlobPolicy } from "./blob-policy.js";
import { validateMachinePolicy } from "./run.js";

describe("blobs in policy.json", () => {
  it("defaults to on, with peer connections, 2 GiB and no ICE servers", () => {
    expect(effectiveBlobSettings(undefined, undefined)).toEqual({ settings: { ...DEFAULT_BLOB_SETTINGS, iceServers: [] }, warnings: [] });
    expect(DEFAULT_BLOB_SETTINGS).toMatchObject({ enabled: true, p2p: true, maxBytes: 2 * 1024 ** 3 });
  });

  it("is read strictly: a wrong value refuses the start, and the message never echoes a credential", () => {
    const ok = { enabled: true, p2p: false, maxBytes: 1024, iceServers: [{ urls: ["stun:stun.example:3478"] }, { urls: "turns:turn.example", username: "u", credential: "c" }] };
    expect(validateMachinePolicy({ blobs: ok }, "policy.json")).toEqual({ policy: {}, warnings: [], blobs: ok });
    for (const blobs of [
      { enabled: "yes" }, { maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: 17 * 1024 ** 3 }, { other: 1 }, [],
      { iceServers: [{ urls: "http://example" }] }, { iceServers: [{ urls: [] }] }, { iceServers: [{ urls: "stun:a", password: "x" }] },
      { iceServers: Array.from({ length: 9 }, () => ({ urls: "stun:a" })) },
    ]) {
      expect(() => validateMachinePolicy({ blobs }, "policy.json"), JSON.stringify(blobs)).toThrow(/"blobs"/);
    }
    try { validateMachineBlobPolicy({ iceServers: [{ urls: "stun:a", credential: "hunter2\n" }] }); expect.unreachable(); }
    catch (error) { expect((error as Error).message).not.toContain("hunter2"); }
  });

  it("is narrowed by an app's config.json, never widened, and an app cannot name ICE servers", () => {
    const machine = { enabled: true, p2p: true, maxBytes: 1000, iceServers: [{ urls: "stun:a" }] };
    expect(effectiveBlobSettings(machine, { p2p: false, maxBytes: 10 }).settings).toEqual({ enabled: true, p2p: false, maxBytes: 10, iceServers: [{ urls: "stun:a" }] });
    const widened = effectiveBlobSettings({ enabled: false, p2p: false, maxBytes: 10 }, { enabled: true, p2p: true, maxBytes: 1000 });
    expect(widened.settings).toMatchObject({ enabled: false, p2p: false, maxBytes: 10 });
    expect(widened.warnings).toHaveLength(3);
    const warnings: string[] = [];
    expect(parseAppBlobOverride({ iceServers: [], enabled: "no", maxBytes: 5, p2p: false }, (what, why) => warnings.push(`${what} ${why}`))).toEqual({ maxBytes: 5, p2p: false });
    expect(warnings).toEqual(["policy.blobs.iceServers is set in the machine's policy.json only", "policy.blobs.enabled is not true or false"]);
    expect(parseAppConfig({ policy: { blobs: { enabled: false } } }, "config.json").policy).toEqual({ blobs: { enabled: false } });
  });
});
