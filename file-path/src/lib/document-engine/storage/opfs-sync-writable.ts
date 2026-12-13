// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { OpfsSyncWriteRequest, OpfsSyncWriteResponse } from "./opfs-sync-writer.worker";
import type { OpfsWritable } from "./opfs-writable";

const MEBIBYTE = 1024 * 1024;

/** How far past its time a timer must fire to say the page was suspended, not the worker hung. */
const LATE_TIMER_MS = 5_000;

/** How long a worker asked to stop has to do so before it is terminated. */
const CANCEL_BACKSTOP_MS = 2_000;

/** How long a terminated worker's lock is given to clear: about 300 ms measured in Chromium. */
const LOCK_RELEASE_MS = 500;

/**
 * How long a write may take before it is given up on, generous enough for a slow disk.
 *
 * Every tool's drop zone waits on the first write, the writability probe, so a worker that never
 * answers would otherwise leave the page unable to open a file at all. Only this path has it:
 * `createWritable` cannot hang on a worker that failed to load.
 */
export function syncWriteTimeoutMs(bytes: number): number {
  return 10_000 + (bytes / MEBIBYTE) * 1_000;
}

function createWriterWorker(): Worker {
  return new Worker(new URL("./opfs-sync-writer.worker.ts", import.meta.url), {
    type: "module",
    name: "pdfcheetah-opfs-writer",
  });
}

/** Where `file` is, from the OPFS root, for the worker to find it by. */
async function pathFromRoot(file: FileSystemFileHandle): Promise<readonly string[]> {
  const path = await (await navigator.storage.getDirectory()).resolve(file);
  if (path === null) throw new DOMException("The file is not in this store.", "NotFoundError");
  return path;
}

/** The route for a Safari with no `createWritable`: see `opfs-writable.ts`. */
export function syncAccessWritable(
  file: FileSystemFileHandle,
  createWorker: () => Worker = createWriterWorker,
  resolvePath: (file: FileSystemFileHandle) => Promise<readonly string[]> = pathFromRoot,
): OpfsWritable {
  const parts: BlobPart[] = [];
  let inFlight: { cancel(): void; settled: Promise<void> } | null = null;
  let aborted = false;

  const writeAll = (path: readonly string[], blob: Blob): Promise<void> => {
    let cancel = (): void => undefined;
    const written = new Promise<void>((resolve, reject) => {
      const worker = createWorker();
      let timer: ReturnType<typeof setTimeout>;
      let hiddenSinceArmed = false;
      const noteHidden = () => {
        if (globalThis.document?.hidden) hiddenSinceArmed = true;
      };
      globalThis.document?.addEventListener("visibilitychange", noteHidden);
      const stopWatching = () => {
        clearTimeout(timer);
        globalThis.document?.removeEventListener("visibilitychange", noteHidden);
        worker.terminate();
      };
      const finish = (outcome: () => void) => {
        stopWatching();
        outcome();
      };
      // Terminating does not release the file at once, and whoever hears of this next is about to
      // remove it, so they hear once it can be.
      const giveUp = (error: DOMException) => {
        stopWatching();
        timer = setTimeout(() => reject(error), LOCK_RELEASE_MS);
      };
      // Not if the page has been hidden, or when this timer has itself been held up: a suspended
      // worker is not a hung one, and terminating it mid-write is what would do the damage.
      const budget = syncWriteTimeoutMs(blob.size);
      const arm = () => {
        const armedAt = Date.now();
        hiddenSinceArmed = false;
        timer = setTimeout(() => {
          const suspended =
            hiddenSinceArmed ||
            globalThis.document?.hidden ||
            Date.now() - armedAt > budget + LATE_TIMER_MS;
          if (suspended) arm();
          else giveUp(new DOMException("The write did not finish.", "TimeoutError"));
        }, budget);
      };
      arm();
      cancel = () => {
        clearTimeout(timer);
        const stop: OpfsSyncWriteRequest = { cancel: true };
        worker.postMessage(stop);
        timer = setTimeout(() => {
          giveUp(new DOMException("The write was stopped.", "AbortError"));
        }, CANCEL_BACKSTOP_MS);
      };
      worker.addEventListener("message", (event: MessageEvent<OpfsSyncWriteResponse>) => {
        const answer = event.data;
        finish(() => {
          if (answer.ok) resolve();
          else reject(new DOMException(answer.message, answer.name));
        });
      });
      worker.addEventListener("error", () => {
        finish(() => reject(new DOMException("The writer did not start.", "UnknownError")));
      });
      try {
        const request: OpfsSyncWriteRequest = { path, blob };
        worker.postMessage(request);
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
    const settled = written.then(
      () => undefined,
      () => undefined,
    );
    inFlight = { cancel: () => cancel(), settled };
    void settled.then(() => {
      inFlight = null;
    });
    return written;
  };

  return {
    write: async (data) => {
      if (aborted) throw new DOMException("The write was stopped.", "AbortError");
      // A copy, so a caller's buffer changing after this returns cannot change what is written:
      // `createWritable` has taken the bytes by the time its `write` resolves.
      parts.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
    },
    close: async () => {
      if (aborted) throw new DOMException("The write was stopped.", "AbortError");
      const path = await resolvePath(file);
      if (aborted) throw new DOMException("The write was stopped.", "AbortError");
      await writeAll(path, new Blob(parts));
    },
    abort: async () => {
      aborted = true;
      parts.length = 0;
      if (inFlight) {
        inFlight.cancel();
        await inFlight.settled;
      }
    },
  };
}
