// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { cleanupStaleSharedFiles } from "@/pwa/share-target";
import {
  HANDOFFS_DIRECTORY,
  JOBS_DIRECTORY,
  mayHoldStoredDocuments,
  type StoredDocumentsDirectory,
} from "./storage/stored-documents";

/** The job store's sweep, told how to sweep the shares (`cleanupStaleLocalDocumentData`). */
type JobSweep = (options: { cleanupShares: () => Promise<void> }) => Promise<unknown>;

export type StartCleanupDependencies = {
  /** Whether a store's directory holds anything. Injected in tests; defaults to the read-only check. */
  readonly mayHold?: (directory: StoredDocumentsDirectory) => Promise<boolean>;
  /** Sweeps PDFs shared to the installed app and never opened. Never rejects. */
  readonly sweepShares?: () => Promise<void>;
  /** Loads the job store's sweep. Injected in tests; defaults to a dynamic import. */
  readonly loadJobSweep?: () => Promise<JobSweep>;
  /** Loads the handoff store's sweep. Injected in tests; defaults to a dynamic import. */
  readonly loadHandoffSweep?: () => Promise<() => Promise<unknown>>;
};

/**
 * **What application start cleans up**, called once by the root route on every page: scratch from
 * jobs a crash, a closed tab or a reload abandoned is removed (`cleanupStaleLocalDocumentData`),
 * cross-tool handoffs nobody claimed in time are expired (`cleanupExpiredHandoffs`), and so are PDFs
 * shared to the installed app that were never opened (`cleanupStaleSharedFiles`).
 *
 * **Each store's sweep loads only when its store holds something to sweep.** Almost every visitor has
 * never run a tool here, and for them the code that opens both stores would be downloaded to remove
 * nothing. So each store's directory is asked first, read-only (`mayHoldStoredDocuments`): with
 * nothing in it, its sweep would open it and remove nothing, and is not loaded. With anything in it,
 * or any doubt, the sweep loads and runs in full.
 *
 * **The shares stay independent.** In a store of their own, they start at once and wait on
 * neither OPFS nor a chunk; the job store's sweep is handed that same run rather than starting
 * another. The two stores' checks are independent too, so a listing that stalls holds back only its
 * own store's sweep. Their chunks are not: the job sweep's module imports the handoff module
 * (`deleteAllHandoffs`), so a chunk that stalls on the way can hold back both store sweeps for that
 * start — never the shares.
 *
 * **What this costs.** A start whose sweep chunk will not load — offline in a browser with no service
 * worker, or a page still open across a new release — leaves that start's sweep to the next one.
 * Never rejects: a browser that denies storage, or a chunk that will not load, must not break
 * application start.
 */
export async function sweepLocalDocumentDataAtStart(
  dependencies: StartCleanupDependencies = {},
): Promise<void> {
  const {
    mayHold = mayHoldStoredDocuments,
    sweepShares = cleanupStaleSharedFiles,
    loadJobSweep = async () => (await import("./local-data")).cleanupStaleLocalDocumentData,
    loadHandoffSweep = async () => (await import("./handoff")).cleanupExpiredHandoffs,
  } = dependencies;
  const shares = guarded(sweepShares);
  await Promise.all([
    shares,
    whenHolding(mayHold, JOBS_DIRECTORY, async () => {
      const sweep = await loadJobSweep();
      await sweep({ cleanupShares: () => shares });
    }),
    whenHolding(mayHold, HANDOFFS_DIRECTORY, async () => {
      const sweep = await loadHandoffSweep();
      await sweep();
    }),
  ]);
}

async function whenHolding(
  mayHold: (directory: StoredDocumentsDirectory) => Promise<boolean>,
  directory: StoredDocumentsDirectory,
  sweep: () => Promise<void>,
): Promise<void> {
  await guarded(async () => {
    if (await mayHold(directory)) await sweep();
  });
}

/** Each sweep answers its own failures; this is the last guard for application start. */
async function guarded(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch {
    // The next start tries again.
  }
}
