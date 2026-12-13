// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/// <reference lib="webworker" />

import { writeThroughHandle, type SyncAccessHandle } from "./opfs-sync-write";

/**
 * Writes one OPFS file through a synchronous access handle, for a Safari with no `createWritable`.
 *
 * `createSyncAccessHandle` exists only in a worker, which is the whole reason this file exists: see
 * `opfs-writable.ts`. A deliberately plain worker: one write in, one answer out. It is served with
 * `Content-Security-Policy: connect-src 'none'`, so the browser refuses it any connection.
 *
 * **Stopping is asked for, not done by `terminate()`.** A terminated worker lets go of the handle's
 * lock some hundreds of milliseconds later (about 300 ms measured in Chromium), and until then a
 * partial file of document bytes cannot be removed. Asked, it closes the handle before it answers.
 */

/**
 * The file by its path from the OPFS root, not its handle: Safari 18.6 refuses to send a handle to a
 * worker (`DataCloneError`, measured in the Simulator), though Chromium sends one happily.
 */
export type OpfsSyncWriteRequest =
  { readonly path: readonly string[]; readonly blob: Blob } | { readonly cancel: true };

export type OpfsSyncWriteResponse =
  { readonly ok: true } | { readonly ok: false; readonly name: string; readonly message: string };

const scope = self as unknown as {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<OpfsSyncWriteRequest>) => void,
  ): void;
  postMessage(message: OpfsSyncWriteResponse): void;
};

let cancelled = false;

async function openFile(path: readonly string[]): Promise<FileSystemFileHandle> {
  let directory = await navigator.storage.getDirectory();
  for (const name of path.slice(0, -1)) directory = await directory.getDirectoryHandle(name);
  return await directory.getFileHandle(path.at(-1)!);
}

async function writeFile(path: readonly string[], blob: Blob): Promise<void> {
  const file = await openFile(path);
  const handle = await (
    file as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncAccessHandle> }
  ).createSyncAccessHandle();
  await writeThroughHandle(handle, blob, () => cancelled);
}

scope.addEventListener("message", (event) => {
  const request = event.data;
  if ("cancel" in request) {
    cancelled = true;
    return;
  }
  void writeFile(request.path, request.blob).then(
    () => scope.postMessage({ ok: true }),
    (error: unknown) =>
      scope.postMessage({
        ok: false,
        name: error instanceof DOMException ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : "The file could not be written.",
      }),
  );
});
