// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { storeDirectoryIsThere } from "./cleanup";
import { refusingDuringLocalDataDeletion } from "./deletion-guard";
import { MemoryHandoffStore } from "./memory-handoff-store";
import { OpfsHandoffStore } from "./opfs-handoff-store";
import { opfsSupportsWrites } from "./opfs-writability";
import type { HandoffStore } from "./handoff-store";
import { HANDOFFS_DIRECTORY } from "./stored-documents";

const DEFAULT_MEMORY_FALLBACK_BYTES = 32 * 1024 * 1024;

/**
 * **One memory store per page, not one per call.** A handoff is put by the sending tool and claimed
 * by the destination, each through its own call to the factory, across a client-side navigation
 * that keeps this module. With a fresh store per call the claim would look in an empty one. Its cap
 * is the one the first call asked for.
 */
let pageMemoryStore: HandoffStore | null = null;

/**
 * Empties this page's memory store, if a handoff has needed it. Deletion calls this as well as
 * clearing the store it opens: where OPFS opens and will not write, deletion opens OPFS while new
 * handoffs wait here.
 */
export async function clearMemoryHandoffs(): Promise<void> {
  await pageMemoryStore?.clearAll();
}

/** Tests only: forget this page's memory store, so the next fallback starts empty. */
export function resetMemoryHandoffStoreForTests(): void {
  pageMemoryStore = null;
}

/**
 * The handoff store to **delete from**. Same reasoning as `openJobStoreForDeletion`: removal does
 * not need `createWritable`, and gating it on writability would leave persisted handoffs behind on
 * an origin whose writes fail. The start-time sweep of expired handoffs opens this one too.
 * Rejects if OPFS opens and refuses the store's own directory while it may hold something.
 */
export async function openHandoffStoreForDeletion(
  memoryFallbackBytes = DEFAULT_MEMORY_FALLBACK_BYTES,
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<HandoffStore> {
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
        return refusingDuringLocalDataDeletion(await OpfsHandoffStore.create(root));
      } catch (error) {
        if (await storeDirectoryIsThere(root, HANDOFFS_DIRECTORY)) throw error;
      }
    }
  }
  return (pageMemoryStore ??= refusingDuringLocalDataDeletion(
    new MemoryHandoffStore(memoryFallbackBytes),
  ));
}

export async function createHandoffStore(
  memoryFallbackBytes = DEFAULT_MEMORY_FALLBACK_BYTES,
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<HandoffStore> {
  const storage = navigatorValue?.storage as
    (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
  if (typeof storage?.getDirectory === "function") {
    try {
      const root = await storage.getDirectory();
      // Same third state the job store guards against: the container opens and writing is
      // impossible. Without this check the store would find out on its first `put`.
      if (await opfsSupportsWrites(root)) {
        return refusingDuringLocalDataDeletion(await OpfsHandoffStore.create(root));
      }
    } catch {
      // Private browsing and quota/security policies may reject OPFS.
    }
  }
  return (pageMemoryStore ??= refusingDuringLocalDataDeletion(
    new MemoryHandoffStore(memoryFallbackBytes),
  ));
}
