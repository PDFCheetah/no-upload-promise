// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { JobId } from "../contracts";
import { DocumentEngineError } from "../errors";
import { openOpfsWritable, type OpfsWritable } from "./opfs-writable";
import {
  JOB_MANIFEST_FILENAME,
  type JobStore,
  type JobStoreEntry,
  type PersistedJobManifest,
  type StorageEntryHandle,
  type StorageEntryRole,
} from "./job-store";
import { JOBS_DIRECTORY } from "./stored-documents";

const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DocumentEngineError("cancelled");
}

async function readFileBytes(file: File, signal?: AbortSignal): Promise<Uint8Array> {
  if (!signal) return new Uint8Array(await file.arrayBuffer());
  throwIfAborted(signal);
  const reader = file.stream().getReader();
  const bytes = new Uint8Array(file.size);
  let offset = 0;
  const cancelRead = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancelRead, { once: true });
  try {
    while (true) {
      const chunk = await reader.read();
      throwIfAborted(signal);
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > bytes.byteLength) {
        throw new DocumentEngineError("storage-unavailable");
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", cancelRead);
    if (signal.aborted) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (offset !== bytes.byteLength) throw new DocumentEngineError("storage-unavailable");
  return bytes;
}

export class OpfsJobStore implements JobStore {
  readonly kind = "opfs" as const;
  readonly #jobs: FileSystemDirectoryHandle;
  readonly #idFactory: () => string;
  readonly #mutations = new Map<JobId, Promise<unknown>>();

  private constructor(jobs: FileSystemDirectoryHandle, idFactory: () => string) {
    this.#jobs = jobs;
    this.#idFactory = idFactory;
  }

  static async create(
    root: FileSystemDirectoryHandle,
    idFactory: () => string = () => crypto.randomUUID(),
  ): Promise<OpfsJobStore> {
    const jobs = await root.getDirectoryHandle(JOBS_DIRECTORY, { create: true });
    return new OpfsJobStore(jobs, idFactory);
  }

  /**
   * **A sibling tab's sweep can remove the directory before its manifest exists.** Until the
   * manifest is created the directory is empty, which is what a job that never got one leaves, and
   * another tab's start may sweep it then (`cleanupExpired`). Creating the manifest in a removed
   * directory fails, and with the directory gone that is a fact about the other tab rather than
   * about this browser, so it earns one more attempt. Gone is asked of the directory, not read from
   * the error, whose name for a removed parent need not be the same in every engine; the write
   * probe (`opfs-writability.ts`) answers the same race from the error's name.
   */
  async begin(jobId: JobId, createdAt = Date.now()): Promise<void> {
    this.#assertOpaqueName(jobId);
    for (let attempt = 0; ; attempt += 1) {
      const directory = await this.#jobs.getDirectoryHandle(jobId, { create: true });
      if (await this.#tryReadManifest(directory)) return;
      try {
        await this.#writeManifest(directory, {
          schemaVersion: 1,
          jobId,
          createdAt,
          entries: [],
        });
        return;
      } catch (error) {
        if (attempt > 0 || (await this.#jobDirectoryIsThere(jobId))) throw error;
      }
    }
  }

  async write(
    jobId: JobId,
    role: StorageEntryRole,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<JobStoreEntry> {
    throwIfAborted(signal);
    return await this.#mutate(jobId, async () => {
      throwIfAborted(signal);
      const directory = await this.#jobDirectory(jobId);
      const manifest = await this.#readManifest(directory);
      const handle = this.#idFactory() as StorageEntryHandle;
      const filename = `${this.#idFactory()}.bin`;
      this.#assertOpaqueName(handle);
      this.#assertOpaqueName(filename.replace(/\.bin$/, ""));
      if (manifest.entries.some((entry) => entry.handle === handle)) {
        throw new DocumentEngineError("invalid-request");
      }
      const fileHandle = await directory.getFileHandle(filename, { create: true });
      let writable: OpfsWritable | null = null;
      const abortWrite = () => {
        void writable?.abort().catch(() => undefined);
      };
      signal?.addEventListener("abort", abortWrite, { once: true });

      try {
        writable = await openOpfsWritable(fileHandle);
        if (signal?.aborted) {
          await writable.abort().catch(() => undefined);
          throw new DocumentEngineError("cancelled");
        }
        await writable.write(new Blob([new Uint8Array(bytes)]));
        throwIfAborted(signal);
        await writable.close();
        const entry = { handle, role, bytes: bytes.byteLength, filename };
        await this.#writeManifest(directory, {
          ...manifest,
          entries: [...manifest.entries, entry],
        });
        return { handle, role, bytes: bytes.byteLength };
      } catch (error) {
        await writable?.abort().catch(() => undefined);
        await directory.removeEntry(filename).catch(() => undefined);
        if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          throw new DocumentEngineError("cancelled");
        }
        if (error instanceof DocumentEngineError) throw error;
        if (error instanceof DOMException && error.name === "QuotaExceededError") {
          throw new DocumentEngineError("storage-quota");
        }
        throw new DocumentEngineError("storage-unavailable", undefined, { cause: error });
      } finally {
        signal?.removeEventListener("abort", abortWrite);
      }
    });
  }

  async read(jobId: JobId, handle: StorageEntryHandle, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    const directory = await this.#jobDirectory(jobId);
    throwIfAborted(signal);
    // In turn with this job's rewrites: `openOpfsWritable`'s second route cannot replace a manifest
    // atomically, so one read during a rewrite can find it locked or part written.
    const manifest = await this.#mutate(jobId, () => this.#readManifest(directory));
    const entry = manifest.entries.find((candidate) => candidate.handle === handle);
    if (!entry) throw new DocumentEngineError("storage-unavailable");
    const file = await (await directory.getFileHandle(entry.filename)).getFile();
    return await readFileBytes(file, signal);
  }

  async delete(jobId: JobId, handle: StorageEntryHandle): Promise<void> {
    await this.#mutate(jobId, async () => {
      const directory = await this.#jobDirectory(jobId);
      const manifest = await this.#readManifest(directory);
      const entry = manifest.entries.find((candidate) => candidate.handle === handle);
      if (!entry) return;
      await directory.removeEntry(entry.filename).catch(() => undefined);
      await this.#writeManifest(directory, {
        ...manifest,
        entries: manifest.entries.filter((candidate) => candidate.handle !== handle),
      });
    });
  }

  async clearRoles(
    jobId: JobId,
    roles: readonly StorageEntryRole[],
  ): Promise<StorageEntryHandle[]> {
    // Inside `#mutate` like every other write: the manifest is rewritten, and a concurrent write
    // interleaving with this one would lose whichever update landed first.
    return await this.#mutate(jobId, async () => {
      const directory = await this.#jobDirectory(jobId);
      const manifest = await this.#readManifest(directory);
      const doomed = manifest.entries.filter((entry) => roles.includes(entry.role));
      if (doomed.length === 0) return [];
      for (const entry of doomed) {
        // Best effort per file: a manifest that still lists a file which is already gone is worse
        // than a removal that failed, because the next read would resolve it and get nothing.
        await directory.removeEntry(entry.filename).catch(() => undefined);
      }
      await this.#writeManifest(directory, {
        ...manifest,
        entries: manifest.entries.filter((entry) => !roles.includes(entry.role)),
      });
      return doomed.map((entry) => entry.handle);
    });
  }

  async clearJob(jobId: JobId): Promise<void> {
    this.#assertOpaqueName(jobId);
    await this.#mutate(jobId, async () => {
      await this.#jobs.removeEntry(jobId, { recursive: true }).catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
      });
    });
  }

  async cleanupExpired(now: number, recoveryWindowMs: number): Promise<JobId[]> {
    const removed: JobId[] = [];
    for await (const [name, handle] of (this.#jobs as IterableDirectoryHandle).entries()) {
      if (handle.kind !== "directory") continue;
      const jobId = name as JobId;
      const directory = handle as FileSystemDirectoryHandle;
      if (await this.#isLive(directory, now, recoveryWindowMs)) continue;
      // An empty directory is a job with no manifest, and it may be `begin` in another tab, between
      // creating the directory and the manifest. A removal that is not recursive takes it only while
      // it is empty, checked and removed by the browser in one step. Once the manifest exists it is
      // refused, and the job is judged again on what is there now; a recursive removal on the first
      // judgement would have taken the new manifest with it.
      if (await this.#removeIfEmpty(name)) {
        removed.push(jobId);
        continue;
      }
      if (await this.#isLive(directory, now, recoveryWindowMs)) continue;
      try {
        await this.#jobs.removeEntry(name, { recursive: true });
        removed.push(jobId);
      } catch (error) {
        // A file in it is open in another tab's writer, so it is not stale. One held job must not
        // stop the sweep of the rest. Chromium's name for that, and WebKit's for a held handle; and
        // a sibling tab's sweep that removed it first, which leaves nothing for this one to do.
        if (!(
          error instanceof DOMException &&
          (error.name === "NoModificationAllowedError" ||
            error.name === "InvalidStateError" ||
            error.name === "NotFoundError")
        )) {
          throw error;
        }
      }
    }
    return removed;
  }

  /** Inside its recovery window by its manifest, or with a manifest still being written. */
  async #isLive(
    directory: FileSystemDirectoryHandle,
    now: number,
    recoveryWindowMs: number,
  ): Promise<boolean> {
    const manifest = await this.#tryReadManifest(directory);
    return manifest
      ? now - manifest.createdAt <= recoveryWindowMs
      : await this.#manifestIsBeingWritten(directory, now, recoveryWindowMs);
  }

  /** Removes the job directory `name` if nothing is in it. Any refusal answers false. */
  async #removeIfEmpty(name: string): Promise<boolean> {
    try {
      await this.#jobs.removeEntry(name);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether the job's directory is there. Anything but `NotFoundError` is not knowing: yes. */
  async #jobDirectoryIsThere(jobId: JobId): Promise<boolean> {
    try {
      await this.#jobs.getDirectoryHandle(jobId);
      return true;
    } catch (error) {
      return !(error instanceof DOMException && error.name === "NotFoundError");
    }
  }

  async clearAll(): Promise<void> {
    for await (const [name] of (this.#jobs as IterableDirectoryHandle).entries()) {
      await this.#jobs.removeEntry(name, { recursive: true });
    }
  }

  async #jobDirectory(jobId: JobId): Promise<FileSystemDirectoryHandle> {
    this.#assertOpaqueName(jobId);
    try {
      return await this.#jobs.getDirectoryHandle(jobId);
    } catch (error) {
      throw new DocumentEngineError("storage-unavailable", undefined, { cause: error });
    }
  }

  /**
   * Whether a manifest that will not read belongs to a job still alive in another tab.
   *
   * A sweep runs on any page load that finds a job stored (`start-cleanup.ts`) and takes no lock,
   * and `openOpfsWritable`'s second route cannot replace a manifest atomically. So "will not parse"
   * alone no longer means dead: a live job's manifest reads that way for a moment on each rewrite,
   * and removing the job would lose the reader's work. Locked, or touched inside the window, it is
   * left for a later sweep; one that stays broken still goes. No manifest at all is a job that never
   * got one, as it always was.
   */
  async #manifestIsBeingWritten(
    directory: FileSystemDirectoryHandle,
    now: number,
    recoveryWindowMs: number,
  ): Promise<boolean> {
    let handle: FileSystemFileHandle;
    try {
      handle = await directory.getFileHandle(JOB_MANIFEST_FILENAME);
    } catch {
      return false;
    }
    try {
      return now - (await handle.getFile()).lastModified <= recoveryWindowMs;
    } catch {
      return true;
    }
  }

  async #readManifest(directory: FileSystemDirectoryHandle): Promise<PersistedJobManifest> {
    const manifest = await this.#tryReadManifest(directory);
    if (!manifest) throw new DocumentEngineError("storage-unavailable");
    return manifest;
  }

  async #tryReadManifest(
    directory: FileSystemDirectoryHandle,
  ): Promise<PersistedJobManifest | null> {
    try {
      const file = await (await directory.getFileHandle(JOB_MANIFEST_FILENAME)).getFile();
      const parsed = JSON.parse(await file.text()) as Partial<PersistedJobManifest>;
      if (
        parsed.schemaVersion !== 1 ||
        typeof parsed.jobId !== "string" ||
        typeof parsed.createdAt !== "number" ||
        !Array.isArray(parsed.entries) ||
        !parsed.entries.every((entry) => this.#isSafeManifestEntry(entry))
      ) {
        return null;
      }
      return parsed as PersistedJobManifest;
    } catch {
      return null;
    }
  }

  async #writeManifest(
    directory: FileSystemDirectoryHandle,
    manifest: PersistedJobManifest,
  ): Promise<void> {
    const handle = await directory.getFileHandle(JOB_MANIFEST_FILENAME, { create: true });
    const writable = await openOpfsWritable(handle);
    await writable.write(JSON.stringify(manifest));
    await writable.close();
  }

  #assertOpaqueName(name: string): void {
    if (!JOB_ID_PATTERN.test(name)) throw new DocumentEngineError("invalid-request");
  }

  #isSafeManifestEntry(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const entry = value as Record<string, unknown>;
    return (
      typeof entry.handle === "string" &&
      JOB_ID_PATTERN.test(entry.handle) &&
      ["source", "preview", "intermediate", "output"].includes(String(entry.role)) &&
      Number.isSafeInteger(entry.bytes) &&
      Number(entry.bytes) >= 0 &&
      typeof entry.filename === "string" &&
      /^[a-zA-Z0-9_-]+\.bin$/.test(entry.filename)
    );
  }

  async #mutate<Result>(jobId: JobId, action: () => Promise<Result>): Promise<Result> {
    const previous = this.#mutations.get(jobId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(action);
    this.#mutations.set(jobId, current);
    try {
      return await current;
    } finally {
      if (this.#mutations.get(jobId) === current) this.#mutations.delete(jobId);
    }
  }
}
