// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { DocumentEngineError } from "../errors";
import type { JobId } from "../contracts";
import type { JobStore, JobStoreEntry, StorageEntryHandle, StorageEntryRole } from "./job-store";

// `role` is kept, not discarded: `clearRoles` reads it back.
type MemoryEntry = { role: StorageEntryRole; bytes: Uint8Array };
type MemoryJob = { createdAt: number; entries: Map<StorageEntryHandle, MemoryEntry> };

export class MemoryJobStore implements JobStore {
  readonly kind = "memory" as const;
  readonly #jobs = new Map<JobId, MemoryJob>();
  readonly #maxBytes: number;
  readonly #idFactory: () => string;
  #usedBytes = 0;

  constructor(maxBytes: number, idFactory: () => string = () => crypto.randomUUID()) {
    this.#maxBytes = maxBytes;
    this.#idFactory = idFactory;
  }

  async begin(jobId: JobId, createdAt = Date.now()): Promise<void> {
    if (!this.#jobs.has(jobId)) this.#jobs.set(jobId, { createdAt, entries: new Map() });
  }

  async write(
    jobId: JobId,
    role: StorageEntryRole,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<JobStoreEntry> {
    if (signal?.aborted) throw new DocumentEngineError("cancelled");
    const job = this.#jobs.get(jobId);
    if (!job) throw new DocumentEngineError("storage-unavailable");
    if (this.#usedBytes + bytes.byteLength > this.#maxBytes) {
      throw new DocumentEngineError("storage-quota");
    }
    const handle = this.#idFactory() as StorageEntryHandle;
    if (job.entries.has(handle)) throw new DocumentEngineError("invalid-request");
    const copy = new Uint8Array(bytes);
    if (signal?.aborted) throw new DocumentEngineError("cancelled");
    job.entries.set(handle, { role, bytes: copy });
    this.#usedBytes += copy.byteLength;
    return { handle, role, bytes: copy.byteLength };
  }

  async read(jobId: JobId, handle: StorageEntryHandle, signal?: AbortSignal): Promise<Uint8Array> {
    if (signal?.aborted) throw new DocumentEngineError("cancelled");
    const entry = this.#jobs.get(jobId)?.entries.get(handle);
    if (!entry) throw new DocumentEngineError("storage-unavailable");
    const copy = new Uint8Array(entry.bytes);
    if (signal?.aborted) throw new DocumentEngineError("cancelled");
    return copy;
  }

  async delete(jobId: JobId, handle: StorageEntryHandle): Promise<void> {
    const job = this.#jobs.get(jobId);
    const entry = job?.entries.get(handle);
    if (!job || !entry) return;
    job.entries.delete(handle);
    this.#usedBytes -= entry.bytes.byteLength;
  }

  async clearRoles(
    jobId: JobId,
    roles: readonly StorageEntryRole[],
  ): Promise<StorageEntryHandle[]> {
    const job = this.#jobs.get(jobId);
    if (!job) return [];
    const removed: StorageEntryHandle[] = [];
    for (const [handle, entry] of [...job.entries]) {
      if (!roles.includes(entry.role)) continue;
      job.entries.delete(handle);
      this.#usedBytes -= entry.bytes.byteLength;
      removed.push(handle);
    }
    return removed;
  }

  async clearJob(jobId: JobId): Promise<void> {
    const job = this.#jobs.get(jobId);
    if (!job) return;
    for (const entry of job.entries.values()) this.#usedBytes -= entry.bytes.byteLength;
    this.#jobs.delete(jobId);
  }

  async cleanupExpired(now: number, recoveryWindowMs: number): Promise<JobId[]> {
    const removed: JobId[] = [];
    for (const [jobId, job] of this.#jobs) {
      if (now - job.createdAt > recoveryWindowMs) {
        await this.clearJob(jobId);
        removed.push(jobId);
      }
    }
    return removed;
  }

  async clearAll(): Promise<void> {
    this.#jobs.clear();
    this.#usedBytes = 0;
  }
}
