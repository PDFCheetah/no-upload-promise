// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { isPdfFile } from "./launch-queue";

/**
 * Android's share sheet's way in: the page side of `share_target` in the web app manifest.
 *
 * Sharing a PDF to the installed app posts it to {@link SHARE_TARGET_PATH}. The service worker
 * answers that post on the device: it keeps the file in {@link SHARED_CACHE_NAME} under a random id
 * and sends the window to `/open` with the id in the URL's fragment. A fragment is never sent to a
 * server, and `/open` is a page the worker can serve offline, so a share made in flight mode still
 * opens.
 *
 * `/open` then claims the file once, through this module, and offers the same tool choice an
 * "Open with" does. A share is opened only within {@link SHARED_TTL_MS}, as long as a cross-tool
 * handoff. One never claimed (the window was closed before `/open` loaded) is swept at the next
 * application start (`sweepLocalDocumentDataAtStart`), and at the next share, and Delete local
 * files removes it with the rest (`local-data.ts`).
 *
 * **The service worker repeats these names**, because it cannot import this module. A test fails if
 * the two drift apart.
 */
export const SHARE_TARGET_PATH = "/share-target";
export const SHARED_CACHE_NAME = "pdfcheetah-shared";
/** A query string on every key, so the worker's page cache can never serve one as a page. */
export const SHARED_KEY_PREFIX = "/__pdfcheetah-sw/shared/";
export const SHARED_KEY_SUFFIX = "?file";
export const SHARED_TTL_MS = 10 * 60 * 1000;

/** Response headers the worker stores each share with. */
export const SHARED_NAME_HEADER = "x-pdfcheetah-name";
export const SHARED_AT_HEADER = "x-pdfcheetah-shared-at";
export const SHARED_MORE_HEADER = "x-pdfcheetah-more";

/**
 * What the fragment of `/open` says arrived. `missed` is a share the worker received with no file
 * or could not keep, answered by sharing again. `server` is a share no worker caught, so Android
 * sent it to the server with the PDF in it. The server never reads that body and keeps nothing of
 * it, but the bytes have crossed the network, so the page says so plainly and offers Choose file
 * rather than inviting a second share before the worker is back. `too-large` is a PDF bigger than any
 * tool here opens, which the worker refuses unstored; sharing it again would fail the same way, so
 * the page says why instead.
 */
export type ShareFragment =
  | { readonly kind: "shared"; readonly id: string }
  | { readonly kind: "not-pdf" }
  | { readonly kind: "too-large" }
  | { readonly kind: "missed" }
  | { readonly kind: "server" };

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function shareFragmentUrl(fragment: ShareFragment): string {
  if (fragment.kind === "shared") return `/open#shared=${fragment.id}`;
  return `/open#shared-error=${fragment.kind}`;
}

/** Reads `location.hash`. Anything not written by the worker or the server is no share at all. */
export function readShareFragment(hash: string): ShareFragment | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const id = params.get("shared");
  if (id !== null) return ID_PATTERN.test(id) ? { kind: "shared", id } : { kind: "missed" };
  const error = params.get("shared-error");
  if (error === "not-pdf") return { kind: "not-pdf" };
  if (error === "too-large") return { kind: "too-large" };
  if (error === "server") return { kind: "server" };
  if (error !== null) return { kind: "missed" };
  return null;
}

export type ClaimedShare =
  | { readonly kind: "pdf"; readonly file: File; readonly more: number }
  | { readonly kind: "missed" };

/** The calls this module makes on Cache Storage, so a test can stand in for it. */
type SharedCache = {
  match(key: string): Promise<Response | undefined>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly { readonly url: string }[]>;
};
type CacheStore = {
  open(name: string): Promise<SharedCache>;
  delete(name: string): Promise<boolean>;
  has(name: string): Promise<boolean>;
};

function cacheStorage(): CacheStore | undefined {
  return typeof caches === "undefined" ? undefined : caches;
}

/**
 * Takes the shared file out of the worker's cache: claimed once, then gone, so a reload or a
 * second window finds nothing to open twice. A share older than {@link SHARED_TTL_MS} is deleted
 * and not opened.
 */
