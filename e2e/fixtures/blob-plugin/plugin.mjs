// The e2e blob plugin. It takes every blob a page offers except one named `refuse.me`, and offers files back:
//
//   _blobplug/received  {}                      what it was handed so far: name, type, size, sha256, where the runner
//                                               stored it (always `<data dir>/blobs/`), and which browser sent it.
//   _blobplug/send      {size} | {path}         writes `size` random bytes to `<data dir>/out.bin` and offers that file to
//                                               the calling page, or offers `path` as given (to see the runner refuse
//                                               one); returns the send's result and the sha256 of what it wrote.
//
// `./sdk/runtime.js` is not in this folder: the test copies the built SDK and protocol next to it before the install.
import { createHash, randomBytes } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { definePlugin } from "./sdk/runtime.js";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

definePlugin(({ registerMethod, blobs, dataDir }) => {
  const received = [];
  blobs.receive({
    accept: (offer) => offer.name !== "refuse.me",
    async received(blob) {
      const bytes = await readFile(blob.path);
      received.push({
        name: blob.name, type: blob.type, size: blob.size, sha256: sha256(bytes), stored: bytes.length,
        inBlobsFolder: path.dirname(blob.path) === path.join(dataDir, "blobs"), browserKeyId: blob.caller.browserKeyId,
      });
      await rm(blob.path);
    },
  });
  registerMethod("_blobplug/received", () => received);
  registerMethod("_blobplug/send", async (params, caller) => {
    if (typeof params?.path === "string") return { result: await blobs.send(caller, { path: params.path }) };
    const bytes = randomBytes(params.size);
    const file = path.join(dataDir, "out.bin");
    await writeFile(file, bytes);
    return { result: await blobs.send(caller, { path: file, type: "application/x-e2e" }), sha256: sha256(bytes) };
  });
});
