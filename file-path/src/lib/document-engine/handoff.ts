// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { beginLocalJob } from "./local-job-activity";
import {
  clearMemoryHandoffs,
  createHandoffStore,
  openHandoffStoreForDeletion,
} from "./storage/create-handoff-store";
import type { HandoffId, HandoffStore } from "./storage/handoff-store";
import { opfsSupportsWrites } from "./storage/opfs-writability";

/**
 * Cross-tool handoff capability. Routes and components call this instead of importing OPFS code
 * directly, and a test enforces that boundary. The store factory and clock are injectable so tests
 * do not patch globals.
 *
 * A handoff moves one validated PDF to another tool under an opaque id. The id is the only thing
 * that appears in a URL: never the filename, never the bytes. The destination claims it once and
 * the record is deleted, and unclaimed handoffs expire quickly.
 */

export const PDF_HANDOFF_MIME_TYPE = "application/pdf";

/** Handoffs expire quickly: sooner than the 15 minute job recovery window. */
export const DEFAULT_HANDOFF_TTL_MS = 10 * 60 * 1000;

export type HandoffDependencies = {
  readonly createStore?: () => Promise<HandoffStore>;
  readonly now?: () => number;
  readonly ttlMs?: number;
};

export type ClaimedHandoff = {
  readonly file: File;
};

/**
 * The longest start of `value` within `max` UTF-16 code units that ends on a code point.
 */
function toCodePointLength(value: string, max: number): string {
  if (value.length <= max) return value;
  let kept = "";
  for (const character of value) {
    if (kept.length + character.length > max) break;
    kept += character;
  }
  return kept;
}

/**
 * Reduces a document-derived filename to a bounded, path-safe display name. The value is only
 * ever used as a `File.name`, never as a storage path, but it is still document-derived, so it is
 * constrained before it is stored.
 */
export function toSafeHandoffFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    // Strip control characters; ordinary punctuation such as hyphens is preserved.
    // eslint-disable-next-line no-control-regex -- matching control characters is the intent
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // On a code point: a cut through an emoji would leave half of it, saved as U+FFFD.
  const bounded = toCodePointLength(cleaned, 120);
  if (!bounded) return "document.pdf";
  return /\.pdf$/i.test(bounded) ? bounded : `${bounded}.pdf`;
}

/**
 * **A handoff is local data being written, so it is work**.
 *
 * `Delete local files` clears handoffs as well as job scratch, and this writes a whole validated
 * PDF into that storage. Registering it is what makes a wipe confirmed in another tab wait for this
 * one rather than land in the middle of it — the store guard can only refuse accesses in the tab
 * running the wipe, and the shared lock a registration takes is what reaches across tabs.
 */
export async function createPdfHandoff(
  blob: Blob,
  filename: string,
  dependencies: HandoffDependencies = {},
): Promise<HandoffId> {
  const endHandoff = beginLocalJob();
  try {
    const {
      createStore = createHandoffStore,
      now = Date.now,
      ttlMs = DEFAULT_HANDOFF_TTL_MS,
    } = dependencies;
    const store = await createStore();
    // The page's memory store lives as long as the page and no start-up sweep reaches it, so a
    // handoff never claimed (the reader went back first) is dropped here once expired, rather than
    // filling its cap until every later handoff is refused.
    if (store.kind === "memory") await store.cleanupExpired(now(), ttlMs);
    // The sender's Blob goes to the store unread. It is immutable, so the sender keeps it intact
    // for its own download link, and neither store needs a copy of its bytes to hold or write it.
    return await store.put(
      {
        filename: toSafeHandoffFilename(filename),
        mimeType: blob.type || PDF_HANDOFF_MIME_TYPE,
        blob,
      },
      now(),
    );
  } finally {
    endHandoff();
  }
}

