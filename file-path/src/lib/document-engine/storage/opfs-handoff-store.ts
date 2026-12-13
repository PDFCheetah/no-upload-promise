// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { DocumentEngineError } from "../errors";
import { removeEveryEntry } from "./cleanup";
import { openOpfsWritable } from "./opfs-writable";
import {
  HANDOFF_ID_PATTERN,
  HANDOFF_MANIFEST_FILENAME,
  isSafeHandoffManifest,
  type HandoffId,
  type HandoffInput,
  type HandoffRecord,
  type HandoffStore,
  type PersistedHandoffManifest,
} from "./handoff-store";
import { HANDOFFS_DIRECTORY } from "./stored-documents";

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

/**
 * OPFS-backed handoff store. Directory layout mirrors the job store: `/handoffs/<opaque-id>/`
 * holding a validated manifest and an opaque `<opaque>.bin` blob. No document-derived value is
 * ever used as a path segment.
 */
export class OpfsHandoffStore implements HandoffStore {
  readonly kind = "opfs" as const;
  readonly #handoffs: FileSystemDirectoryHandle;
  readonly #idFactory: () => string;
  #chain: Promise<unknown> = Promise.resolve();

  private constructor(handoffs: FileSystemDirectoryHandle, idFactory: () => string) {
    this.#handoffs = handoffs;
    this.#idFactory = idFactory;
  }

  static async create(
    root: FileSystemDirectoryHandle,
    idFactory: () => string = () => crypto.randomUUID(),
  ): Promise<OpfsHandoffStore> {
    const handoffs = await root.getDirectoryHandle(HANDOFFS_DIRECTORY, { create: true });
    return new OpfsHandoffStore(handoffs, idFactory);
  }

