// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * The installed app's "Open with" entry point — the consumer side of `file_handlers` in the web app
 * manifest.
 *
 * When the reader opens a PDF with the installed app (Windows' "Open with", or setting PDFCheetah as
 * the default PDF app), the browser starts the app at the handler's `action` — `/open` — and queues
 * the file on `window.launchQueue` as a `FileSystemFileHandle`. Reading it is a local read of a file
 * the reader chose: nothing is fetched and nothing is sent, which is what lets this entry point keep
 * the product's one promise.
 *
 * `launchQueue` is Chromium's and is not in TypeScript's DOM library, so the shape is declared here
 * rather than widened with `any`. Every other engine has no `launchQueue`, and there this reports
 * that nothing arrived — which is also the true answer for anyone who typed `/open` by hand.
 */

type LaunchParams = { readonly files?: readonly FileSystemHandle[] };

type LaunchQueue = { setConsumer(consumer: (params: LaunchParams) => void): void };

/** A file the app was launched with, or the reason there is none to open. */
export type LaunchedFile =
  | { readonly kind: "pdf"; readonly file: File }
  /** A Word, Excel or PowerPoint file: the desktop app's alone, so nothing here produces it. */
  | { readonly kind: "office"; readonly file: File }
  | { readonly kind: "not-pdf" }
  | { readonly kind: "unreadable" };

export function isPdfFile(file: File): boolean {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

/**
 * Reads the first file of a launch.
 *
 * **The first and only the first**, because the manifest asks for `multiple-clients`: each file the
 * reader opens starts its own window with its own launch, so a launch that carries several files
 * is not one this manifest produces. Taking the first is the defined answer rather than a guess
 * about which of several they meant.
 */
export async function readLaunchedFile(params: LaunchParams): Promise<LaunchedFile | null> {
  const handle = params.files?.[0];
  if (!handle) return null;
  if (handle.kind !== "file") return { kind: "not-pdf" };
  try {
    const file = await (handle as FileSystemFileHandle).getFile();
    return isPdfFile(file) ? { kind: "pdf", file } : { kind: "not-pdf" };
  } catch {
    // The file moved, was deleted or lost its permission between the launch and this read.
    return { kind: "unreadable" };
  }
}

/**
 * Registers `onLaunch` for the launch that opened this document, if the browser has a launch queue.
 * Returns whether it could, for a caller that wants to tell "this browser cannot be launched with a
 * file" from "it can, and was not".
 *
 * A launch without files is ignored: that is the app being opened from the Start menu while this
 * page happens to be the one open, not an "Open with".
 */
export function consumeLaunchedFiles(
  onLaunch: (launched: LaunchedFile) => void,
  target: { launchQueue?: LaunchQueue } = globalThis as { launchQueue?: LaunchQueue },
): boolean {
  const queue = target.launchQueue;
  if (!queue) return false;
  queue.setConsumer((params) => {
    void readLaunchedFile(params).then((launched) => {
      if (launched) onLaunch(launched);
    });
  });
  return true;
}
