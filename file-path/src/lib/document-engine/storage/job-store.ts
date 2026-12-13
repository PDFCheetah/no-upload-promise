// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { JobId } from "../contracts";

export type StorageEntryRole = "source" | "preview" | "intermediate" | "output";
export type StorageEntryHandle = string & { readonly __brand: "StorageEntryHandle" };

export type JobStoreEntry = {
  handle: StorageEntryHandle;
  role: StorageEntryRole;
  bytes: number;
};

export type JobStore = {
  readonly kind: "opfs" | "memory";
  begin(jobId: JobId, createdAt?: number): Promise<void>;
  write(
    jobId: JobId,
    role: StorageEntryRole,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<JobStoreEntry>;
  read(jobId: JobId, handle: StorageEntryHandle, signal?: AbortSignal): Promise<Uint8Array>;
  delete(jobId: JobId, handle: StorageEntryHandle): Promise<void>;
  clearJob(jobId: JobId): Promise<void>;
  /**
   * Delete every entry of this job holding one of `roles`, leaving the rest.
   *
   * The reader's own documents arrive as `source`, are rendered into `preview` and worked through
   * `intermediate`, and none of the three is needed once an `output` exists and has been validated.
   * So they are removed then, rather than kept until the recovery window expires or, if the tab is
   * closed first, until the next visit.
   *
   * Role-scoped rather than `clearJob`, because `output` is exactly what the reader is about to
   * download: purging the whole job on success would delete the result before they had it.
   *
   * Returns the handles it removed, so a caller can assert rather than assume.
   */
  clearRoles(jobId: JobId, roles: readonly StorageEntryRole[]): Promise<StorageEntryHandle[]>;
  cleanupExpired(now: number, recoveryWindowMs: number): Promise<JobId[]>;
  clearAll(): Promise<void>;
};

export type PersistedJobManifest = {
  schemaVersion: 1;
  jobId: JobId;
  createdAt: number;
  entries: Array<JobStoreEntry & { filename: string }>;
};

export const JOB_MANIFEST_FILENAME = "manifest.json";
