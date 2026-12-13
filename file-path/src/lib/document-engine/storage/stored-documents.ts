// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * The two OPFS directories the document engine keeps a reader's files in, and the one question the
 * application's start asks of each before it loads the code that sweeps it.
 *
 * - `jobs/`: each job's scratch and output (`opfs-job-store.ts`).
 * - `handoffs/`: a result passed from one tool to the next (`opfs-handoff-store.ts`).
 */
export const JOBS_DIRECTORY = "jobs";
export const HANDOFFS_DIRECTORY = "handoffs";

export type StoredDocumentsDirectory = typeof JOBS_DIRECTORY | typeof HANDOFFS_DIRECTORY;

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

/**
 * Whether one store's OPFS directory may hold anything for the start-time sweep to look at
 * (`start-cleanup.ts`). `false` only where that store's sweep would remove nothing: the browser has
 * no OPFS, or the directory does not exist or has nothing in it.
 *
 * **Read-only.** It opens nothing with `create`, so a visit that never runs a tool leaves the
 * origin's storage as it found it, and it takes no lock: it removes nothing, and a job another tab
 * writes after it looks is new, so no sweep would remove it either. Never rejects: anything
 * unexpected, a `getDirectory()` that refuses included, answers `true`, and the sweep then loads
 * and runs in full.
 */
export async function mayHoldStoredDocuments(
  directory: StoredDocumentsDirectory,
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<boolean> {
  const storage = navigatorValue?.storage as
    (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
  if (typeof storage?.getDirectory !== "function") return false;
  try {
    const root = await storage.getDirectory();
    let handle: FileSystemDirectoryHandle;
    try {
      handle = await root.getDirectoryHandle(directory);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") return false;
      throw error;
    }
    const first = await (handle as IterableDirectoryHandle).entries().next();
    return !first.done;
  } catch {
    return true;
  }
}
