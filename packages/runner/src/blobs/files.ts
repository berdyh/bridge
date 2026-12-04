import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, statfs, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";

import type { BlobSink, BlobSource } from "@berdyh/bridge-protocol";

import { assertNoSymlinks } from "../plugins/package.js";

/** Where a plugin's received blobs land: `<dataDir>/blobs/`. */
export const BLOBS_DIR = "blobs";
/** Room left on the file system after a received blob, so a transfer never fills the disk. */
export const BLOB_DISK_RESERVE = 256 * 1024 * 1024;

/** A path a plugin named that the runner will not read. The message is for the plugin; it names no other path. */
export class BlobPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlobPathError";
  }
}

/** Not enough room for a blob. */
export class BlobSpaceError extends Error {
  constructor() {
    super("Not enough free space for this blob");
    this.name = "BlobSpaceError";
  }
}

/**
 * Opens a plugin's file for sending. `requested` is absolute or relative to `dataDir`, and must name a regular file
 * inside it: no `..` out of it, no symbolic link on the way (`assertNoSymlinks`, then `O_NOFOLLOW` on the file
 * itself), and not a FIFO or a device (`O_NONBLOCK` keeps a FIFO from blocking the open; `fstat` then refuses it).
 * The size is the one at open; a file that shrinks while it is read fails the transfer with `io_error`.
 */
export async function openPluginFile(dataDir: string, requested: string): Promise<BlobSource & { readonly name: string; close(): Promise<void> }> {
  const base = path.resolve(dataDir);
  const target = path.resolve(base, requested);
  const relative = path.relative(base, target);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new BlobPathError("The file is not inside the plugin's data folder");
  }
  try { await assertNoSymlinks(target, base); }
  catch { throw new BlobPathError("The path to the file goes through a symbolic link"); }
  let handle: FileHandle;
  try { handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new BlobPathError(code === "ENOENT" ? "No such file" : code === "ELOOP" ? "The file is a symbolic link" : "The file cannot be opened");
  }
  const stat = await handle.stat().catch(() => undefined);
  if (!stat?.isFile()) {
    await handle.close().catch(() => undefined);
    throw new BlobPathError("Not a regular file");
  }
  let closed = false;
  return {
    name: path.basename(target),
    size: stat.size,
    async read(offset, length) {
      const buffer = new Uint8Array(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
        if (bytesRead === 0) throw new Error("The file is shorter than when it was opened");
        done += bytesRead;
      }
      return buffer;
    },
    async close() {
      if (closed) return;
      closed = true;
      await handle.close();
    },
  };
}

/**
 * A sink that writes a received blob into `<dataDir>/blobs/`, under a name the runner draws (never the page's
 * name or blob id). Chunks go to `<id>.part`, created exclusively with mode 0600; `finish` syncs it and renames it
 * to `<id>`; `abort` removes it. Refuses a `blobs` folder that is a link, and a blob that would leave less than
 * `BLOB_DISK_RESERVE` free (`BlobSpaceError`).
 */
export async function createBlobFileSink(
  dataDir: string, size: number, freeBytes: (dir: string) => Promise<number> = freeBytesOf,
): Promise<BlobSink & { readonly path: string }> {
  const base = path.resolve(dataDir);
  const dir = path.join(base, BLOBS_DIR);
  await assertNoSymlinks(dir, base);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("The blobs folder is not a directory");
  if ((await freeBytes(dir)) < size + BLOB_DISK_RESERVE) throw new BlobSpaceError();
  const id = randomUUID();
  const partial = path.join(dir, `${id}.part`);
  const final = path.join(dir, id);
  const handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let open_ = true;
  const close = async () => { if (open_) { open_ = false; await handle.close(); } };
  return {
    path: final,
    async write(offset, bytes) {
      let done = 0;
      while (done < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, done, bytes.byteLength - done, offset + done);
        done += bytesWritten;
      }
    },
    async finish() {
      await handle.sync();
      await close();
      await rename(partial, final);
    },
    async abort() {
      await close().catch(() => undefined);
      await unlink(partial).catch(() => undefined);
    },
  };
}

async function freeBytesOf(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}
