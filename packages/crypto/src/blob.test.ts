import { describe, expect, it } from "vitest";
import { BLOB_LIMITS, blobChunkLength } from "@berdyh/bridge-protocol";

import { BridgeCryptoError, blobCrypto, createBlobCodec } from "./index.js";

const ID = "AAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "BBBBBBBBBBBBBBBBBBBBBB";
const size = BLOB_LIMITS.chunkBytes * 2 + 10;
const chunk = (index: number) => new Uint8Array(blobChunkLength(size, index)).fill(index + 1);
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as BridgeCryptoError).code; } };

describe("blob chunk codec", () => {
  it("opens what it sealed, chunk by chunk, with a 16-byte tag", async () => {
    const key = blobCrypto.newKey();
    const a = await createBlobCodec(key, ID, size);
    const b = await createBlobCodec(key, ID, size);
    expect(a.count).toBe(3);
    for (let i = 0; i < 3; i++) {
      const sealed = await a.seal(i, chunk(i));
      expect(sealed.byteLength).toBe(chunk(i).byteLength + 16);
      expect([...(await b.open(i, sealed))]).toEqual([...chunk(i)]);
    }
  });

  it("does not open a chunk under another index, blob, size or key, nor a flipped bit", async () => {
    const key = blobCrypto.newKey();
    const sealed = await (await createBlobCodec(key, ID, size)).seal(0, chunk(0));
    // Index 1 has the same length as index 0, so only the nonce and the associated data tell them apart.
    expect(await code((await createBlobCodec(key, ID, size)).open(1, sealed))).toBe("auth_failed");
    expect(await code((await createBlobCodec(key, OTHER, size)).open(0, sealed))).toBe("auth_failed");
    expect(await code((await createBlobCodec(key, ID, size + BLOB_LIMITS.chunkBytes)).open(0, sealed))).toBe("auth_failed");
    expect(await code((await createBlobCodec(blobCrypto.newKey(), ID, size)).open(0, sealed))).toBe("auth_failed");
    const flipped = sealed.slice();
    flipped[100]! ^= 1;
    expect(await code((await createBlobCodec(key, ID, size)).open(0, flipped))).toBe("auth_failed");
  });

  it("checks every length and index before touching the key", async () => {
    const codec = await createBlobCodec(blobCrypto.newKey(), ID, size);
    expect(await code(codec.seal(0, new Uint8Array(5)))).toBe("malformed");
    expect(await code(codec.seal(3, new Uint8Array(0)))).toBe("malformed");
    expect(await code(codec.open(2, new Uint8Array(10)))).toBe("malformed");
    expect(await code(codec.open(-1, new Uint8Array(26)))).toBe("malformed");
    codec.destroy();
    expect(await code(codec.seal(0, chunk(0)))).toBe("malformed");
  });

  it("refuses a bad key, blob id or size", async () => {
    expect(await code(createBlobCodec(new Uint8Array(16), ID, 1))).toBe("malformed");
    expect(await code(createBlobCodec(blobCrypto.newKey(), "short", 1))).toBe("malformed");
    expect(await code(createBlobCodec(blobCrypto.newKey(), ID, -1))).toBe("malformed");
    expect(await code(createBlobCodec(blobCrypto.newKey(), ID, BLOB_LIMITS.maxBytes + 1))).toBe("malformed");
  });

  it("draws a fresh 32-byte key every time", () => {
    const a = blobCrypto.newKey();
    const b = blobCrypto.newKey();
    expect(a.byteLength).toBe(32);
    expect(a).not.toEqual(b);
  });
});