  async put(input: HandoffInput, createdAt = Date.now()): Promise<HandoffId> {
    return await this.#serialize(async () => {
      const handoffId = this.#idFactory() as HandoffId;
      const blobFilename = `${this.#idFactory()}.bin`;
      this.#assertOpaqueName(handoffId);
      this.#assertOpaqueName(blobFilename.replace(/\.bin$/, ""));

      try {
        const { directory, fileHandle } = await this.#createEntry(handoffId, blobFilename);
        const writable = await openOpfsWritable(fileHandle);
        // The Blob is written as it is: the browser streams it to disk, so no copy of the PDF is
        // made in the JavaScript heap on the way in.
        await writable.write(input.blob);
        await writable.close();
        const manifest: PersistedHandoffManifest = {
          schemaVersion: 1,
          handoffId,
          createdAt,
          filename: input.filename,
          mimeType: input.mimeType,
          bytes: input.blob.size,
          blobFilename,
        };
        await this.#writeManifest(directory, manifest);
        return handoffId;
      } catch (error) {
        await this.#handoffs.removeEntry(handoffId, { recursive: true }).catch(() => undefined);
        if (error instanceof DOMException && error.name === "QuotaExceededError") {
          throw new DocumentEngineError("storage-quota");
        }
        throw new DocumentEngineError("storage-unavailable", undefined, { cause: error });
      }
    });
  }

  /**
   * A new handoff's directory, and its blob's file in it. Until the file exists the directory is
   * empty, which is what a handoff abandoned before its blob leaves, and another tab's start may
   * sweep it then (`cleanupExpired`). Creating the file in a removed directory fails, and with the
   * directory gone that is the other tab rather than this browser, so it earns one more attempt, as
   * `OpfsJobStore.begin` does.
   */
  async #createEntry(
    handoffId: HandoffId,
    blobFilename: string,
  ): Promise<{ directory: FileSystemDirectoryHandle; fileHandle: FileSystemFileHandle }> {
    for (let attempt = 0; ; attempt += 1) {
      const directory = await this.#handoffs.getDirectoryHandle(handoffId, { create: true });
      try {
        return {
          directory,
          fileHandle: await directory.getFileHandle(blobFilename, { create: true }),
        };
      } catch (error) {
        if (attempt > 0 || (await this.#entryIsThere(handoffId))) throw error;
      }
    }
  }

  /** Whether a handoff's directory is there. Anything but `NotFoundError` is not knowing: yes. */
  async #entryIsThere(handoffId: HandoffId): Promise<boolean> {
    try {
      await this.#handoffs.getDirectoryHandle(handoffId);
      return true;
    } catch (error) {
      return !(error instanceof DOMException && error.name === "NotFoundError");
    }
  }

  async claim(handoffId: HandoffId): Promise<HandoffRecord | null> {
    if (!HANDOFF_ID_PATTERN.test(handoffId)) return null;
    return await this.#serialize(async () => {
      let directory: FileSystemDirectoryHandle;
      try {
        directory = await this.#handoffs.getDirectoryHandle(handoffId);
      } catch {
        return null;
      }
      const manifest = await this.#tryReadManifest(directory);
      if (!manifest) {
        // Unreadable or tampered record: remove it and serve nothing.
        await this.#handoffs.removeEntry(handoffId, { recursive: true }).catch(() => undefined);
        return null;
      }

      let blob: Blob;
      try {
        const file = await (await directory.getFileHandle(manifest.blobFilename)).getFile();
        // The one copy a claim needs. `getFile()` is a snapshot backed by the entry removed below,
        // and a snapshot of a removed entry can no longer be read, so the bytes are read out first.
        // The Blob built from it is the destination's copy; the buffer is dropped on return.
        blob = new Blob([await file.arrayBuffer()], { type: manifest.mimeType });
      } catch {
        await this.#handoffs.removeEntry(handoffId, { recursive: true }).catch(() => undefined);
        return null;
      }

      // Remove before returning so this id cannot be claimed twice. If removal fails, serve
      // nothing rather than risk a second claim reading the same artifact.
      try {
        await this.#handoffs.removeEntry(handoffId, { recursive: true });
      } catch {
        return null;
      }

      return {
        handoffId,
        createdAt: manifest.createdAt,
        filename: manifest.filename,
        mimeType: manifest.mimeType,
        blob,
      };
    });
  }

  async discard(handoffId: HandoffId): Promise<void> {
    if (!HANDOFF_ID_PATTERN.test(handoffId)) return;
    await this.#serialize(async () => {
      await this.#handoffs.removeEntry(handoffId, { recursive: true }).catch(() => undefined);
    });
  }

  async touch(handoffId: HandoffId, now = Date.now()): Promise<void> {
    if (!HANDOFF_ID_PATTERN.test(handoffId)) return;
    await this.#serialize(async () => {
      try {
        const directory = await this.#handoffs.getDirectoryHandle(handoffId);
        const manifest = await this.#tryReadManifest(directory);
        if (manifest) await this.#writeManifest(directory, { ...manifest, createdAt: now });
      } catch {
        // Claimed or swept meanwhile: there is nothing left to keep.
      }
    });
  }

  async cleanupExpired(now: number, ttlMs: number): Promise<HandoffId[]> {
    return await this.#serialize(async () => {
      const removed: HandoffId[] = [];
      for await (const [name, handle] of (this.#handoffs as IterableDirectoryHandle).entries()) {
        if (handle.kind !== "directory") continue;
        const directory = handle as FileSystemDirectoryHandle;
        if (!(await this.#isExpired(directory, now, ttlMs))) continue;
        // An empty directory may be `put` in another tab, before its blob's file exists. Taken only
        // while still empty, by a removal that is not recursive, and judged again when refused, as
        // `OpfsJobStore.cleanupExpired` does for a job being begun.
        if (await this.#removeIfEmpty(name)) {
          removed.push(name as HandoffId);
          continue;
        }
        if (!(await this.#isExpired(directory, now, ttlMs))) continue;
        await this.#handoffs.removeEntry(name, { recursive: true }).catch(() => undefined);
        removed.push(name as HandoffId);
      }
      return removed;
    });
  }

  /** Past the ttl by its manifest, or with no manifest and nothing in it being written. */
  async #isExpired(
    directory: FileSystemDirectoryHandle,
    now: number,
    ttlMs: number,
  ): Promise<boolean> {
    const manifest = await this.#tryReadManifest(directory);
    return manifest
      ? now - manifest.createdAt > ttlMs
      : !(await this.#isBeingWritten(directory, now, ttlMs));
  }

  /** Removes the handoff directory `name` if nothing is in it. Any refusal answers false. */
  async #removeIfEmpty(name: string): Promise<boolean> {
    try {
      await this.#handoffs.removeEntry(name);
      return true;
    } catch {
      return false;
    }
  }

  async clearAll(): Promise<void> {
    await this.#serialize(async () => await removeEveryEntry(this.#handoffs));
  }

  async #writeManifest(
    directory: FileSystemDirectoryHandle,
    manifest: PersistedHandoffManifest,
  ): Promise<void> {
    const handle = await directory.getFileHandle(HANDOFF_MANIFEST_FILENAME, { create: true });
    const writable = await openOpfsWritable(handle);
    await writable.write(JSON.stringify(manifest));
    await writable.close();
  }

  /**
   * Whether a handoff with no manifest is still being put. `put` writes the blob first and the
   * manifest last, and this sweep runs on any page load that finds a handoff stored
   * (`start-cleanup.ts`), so another tab's load could remove a document on its way to another tool.
   * A file touched inside the window, or held open, says it is alive; an empty directory or one left
   * long enough is what the sweep is for.
   */
  async #isBeingWritten(
    directory: FileSystemDirectoryHandle,
    now: number,
    ttlMs: number,
  ): Promise<boolean> {
    try {
      for await (const [, handle] of (directory as IterableDirectoryHandle).entries()) {
        if (handle.kind !== "file") continue;
        try {
          if (now - (await (handle as FileSystemFileHandle).getFile()).lastModified <= ttlMs) {
            return true;
          }
        } catch {
          return true;
        }
      }
      return false;
    } catch (error) {
      // A sibling tab's sweep removed it first. Anything else is not knowing, which spares it.
      return !(error instanceof DOMException && error.name === "NotFoundError");
    }
  }

  async #tryReadManifest(
    directory: FileSystemDirectoryHandle,
  ): Promise<PersistedHandoffManifest | null> {
    try {
      const file = await (await directory.getFileHandle(HANDOFF_MANIFEST_FILENAME)).getFile();
      const parsed: unknown = JSON.parse(await file.text());
      return isSafeHandoffManifest(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  #assertOpaqueName(name: string): void {
    if (!HANDOFF_ID_PATTERN.test(name)) throw new DocumentEngineError("invalid-request");
  }

  /** Serialises mutations against one store instance, matching the job store. */
  async #serialize<Result>(action: () => Promise<Result>): Promise<Result> {
    const run = this.#chain.catch(() => undefined).then(action);
    this.#chain = run.catch(() => undefined);
    return await run;
  }
}
