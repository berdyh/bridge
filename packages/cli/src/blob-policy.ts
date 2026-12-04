import { BLOB_LIMITS } from "@berdyh/bridge-protocol";
import { DEFAULT_BLOB_SETTINGS, type BlobSettings } from "@berdyh/bridge-runner";

/** One STUN or TURN server for the runner's side of a peer connection. */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** `blobs` in `policy.json`: the machine's settings, each optional (`DEFAULT_BLOB_SETTINGS` fills the rest). */
export interface MachineBlobPolicy {
  enabled?: boolean;
  p2p?: boolean;
  maxBytes?: number;
  iceServers?: IceServerConfig[];
}

/** `policy.blobs` in an app's `config.json`: it can only narrow the machine's. ICE servers are the machine's alone. */
export interface AppBlobOverride {
  enabled?: boolean;
  p2p?: boolean;
  maxBytes?: number;
}

const MAX_ICE_SERVERS = 8;
const MAX_ICE_URLS = 4;
const MAX_ICE_TEXT = 512;
const ICE_URL = /^(stun|turn|turns):[^\s]+$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSize = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= BLOB_LIMITS.maxBytes;
const isIceText = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_ICE_TEXT && !/[\u0000-\u001f\u007f]/.test(v);

function iceServerOk(v: unknown): v is IceServerConfig {
  if (!isObject(v) || !Object.keys(v).every((k) => k === "urls" || k === "username" || k === "credential")) return false;
  const urls = typeof v.urls === "string" ? [v.urls] : v.urls;
  return Array.isArray(urls) && urls.length > 0 && urls.length <= MAX_ICE_URLS &&
    urls.every((url) => isIceText(url) && ICE_URL.test(url)) &&
    (v.username === undefined || isIceText(v.username)) && (v.credential === undefined || isIceText(v.credential));
}

/**
 * Checks `blobs` in `policy.json`. Strict, like the rest of that file: a wrong value refuses the start rather than
 * being read loosely. Throws an `Error` whose message says what is wrong (never the value: a TURN credential may
 * be in it).
 */
export function validateMachineBlobPolicy(v: unknown): MachineBlobPolicy {
  if (!isObject(v)) throw new Error("must be an object {enabled?, p2p?, maxBytes?, iceServers?}");
  const unknown = Object.keys(v).find((k) => !["enabled", "p2p", "maxBytes", "iceServers"].includes(k));
  if (unknown !== undefined) throw new Error(`has an unknown key ${JSON.stringify(unknown)}`);
  for (const key of ["enabled", "p2p"] as const) {
    if (v[key] !== undefined && typeof v[key] !== "boolean") throw new Error(`"${key}" must be true or false`);
  }
  if (v.maxBytes !== undefined && !isSize(v.maxBytes)) throw new Error(`"maxBytes" must be a whole number from 1 to ${BLOB_LIMITS.maxBytes}`);
  if (v.iceServers !== undefined && !(Array.isArray(v.iceServers) && v.iceServers.length <= MAX_ICE_SERVERS && v.iceServers.every(iceServerOk))) {
    throw new Error(`"iceServers" must be at most ${MAX_ICE_SERVERS} servers {urls, username?, credential?} with stun:, turn: or turns: URLs`);
  }
  return v as MachineBlobPolicy;
}

/** Reads `policy.blobs` of an app's `config.json`. Lenient, like the rest of that file: a bad field is ignored with a warning. */
export function parseAppBlobOverride(v: unknown, ignore: (what: string, why: string) => void): AppBlobOverride | undefined {
  if (!isObject(v)) { ignore("policy.blobs", "is not an object {enabled?, p2p?, maxBytes?}"); return undefined; }
  const out: AppBlobOverride = {};
  for (const key of Object.keys(v)) {
    if (key === "iceServers") ignore("policy.blobs.iceServers", "is set in the machine's policy.json only");
    else if (!["enabled", "p2p", "maxBytes"].includes(key)) ignore(`policy.blobs.${key}`, "is not a known key");
  }
  for (const key of ["enabled", "p2p"] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] === "boolean") out[key] = v[key] as boolean;
    else ignore(`policy.blobs.${key}`, "is not true or false");
  }
  if (v.maxBytes !== undefined) {
    if (isSize(v.maxBytes)) out.maxBytes = v.maxBytes;
    else ignore("policy.blobs.maxBytes", `is not a whole number from 1 to ${BLOB_LIMITS.maxBytes}`);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * One app's blob settings: the machine's narrowed by the app's. `enabled` and `p2p` hold only when both say so (an
 * app cannot turn on what the machine turned off), `maxBytes` is the smaller one, `iceServers` the machine's.
 */
export function effectiveBlobSettings(machine: MachineBlobPolicy | undefined, app: AppBlobOverride | undefined): { settings: BlobSettings; warnings: string[] } {
  const warnings: string[] = [];
  const base: BlobSettings = {
    enabled: machine?.enabled ?? DEFAULT_BLOB_SETTINGS.enabled,
    p2p: machine?.p2p ?? DEFAULT_BLOB_SETTINGS.p2p,
    maxBytes: machine?.maxBytes ?? DEFAULT_BLOB_SETTINGS.maxBytes,
    iceServers: (machine?.iceServers ?? []).map((server) => ({ ...server })),
  };
  for (const key of ["enabled", "p2p"] as const) {
    if (app?.[key] === true && !base[key]) warnings.push(`policy.blobs.${key}: the machine's policy.json turned it off; it stays off`);
  }
  if (app?.maxBytes !== undefined && app.maxBytes > base.maxBytes) warnings.push(`policy.blobs.maxBytes: ${app.maxBytes} is above the machine's ${base.maxBytes}; the machine's stays`);
  return {
    settings: {
      enabled: base.enabled && app?.enabled !== false,
      p2p: base.p2p && app?.p2p !== false,
      maxBytes: Math.min(base.maxBytes, app?.maxBytes ?? base.maxBytes),
      iceServers: base.iceServers,
    },
    warnings,
  };
}
