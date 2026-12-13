// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { openJobStoreForDeletion } from "./storage/create-job-store";
import {
  cleanupStaleLocalJobs,
  deleteAllLocalDocumentData as clearStore,
  DEFAULT_RECOVERY_WINDOW_MS,
} from "./storage/cleanup";
import { deleteAllHandoffs } from "./handoff";
import { cleanupStaleSharedFiles, SHARED_CACHE_NAME, type CacheStore } from "@/pwa/share-target";
import { runWithExclusiveLocalData, type LocalJobNavigator } from "./local-job-activity";
import type { JobStore } from "./storage/job-store";

/**
 * The two things this module owns: removing incomplete jobs older than the short recovery window at
 * application start, and the visible `Delete local files` action.
 *
 * It exists outside `storage/` on purpose. Routes and components never import OPFS code directly;
 * they call a typed capability instead, and a test enforces that. The store factory is injectable so
 * tests do not monkey-patch globals.
 */

export type LocalDataStorageKind = JobStore["kind"];

export type LocalDataCleanupOutcome = {
  readonly storage: LocalDataStorageKind;
  /** Jobs whose scratch was removed. Zero is a normal result, not a failure. */
  readonly removedJobs: number;
};

export type LocalDataDeletionOutcome = {
  readonly storage: LocalDataStorageKind;
  /**
   * False when the browser has no persistent document storage, so there was nothing on disk
   * to remove. Callers must not claim persistent data was deleted in that case.
   */
  readonly clearedPersistentStorage: boolean;
};

export type LocalDataDependencies = {
  readonly createStore?: () => Promise<JobStore>;
  readonly now?: () => number;
  readonly recoveryWindowMs?: number;
  /** Clears cross-tool handoff artifacts. Injected in tests; defaults to the real capability. */
  readonly deleteHandoffs?: () => Promise<void>;
  /** Clears PDFs shared to the app and not yet opened. Injected in tests. */
  readonly deleteShares?: () => Promise<void>;
  /** Sweeps such shares past their lifetime at start. Never rejects. Injected in tests. */
  readonly cleanupShares?: () => Promise<void>;
  /**
   * The `navigator` whose Web Locks decide whether this origin is quiet enough to wipe. Injected in
   * tests so no global is patched; defaults to this tab's.
   */
  readonly navigatorValue?: LocalJobNavigator | undefined;
};

/**
 * Removes scratch from jobs abandoned by a crash, a closed tab, or a reload. Never rejects:
 * a browser that denies storage must not break application start.
 */
export async function cleanupStaleLocalDocumentData(
  dependencies: LocalDataDependencies = {},
): Promise<LocalDataCleanupOutcome | null> {
  const {
    createStore = openJobStoreForDeletion,
    now = Date.now,
    recoveryWindowMs,
    cleanupShares = cleanupStaleSharedFiles,
  } = dependencies;
  // A PDF shared from Android's share sheet whose window closed before `/open` claimed it. Its own
  // store, so it is swept whether or not the job store below can open.
  void cleanupShares();
  try {
    const store = await createStore();
    const removed = await cleanupStaleLocalJobs(
      store,
      now(),
      recoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS,
    );
    return { storage: store.kind, removedJobs: removed.length };
  } catch {
    return null;
  }
}

/**
 * Every PDF shared to the installed app and not yet claimed (`share-target.ts`). Rejects if the
 * browser refused to remove one, or refused and will not say whether one is there. Nothing to delete
 * is a success, and so is a context with no Cache Storage, or one denied it (`SecurityError`): the
 * browser gives this site no storage there to look in, as with the job files' memory fallback.
 */
export async function deleteAllSharedFiles(
  store: Pick<CacheStore, "delete" | "has"> | undefined = globalThis.caches,
): Promise<void> {
  try {
    await store?.delete(SHARED_CACHE_NAME);
  } catch (error) {
    if ((error as Error).name !== "SecurityError" && (await store?.has(SHARED_CACHE_NAME))) {
      throw error;
    }
  }
}

/**
 * `Delete local files` ran, and the browser refused to remove something. The other failure of
 * {@link deleteAllLocalDocumentData}, a refusal because the device is working, is thrown before
 * anything is deleted; this one after everything else has been, so whatever the page has open may
 * have lost its stored files.
 */
export class LocalFilesLeftBehindError extends Error {
  override readonly name = "LocalFilesLeftBehindError";
  constructor(cause: unknown) {
    super("Some local files could not be removed.", { cause });
  }
}

/**
 * Removes every job's scratch and output for this origin, every cross-tool handoff and every shared
 * file. **Each of the three is tried whatever happens to the others**, and every job and handoff is
 * tried too, so one the browser refuses to remove keeps no other on the device. If any was refused,
 * it then rejects with {@link LocalFilesLeftBehindError}, so the page does not say everything was
 * deleted when it was not. Finding nothing to delete is a success.
 *
 * Scope limits worth stating plainly, because the user-facing copy must match them:
 * - It clears persistent per-origin storage: job scratch, cross-tool handoff artifacts, and PDFs
 *   shared to the installed app from Android's share sheet that were never opened. When the browser
 *   gives this site no storage at all, as a private window may, there is nothing to look in,
 *   reflected by `clearedPersistentStorage: false`. Files kept before a reader blocked this site's
 *   storage cannot be seen from here, so they are neither removed nor reported.
 * - It cannot reach another tab's in-memory job state. That data dies with the page, and the active
 *   tool is cleared separately by its own clear action.
 * - Anything else the tools come to keep on this device must be cleared here too, or this action
 *   stops meaning what its label says.
 *
 * **It takes the origin's work lock exclusively for the length of the wipe.** What it clears is
 * per-origin, so the tab that asks is not the only tab that loses: an export running anywhere on
 * this origin is writing into the same storage. `runWithExclusiveLocalData` refuses rather than
 * deletes when any tab is working, and while it holds, every registration point in the engine
 * refuses to start new work. The guard is here, on the capability, rather than in the component
 * that offers it — a second caller must not be able to reintroduce the race by not knowing about
 * it.
 */
export async function deleteAllLocalDocumentData(
  dependencies: Pick<
    LocalDataDependencies,
    "createStore" | "deleteHandoffs" | "deleteShares" | "navigatorValue"
  > = {},
): Promise<LocalDataDeletionOutcome> {
  const {
    // Not `createJobStore`: deleting must reach OPFS data even on an origin whose writes now fail,
    // which is the case that strands documents. See `openJobStoreForDeletion`.
    createStore = openJobStoreForDeletion,
    deleteHandoffs = deleteAllHandoffs,
    deleteShares = deleteAllSharedFiles,
    navigatorValue,
  } = dependencies;
  return await runWithExclusiveLocalData(async () => {
    const clearJobs = async () => {
      const store = await createStore();
      await clearStore(store);
      return store.kind;
    };
    const [jobs, ...others] = await Promise.allSettled([
      clearJobs(),
      deleteHandoffs(),
      deleteShares(),
    ]);
    if (jobs.status === "rejected") throw new LocalFilesLeftBehindError(jobs.reason);
    for (const other of others) {
      if (other.status === "rejected") throw new LocalFilesLeftBehindError(other.reason);
    }
    return { storage: jobs.value, clearedPersistentStorage: jobs.value === "opfs" };
  }, navigatorValue);
}
