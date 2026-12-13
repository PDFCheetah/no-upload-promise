// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { beginLocalJob } from "./local-job-activity";
import { createHandoffStore } from "./storage/create-handoff-store";
import type { HandoffId } from "./storage/handoff-store";
import { DEFAULT_HANDOFF_TTL_MS, type HandoffDependencies } from "./handoff";

/*
 * The handoff store for any file, not only a PDF. It carries a file the reader picked from their own
 * cloud drive from the page that fetched it to the tool page that opens it. Kept out of `handoff.ts`,
 * which the bundle every page loads carries: only the drive pages import this.
 */

/**
 * A file's own display name, bounded like `toSafeHandoffFilename` but keeping its extension: a drive
 * hands over images and text as well as PDFs. Its names may hold `/` ("Invoice 10/2026.pdf"), so
 * separators become `-` rather than cutting the name at them, and a long name is shortened before
 * its extension, which the tool's intake reads.
 */
export function toSafeFileHandoffName(filename: string): string {
  const cleaned = filename
    .replace(/[\\/]/g, "-")
    // eslint-disable-next-line no-control-regex -- matching control characters is the intent
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 120) return cleaned || "document";
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : "";
  return cleaned.slice(0, 120 - extension.length).trimEnd() + extension;
}

/**
 * Hands files fetched from the reader's drive to a tool page across a **full-page** navigation. Only
 * the OPFS store survives one, so this returns null rather than writing into the in-page memory
 * store, and the caller says this browser can't do it.
 */
export async function createFileHandoffs(
  files: readonly { readonly blob: Blob; readonly filename: string }[],
  dependencies: HandoffDependencies = {},
): Promise<HandoffId[] | null> {
  const endHandoff = beginLocalJob();
  try {
    const { createStore = createHandoffStore, now = Date.now } = dependencies;
    const store = await createStore();
    if (store.kind !== "opfs") return null;
    const ids: HandoffId[] = [];
    try {
      for (const file of files) {
        ids.push(
          await store.put(
            {
              filename: toSafeFileHandoffName(file.filename),
              mimeType: file.blob.type || "application/octet-stream",
              blob: file.blob,
            },
            now(),
          ),
        );
      }
    } catch (error) {
      // All or none (a full device, part-way through a batch): no one will ever ask for these.
      for (const id of ids) await store.discard(id).catch(() => undefined);
      throw error;
    }
    return ids;
  } finally {
    endHandoff();
  }
}

/**
 * Keeps files handed over but not yet claimed from expiring while their turn is still to come: a
 * batch's results, each uploaded after the last (`connect-page.tsx`). Never throws.
 */
export async function keepFileHandoffs(
  handoffIds: readonly string[],
  dependencies: Pick<HandoffDependencies, "createStore" | "now"> = {},
): Promise<void> {
  try {
    const { createStore = createHandoffStore, now = Date.now } = dependencies;
    const store = await createStore();
    for (const id of handoffIds) await store.touch(id as HandoffId, now());
  } catch {
    // They keep the time they had.
  }
}

/**
 * Takes files handed over off the device without reading them, when nobody will claim them now: a
 * save given up on, or one part-way through a batch. One after another, and never throws.
 */
export async function dropFileHandoffs(
  handoffIds: readonly string[],
  dependencies: Pick<HandoffDependencies, "createStore"> = {},
): Promise<void> {
  if (handoffIds.length === 0) return;
  try {
    const { createStore = createHandoffStore } = dependencies;
    const store = await createStore();
    for (const id of handoffIds) await store.discard(id as HandoffId);
  } catch {
    // The store's own expiry takes what is left.
  }
}

/** Claims a file handed over by {@link createFileHandoffs}, once, with its own type and extension. */
export async function claimFileHandoff(
  handoffId: string,
  dependencies: HandoffDependencies = {},
): Promise<File | null> {
  const endClaim = beginLocalJob();
  try {
    const {
      createStore = createHandoffStore,
      now = Date.now,
      ttlMs = DEFAULT_HANDOFF_TTL_MS,
    } = dependencies;
    const store = await createStore();
    const record = await store.claim(handoffId as HandoffId);
    if (!record || now() - record.createdAt > ttlMs) return null;
    return new File([record.blob], toSafeFileHandoffName(record.filename), {
      type: record.mimeType,
    });
  } finally {
    endClaim();
  }
}

function browserHasCreateWritable(): boolean {
  return typeof globalThis.FileSystemFileHandle?.prototype?.createWritable === "function";
}

/**
 * Whether this browser takes a drive hand-off across a full-page navigation: OPFS that writes, and
 * `createWritable`.
 */
export async function canHandOffAcrossPages(
  dependencies: Pick<HandoffDependencies, "createStore"> & {
    readonly hasCreateWritable?: () => boolean;
  } = {},
): Promise<boolean> {
  try {
    const { createStore = createHandoffStore, hasCreateWritable = browserHasCreateWritable } =
      dependencies;
    // Safari before 26 writes OPFS through a worker, so its store alone would say yes. There the
    // reader uses the system file picker instead.
    return hasCreateWritable() && (await createStore()).kind === "opfs";
  } catch {
    return false;
  }
}