/**
 * Claims a handoff once. Returns null when the id is unknown, already claimed, expired, or
 * malformed, so a destination route can fall back to its empty state without trapping the user.
 *
 * **Registered, because a claim is the front half of a load.** It reads a record out of
 * origin-scoped storage and removes it, and the destination stages the `File` it produces into
 * fresh job scratch immediately afterwards. Unregistered, a wipe confirmed in another tab could be
 * granted the exclusive lock between the read and that staging, and finish reporting that every
 * local file was deleted while a document it never saw was being written back. The registration
 * makes the wipe wait for the claim; the staging that follows opens a registration of its own.
 *
 * It rejects rather than returns null while this tab is deleting — `beginLocalJob` throws — which
 * the destination treats as an unavailable handoff, so it shows its empty state exactly as it does
 * for an expired one.
 */
export async function claimPdfHandoff(
  handoffId: string,
  dependencies: HandoffDependencies = {},
): Promise<ClaimedHandoff | null> {
  const endClaim = beginLocalJob();
  try {
    const {
      createStore = createHandoffStore,
      now = Date.now,
      ttlMs = DEFAULT_HANDOFF_TTL_MS,
    } = dependencies;
    const store = await createStore();
    const record = await store.claim(handoffId as HandoffId);
    if (!record) return null;
    // A record older than the TTL should not be honoured even if startup cleanup has not run yet.
    if (now() - record.createdAt > ttlMs) return null;
    // A Blob part is taken by reference, so wrapping the record in a named File reads no bytes.
    const file = new File([record.blob], toSafeHandoffFilename(record.filename), {
      type: record.mimeType || PDF_HANDOFF_MIME_TYPE,
    });
    return { file };
  } finally {
    endClaim();
  }
}

/**
 * Removes handoffs older than the TTL. Never rejects, so it is safe at application start.
 *
 * **It opens the store as deletion does, with no write probe** (`openHandoffStoreForDeletion`), as
 * the job store's sweep does. Removing needs to list and remove, not to write. On an origin whose
 * OPFS opens but will not write, the probe answers with the memory store, which holds none of the
 * handoffs already on disk, so an expired one there would never be removed.
 */
export async function cleanupExpiredHandoffs(
  dependencies: HandoffDependencies = {},
): Promise<number | null> {
  const {
    createStore = openHandoffStoreForDeletion,
    now = Date.now,
    ttlMs = DEFAULT_HANDOFF_TTL_MS,
  } = dependencies;
  try {
    const store = await createStore();
    const removed = await store.cleanupExpired(now(), ttlMs);
    return removed.length;
  } catch {
    return null;
  }
}

/**
 * Removes every handoff for this origin. Used by the `Delete local files` action. Rejects if the
 * browser refused to remove one, after trying them all.
 */
export async function deleteAllHandoffs(
  dependencies: Pick<HandoffDependencies, "createStore"> = {},
): Promise<void> {
  // Deletion opens OPFS whenever it opens at all, rather than only when it can be written to.
  const { createStore = openHandoffStoreForDeletion } = dependencies;
  try {
    await (await createStore()).clearAll();
  } finally {
    // Where OPFS opens and will not write, deletion opened OPFS, and this page's handoffs wait in
    // its memory store instead, so that one is emptied too, whatever OPFS refused.
    if (!dependencies.createStore) await clearMemoryHandoffs();
  }
}

/**
 * Whether a handed-off file will still be on the device after a full page load.
 *
 * `createHandoffStore` keeps the file in the browser's own file storage where it can write there, and
 * in this page's memory where it cannot (some private windows); a page load empties the memory. A
 * page that opens a tool with a full load asks this first, and where the answer is no it opens the
 * tool without the file rather than lose it silently.
 */
export async function handoffSurvivesAPageLoad(
  navigatorValue: Navigator | undefined = globalThis.navigator,
): Promise<boolean> {
  try {
    const storage = navigatorValue?.storage as
      (StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }) | undefined;
    if (typeof storage?.getDirectory !== "function") return false;
    return await opfsSupportsWrites(await storage.getDirectory());
  } catch {
    return false;
  }
}