export async function claimSharedFile(
  id: string,
  { store = cacheStorage(), now = Date.now }: { store?: CacheStore; now?: () => number } = {},
): Promise<ClaimedShare> {
  if (!store || !ID_PATTERN.test(id)) return { kind: "missed" };
  try {
    const cache = await store.open(SHARED_CACHE_NAME);
    const key = `${SHARED_KEY_PREFIX}${id}${SHARED_KEY_SUFFIX}`;
    const response = await cache.match(key);
    if (!response) return { kind: "missed" };
    if (isStale(response, now())) {
      await cache.delete(key);
      return { kind: "missed" };
    }
    // Read before deleting, so a read that fails leaves the share for the next start's sweep
    // rather than losing it in between.
    const bytes = await response.blob();
    await cache.delete(key);
    await dropIfEmpty(store, cache);
    const name = decodeName(response.headers.get(SHARED_NAME_HEADER));
    const file = new File([bytes], name, { type: "application/pdf" });
    if (!isPdfFile(file)) return { kind: "missed" };
    const more = Number(response.headers.get(SHARED_MORE_HEADER));
    return { kind: "pdf", file, more: Number.isInteger(more) && more > 0 ? more : 0 };
  } catch {
    return { kind: "missed" };
  }
}

function isStale(response: Response, now: number): boolean {
  const sharedAt = Number(response.headers.get(SHARED_AT_HEADER));
  return !Number.isFinite(sharedAt) || now - sharedAt > SHARED_TTL_MS;
}

/**
 * Removes shares older than {@link SHARED_TTL_MS}: the ones whose window closed before `/open`
 * could claim them. Run at every application start (`start-cleanup.ts`). Never rejects.
 */
export async function cleanupStaleSharedFiles({
  store = cacheStorage(),
  now = Date.now,
}: { store?: CacheStore; now?: () => number } = {}): Promise<void> {
  try {
    // `has` first: `open` creates the cache, and this runs on every visit, almost always with no
    // share at all. A reader who never shared anything gets no cache for it.
    if (!store || !(await store.has(SHARED_CACHE_NAME))) return;
    const cache = await store.open(SHARED_CACHE_NAME);
    for (const request of await cache.keys()) {
      const stored = await cache.match(request.url);
      if (!stored || isStale(stored, now())) await cache.delete(request.url);
    }
    await dropIfEmpty(store, cache);
  } catch {
    // No Cache Storage here, or it refused: the next start or share tries again.
  }
}

/** A cache with no share left in it is removed, so the origin is left as it was before the share. */
async function dropIfEmpty(store: CacheStore, cache: SharedCache): Promise<void> {
  if ((await cache.keys()).length === 0) await store.delete(SHARED_CACHE_NAME);
}

function decodeName(value: string | null): string {
  try {
    const name = value ? decodeURIComponent(value) : "";
    return name.trim() || "document.pdf";
  } catch {
    return "document.pdf";
  }
}

/**
 * Asks the browser to keep this site's data when storage runs low, from the installed app only.
 *
 * **Why.** Android keeps the installed app in the share sheet after its data is gone, and a share
 * with no service worker to catch it is sent to the server with the PDF in it. Clearing site data by
 * hand still does that, and nothing here can stop it; what this removes is Android evicting the data
 * on its own when the phone is short of space.
 *
 * Only in the installed app, which is the only place a share arrives, and only in Chromium
 * (`userAgentData`), which grants it without asking an installed app. Firefox would put a
 * permission prompt in front of the reader for it. Never rejects.
 */
export async function keepInstalledAppData(
  target: {
    matchMedia?: (query: string) => { matches: boolean };
    navigator?: {
      userAgentData?: unknown;
      storage?: Pick<StorageManager, "persist" | "persisted">;
    };
  } = globalThis as never,
): Promise<boolean> {
  try {
    const installed = target.matchMedia?.("(display-mode: standalone)").matches ?? false;
    const storage = target.navigator?.storage;
    if (!installed || !target.navigator?.userAgentData || !storage?.persist) return false;
    if (await storage.persisted()) return true;
    return await storage.persist();
  } catch {
    return false;
  }
}

/** Delete local files: every share not yet claimed. Never rejects. */
export async function deleteAllSharedFiles(store: CacheStore | undefined = cacheStorage()) {
  try {
    await store?.delete(SHARED_CACHE_NAME);
  } catch {
    // Nothing to delete, or no Cache Storage in this context.
  }
}
