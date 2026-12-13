// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { openOpfsWritable } from "./opfs-writable";

/**
 * Whether this browser's OPFS can actually be written to, asked by writing to it.
 *
 * **The third state.** Choosing OPFS on two conditions — `navigator.storage.getDirectory` is a
 * function, and opening the container directory resolves — and falling back to a memory store
 * otherwise describes two worlds: OPFS available, and OPFS refused at the door (private browsing,
 * quota and security policies). Real iOS Safari is a third: **the door opens and the writing does
 * not.**
 *
 * Measured in the iOS Simulator, opening the directories and then writing through `createWritable`:
 *
 * | | iOS 18.6 | iOS 26.0 |
 * | --- | --- | --- |
 * | `getDirectory()` resolves | yes | yes |
 * | container + job directory open | yes | yes |
 * | `FileSystemFileHandle.createWritable` | **undefined** | function |
 * | write a byte and read it back | **TypeError** | ok |
 *
 * So before iOS 26 those two conditions pass and the first write then throws, when the choice has
 * already been made and the `MemoryJobStore` that exists for exactly this situation can no longer
 * take over.
 *
 * **The same Safari can write another way**, through a worker's `createSyncAccessHandle`, and
 * `openOpfsWritable` goes that way where `createWritable` is missing (`opfs-writable.ts`), so a
 * generation before 26 reaches the OPFS store too. The probe writes rather than checks, through that
 * function, so a browser where the worker route fails as well still falls back to memory. What is
 * left for the memory store is private windows and quota policies.
 *
 * **An automated WebKit can hide this.** Playwright's WebKit build fails one step *earlier* —
 * `getDirectory()` itself rejects there with `UnknownError` — so the fallback fires and everything
 * looks fine. Only a real Safari can tell them apart.
 *
 * **Why this probes by writing rather than by checking for the method.** Reading `typeof
 * handle.createWritable === "function"` would catch the case above, but it is the same shape of
 * reasoning that misses it: a capability asserted from a property rather than from behaviour.
 * `navigator.storage.getDirectory` can be a function and still reject when it is called. A probe that
 * writes cannot be wrong about whether writing works.
 */

/** Where the probe writes. Dot-prefixed and named for what it is, so nobody mistakes it for data. */
const PROBE_DIRECTORY = ".pdfcheetah-write-probe";

/**
 * Memoised for the lifetime of the page.
 *
 * A browser does not grow or lose the ability to write between two calls in one session, and stores
 * are created per preview session and per job. Probing each time would put a file create, a write
 * and a delete in front of every one. Probing once puts a single zero byte on the device per page
 * load, and removes it again.
 */
let probe: Promise<boolean> | null = null;

/**
 * Discard the memoised answer. Tests only — production has no reason to ask twice.
 */
export function resetOpfsWritabilityProbe(): void {
  probe = null;
}

/**
 * True when a file created under `root` can be written and closed.
 *
 * Never throws: every failure is an answer of `false`, because every failure means the same thing to
 * the caller — do not choose OPFS. The probe is removed in a `finally`, so a browser that fails
 * halfway does not leave it behind, and it holds one zero byte and never any document data.
 *
 * **Each page probes its own file, and the directory is removed only once it is empty**. The drop
 * zone asks on mount, so a browser restoring several tool tabs probes from all of them at once.
 * With one shared file name, one tab's recursive removal could delete the file another was still
 * writing, and that tab would memoise `false` and hold its jobs in memory until reloaded. A sibling
 * can still remove the directory while it is momentarily empty, between this page opening it and
 * creating its file; that surfaces as `NotFoundError`, which is a fact about the other tab rather
 * than about this browser, so it earns one more attempt.
 */
export async function opfsSupportsWrites(root: FileSystemDirectoryHandle): Promise<boolean> {
  probe ??= (async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await probeOnce(root);
      if (outcome !== "directory-removed") return outcome === "writable";
    }
    return false;
  })();
  return await probe;
}

async function probeOnce(
  root: FileSystemDirectoryHandle,
): Promise<"writable" | "unwritable" | "directory-removed"> {
  const name = `probe-${Math.random().toString(36).slice(2)}`;
  let directory: FileSystemDirectoryHandle | null = null;
  try {
    directory = await root.getDirectoryHandle(PROBE_DIRECTORY, { create: true });
    const file = await directory.getFileHandle(name, { create: true });
    const writable = await openOpfsWritable(file);
    await writable.write(new Uint8Array(1));
    await writable.close();
    // Read back, because the stores will: a write that claimed success and left nothing would send
    // every job to a store that cannot hold it.
    return (await file.getFile()).size === 1 ? "writable" : "unwritable";
  } catch (error) {
    return error instanceof DOMException && error.name === "NotFoundError"
      ? "directory-removed"
      : "unwritable";
  } finally {
    await directory?.removeEntry(name).catch(() => undefined);
    // Not recursive: a sibling tab's probe may still be in it, and then this refuses harmlessly.
    await root.removeEntry(PROBE_DIRECTORY).catch(() => undefined);
  }
}

/**
 * The OPFS root a job store would write to, or `null` when this browser's jobs are held in memory.
 *
 * `createJobStore` chooses by this, and so does anything that has to **say** which of the two a
 * reader's jobs will get, such as the file-size limit a drop zone shows. One predicate, so the
 * figure a reader is told cannot come from a different answer than the store their file is then put
 * in.
 */
export async function openWritableOpfsRoot(
  navigatorValue: Navigator | undefined,
): Promise<FileSystemDirectoryHandle | null> {
  const storage = navigatorValue?.storage as
    (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
  if (typeof storage?.getDirectory !== "function") return null;
  try {
    const root = await storage.getDirectory();
    // Opening the directory is not permission to write to it: see the measurement at the top of
    // this file.
    return (await opfsSupportsWrites(root)) ? root : null;
  } catch {
    // Private browsing and quota/security policies may reject OPFS.
    return null;
  }
}

/**
 * Whether `createJobStore` would hand this browser the memory store, asked without creating one —
 * by the same predicate, short of `OpfsJobStore.create` itself failing after the probe passed.
 *
 * Never throws. The answer is memoised underneath by `opfsSupportsWrites`, so asking costs one
 * zero-byte probe per page load, which the first job store on the page would have written anyway.
 */
export async function jobStoreFallsBackToMemory(
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<boolean> {
  return (await openWritableOpfsRoot(navigatorValue)) === null;
}
