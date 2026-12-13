// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * Awaited throughout: these return plain values on the generations measured (iOS 18.4, 18.6, 26),
 * but older WebKit may return promises, where a worker that answered first would be terminated
 * before `close` had finished.
 */
export type SyncAccessHandle = {
  getSize(): number | Promise<number>;
  read(buffer: Uint8Array, options: { at: number }): number | Promise<number>;
  write(buffer: Uint8Array, options: { at: number }): number | Promise<number>;
  truncate(size: number): void | Promise<void>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
};

async function putBack(handle: SyncAccessHandle, previous: Uint8Array): Promise<void> {
  // Overwriting bytes it already holds needs no new room, so this can succeed where the write could
  // not. If it does not, what the reader needs to hear is still why the write failed.
  try {
    await handle.write(previous, { at: 0 });
    await handle.truncate(previous.byteLength);
    await handle.flush();
  } catch {
    // The job's own later reads will say it is gone.
  }
}

/**
 * Replace what `handle` holds with `blob`, or leave it as it was, as `createWritable` does.
 *
 * What is there already is only ever a manifest being rewritten, so small. A manifest left
 * half-overwritten when the disk fills loses the whole job: the reader who frees space and retries
 * finds nothing there. A new file has nothing to put back, and its store removes it.
 */
export async function writeThroughHandle(
  handle: SyncAccessHandle,
  blob: Blob,
  isCancelled: () => boolean,
): Promise<void> {
  let previous: Uint8Array | null = null;
  const throwIfCancelled = () => {
    if (isCancelled()) throw new DOMException("The write was stopped.", "AbortError");
  };
  try {
    previous = new Uint8Array(await handle.getSize());
    if (previous.byteLength > 0) await handle.read(previous, { at: 0 });
    throwIfCancelled();
    const reader = blob.stream().getReader();
    let at = 0;
    while (true) {
      const chunk = await reader.read();
      throwIfCancelled();
      if (chunk.done) break;
      const written = await handle.write(chunk.value, { at });
      // A short write is how a full disk can present here, without throwing.
      if (written !== chunk.value.byteLength) {
        throw new DOMException("The file could not be written in full.", "QuotaExceededError");
      }
      at += written;
    }
    // Truncating last, not first: a manifest emptied before its new bytes arrive is, to any reader
    // in that gap, a dead job.
    await handle.truncate(at);
    await handle.flush();
  } catch (error) {
    if (previous && previous.byteLength > 0) await putBack(handle, previous);
    throw error;
  } finally {
    // A handle too far gone to close must not replace the reason it got that way. The worker's end
    // releases it regardless.
    await Promise.resolve()
      .then(() => handle.close())
      .catch(() => undefined);
  }
}
