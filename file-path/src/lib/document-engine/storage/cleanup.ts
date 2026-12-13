// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { JobStore } from "./job-store";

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
