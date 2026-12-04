import {
  blobChunkAad, blobChunkCount, blobChunkLength, blobChunkNonce, isBlobId, BLOB_LIMITS,
  type BlobCodec, type BlobCrypto,
} from "@berdyh/bridge-protocol";

import type { Bytes } from "./contracts.js";
import { BridgeCryptoError } from "./errors.js";
import { copyBytes, importAes, randomBytes } from "./internal.js";

/**
 * The chunk cipher of one blob (see `blob.ts` in bridge-protocol). AES-256-GCM under a key used for this blob
 * only, so the nonce can be the chunk index (`blobChunkNonce`): it never repeats under one key. The associated
 * data is `blobChunkAad(blobId, index, count)`.
 *
 * Every length is checked before the key is touched: a chunk other than the last is exactly
 * `BLOB_LIMITS.chunkBytes`, the last one is the rest of `size`, and a sealed chunk is that plus a 16-byte tag.
 * Any failure is a `BridgeCryptoError` (`malformed` for a bad argument, `auth_failed` for a chunk that does not
 * open), with the same generic message.
 */
export async function createBlobCodec(key: Bytes, blobId: string, size: number): Promise<BlobCodec> {
  if (!isBlobId(blobId) || !Number.isSafeInteger(size) || size < 0 || size > BLOB_LIMITS.maxBytes) throw new BridgeCryptoError("malformed");
  const aesKey = await importAes(copyBytes(key, 32));
  const count = blobChunkCount(size);
  let active = true;
  const params = (index: number) => {
    if (!active || !Number.isSafeInteger(index) || index < 0 || index >= count) throw new BridgeCryptoError("malformed");
    return { name: "AES-GCM", iv: blobChunkNonce(index), additionalData: blobChunkAad(blobId, index, count), tagLength: 128 } as const;
  };
  return {
    count,
    async seal(index, plaintext) {
      const algorithm = params(index);
      if (plaintext.byteLength !== blobChunkLength(size, index)) throw new BridgeCryptoError("malformed");
      try { return new Uint8Array(await crypto.subtle.encrypt(algorithm, aesKey, copyBytes(plaintext))); }
      catch { throw new BridgeCryptoError("auth_failed"); }
    },
    async open(index, sealed) {
      const algorithm = params(index);
      if (sealed.byteLength !== blobChunkLength(size, index) + 16) throw new BridgeCryptoError("malformed");
      try { return new Uint8Array(await crypto.subtle.decrypt(algorithm, aesKey, copyBytes(sealed))); }
      catch { throw new BridgeCryptoError("auth_failed"); }
    },
    destroy() { active = false; },
  };
}

/** `BlobCrypto` for `createBlobEndpoint`: a random key per blob, and `createBlobCodec`. */
export const blobCrypto: BlobCrypto = {
  newKey: () => randomBytes(32),
  codec: createBlobCodec,
};
