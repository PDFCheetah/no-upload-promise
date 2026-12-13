// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { storeDirectoryIsThere } from "./cleanup";
import { refusingDuringLocalDataDeletion } from "./deletion-guard";
import { MemoryJobStore } from "./memory-job-store";
import { OpfsJobStore } from "./opfs-job-store";
import { openWritableOpfsRoot } from "./opfs-writability";
import type { JobStore } from "./job-store";
import { JOBS_DIRECTORY } from "./stored-documents";

const DEFAULT_MEMORY_FALLBACK_BYTES = 48 * 1024 * 1024;

/**
 * The store to **delete from**, which is not always the store to write to.
 *
 * Deletion needs to enumerate and remove; neither needs `createWritable`. Gating it on writability
 * strands data in the one case that matters most: an origin holding real documents whose writes now
 * fail, most obviously at quota. `deleteAllLocalDocumentData` would take the memory fallback, clear
 * an empty store, and report `clearedPersistentStorage: false` while the bytes stayed on disk. On a
 * product whose promise is that deleting local files removes them, that is the worst possible
 * direction for a bug about storage to point.
 *
 * So this keeps the wider predicate: if OPFS opens at all, delete from it.
 * Rejects if OPFS opens and refuses the store's own directory while it may hold something
 * (`storeDirectoryIsThere`).
 */
export async function openJobStoreForDeletion(
  memoryFallbackBytes = DEFAULT_MEMORY_FALLBACK_BYTES,
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<JobStore> {
  const storage = navigatorValue?.storage as
    (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
  if (typeof storage?.getDirectory === "function") {
    let root: FileSystemDirectoryHandle | undefined;
    try {
      root = await storage.getDirectory();
    } catch {
      // Private browsing and quota/security policies may reject OPFS outright.
    }
    if (root) {
      try {
        return refusingDuringLocalDataDeletion(await OpfsJobStore.create(root));
      } catch (error) {
        if (await storeDirectoryIsThere(root, JOBS_DIRECTORY)) throw error;
      }
    }
  }
  return refusingDuringLocalDataDeletion(new MemoryJobStore(memoryFallbackBytes));
}

export async function createJobStore(
  memoryFallbackBytes = DEFAULT_MEMORY_FALLBACK_BYTES,
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<JobStore> {
  const root = await openWritableOpfsRoot(navigatorValue);
  if (root) {
    try {
      return refusingDuringLocalDataDeletion(await OpfsJobStore.create(root));
    } catch {
      // Private browsing and quota/security policies may reject OPFS.
    }
  }
  return refusingDuringLocalDataDeletion(new MemoryJobStore(memoryFallbackBytes));
}
