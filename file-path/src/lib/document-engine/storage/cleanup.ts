// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { JobStore } from "./job-store";

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

export const DEFAULT_RECOVERY_WINDOW_MS = 15 * 60 * 1000;

export async function cleanupStaleLocalJobs(
  store: JobStore,
  now = Date.now(),
  recoveryWindowMs = DEFAULT_RECOVERY_WINDOW_MS,
) {
  return await store.cleanupExpired(now, recoveryWindowMs);
}

export async function deleteAllLocalDocumentData(store: JobStore): Promise<void> {
  await store.clearAll();
}

/**
 * Empties one store's directory, for `clearAll`. **Every entry is tried**: one the browser refuses
 * to remove, such as a job with a file held open, does not keep the others on the device. Once all
 * have been tried, the first refusal is thrown, so the caller never reports an empty store that is
 * not empty. An entry that went between the listing and its removal is gone, which is the aim.
 */
export async function removeEveryEntry(directory: FileSystemDirectoryHandle): Promise<void> {
  const refusals: unknown[] = [];
  for await (const [name] of (directory as IterableDirectoryHandle).entries()) {
    try {
      await directory.removeEntry(name, { recursive: true });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) refusals.push(error);
    }
  }
  if (refusals.length > 0) throw refusals[0];
}

/**
 * Whether a store's directory is on the device, asked when OPFS opened and the directory did not.
 * Deletion falls back to memory only when this is false: emptying that instead of a directory the
 * browser will not open would report a deletion that did not happen. Anything but `NotFoundError` is
 * not knowing, and answers true.
 */
export async function storeDirectoryIsThere(
  root: FileSystemDirectoryHandle,
  name: string,
): Promise<boolean> {
  try {
    await root.getDirectoryHandle(name);
    return true;
  } catch (error) {
    return !(error instanceof DOMException && error.name === "NotFoundError");
  }
}
