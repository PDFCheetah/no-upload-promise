// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * The part of `FileSystemWritableFileStream` the stores use, and a second way to provide it.
 *
 * **Safari before 26 can write OPFS, only not the usual way.** Measured in the iOS 18.6 Simulator:
 * `createWritable` is undefined on the page and in a worker, while a worker's
 * `createSyncAccessHandle` wrote 128 MiB in 156 ms, and the page read every byte back with
 * `getFile()`. Asking only for `createWritable` would send those browsers to the memory store and its
 * much lower size limit.
 *
 * **Nothing reaches the disk until `close`,** so `abort` before `close` leaves the file as it was,
 * which the stores rely on from `createWritable`'s swap file.
 *
 * **`close` is not atomic, as that swap file's rename is, and this is the difference that matters.**
 * While it runs, another reader of the same file can find it locked or part written. A `close` that
 * fails puts back what was there. The stores' answers to the rest: a job's new files are listed in its
 * manifest only once written, `OpfsJobStore` reads a manifest in turn with its own rewrites, and
 * neither store's sweep takes an unreadable manifest, or none yet, that has just been touched for
 * dead work.
 */
export type OpfsWritable = {
  write(data: Blob | Uint8Array<ArrayBuffer> | string): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

/**
 * A writable for `file`, by whichever route this browser has.
 *
 * Reading the method here decides only the route: whether writing works is `opfs-writability.ts`'s
 * question, answered by doing it through this function. Where there is no `Worker` either, the
 * first `close` throws, and that probe answers false.
 *
 * **The second route is loaded only by a browser that takes it,** because this file is on every page
 * and nearly all of them never run that code. A load that fails, as offline with nothing cached,
 * rejects here, and that probe answers false for that too.
 */
export async function openOpfsWritable(
  file: FileSystemFileHandle,
  createWorker?: () => Worker,
  resolvePath?: (file: FileSystemFileHandle) => Promise<readonly string[]>,
): Promise<OpfsWritable> {
  if (typeof file.createWritable === "function") return await file.createWritable();
  const { syncAccessWritable } = await import("./opfs-sync-writable");
  return syncAccessWritable(file, createWorker, resolvePath);
}
