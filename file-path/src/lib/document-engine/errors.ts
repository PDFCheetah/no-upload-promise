// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { currentInAppBrowser, inAppBrowserAdvice } from "@/lib/platform/in-app-browser";
import { IS_DESKTOP_APP } from "@/lib/build-target";

export type DocumentEngineErrorCode =
  | "cancelled"
  | "password-required"
  | "incorrect-password"
  | "invalid-document"
  | "render-failed"
  | "resource-exhausted"
  | "output-invalid"
  | "invalid-request"
  | "unsupported-capability"
  | "workload-refused"
  | "storage-unavailable"
  | "storage-quota"
  | "local-data-deleting"
  | "worker-crashed"
  | "worker-timeout"
  | "worker-load-failed"
  | "code-load-failed"
  | "processing-failed";

/**
 * What a reader is told when a job fails, keyed by the code the engine reports.
 *
 * The **codes** are internal identifiers, never shown: the worker protocol, the job state machine
 * and the list of events the site may count all match on them, so renaming one changes all three.
 * The **messages** are what the reader sees, so they say what happened to the document rather than
 * name parts of the software.
 */
const SAFE_MESSAGES: Readonly<Record<DocumentEngineErrorCode, string>> = {
  cancelled: "Processing was canceled.",
  "password-required": "This document requires a password.",
  "incorrect-password": "That password did not unlock the document.",
  "invalid-document": "This file is not a valid or supported document.",
  "render-failed": "A document preview could not be rendered.",
  "resource-exhausted": "This document exceeded the safe local processing limits.",
  "output-invalid": "The generated document did not pass local validation.",
  "invalid-request": "PDFCheetah could not start that job.",
  "unsupported-capability": IS_DESKTOP_APP
    ? "This computer does not support the local processing feature this needs."
    : "This browser does not support the required local processing feature.",
  "workload-refused": "This document is too complex to process safely on this device.",
  "storage-unavailable": IS_DESKTOP_APP
    ? "PDFCheetah could not store its working files on this computer."
    : "This browser will not let PDFCheetah store files on this device.",
  "storage-quota": "There is not enough local storage space to complete this job.",
  // Distinct from `storage-unavailable` on purpose: storage is present and working, and the reader
  // themselves asked for it to be emptied a moment ago. Reporting the browser's storage as broken
  // would be the wrong cause with a retry that looks hopeless, when in fact the same action
  // succeeds as soon as the wipe finishes.
  "local-data-deleting":
    "Local files on this device are being deleted right now, so this could not be started. Try again once that finishes.",
  "worker-crashed": "Processing stopped unexpectedly on this device.",
  // Emitted by the watchdog, so it means a job that stopped responding and was stopped — not a
  // cancel that failed to land.
  "worker-timeout": "Processing stopped responding on this device and was halted.",
  // A worker's own script never arrived: a network failure, not a crash, and nothing about the
  // document. Raised by `worker-client.ts` for an `error` event that is not an `ErrorEvent`, before
  // the worker has said anything. The desktop app loads its files from the app itself, not the
  // network, so there a connection is not the cure.
  "worker-load-failed": IS_DESKTOP_APP
    ? "Part of this tool did not load, so your file was not processed. Quit PDFCheetah, reopen it and try again."
    : "Part of this tool did not download, so your file was not processed. Check your connection and try again in a minute.",
  // A code chunk the page imports on demand never arrived: most often a tab left open across a
  // release, asking for a file the release replaced, which only a reload fixes. See
  // `isModuleLoadFailure` below.
  "code-load-failed": IS_DESKTOP_APP
    ? "Part of this tool did not load, so your file was not processed. Quit PDFCheetah, reopen it and try again."
    : "Part of this page did not download, so your file was not processed. Reload the page and try again.",
  "processing-failed": "The document could not be processed locally.",
};

/**
 * The codes that, inside a social app's built-in browser, are most often that browser's doing, so
 * there they carry advice to open the page in the phone's own one (`platform/in-app-browser.ts`);
 * everywhere else they read exactly as above.
 *
 * Mostly, not always: a few defensive paths raise these with the default sentence too — a session
 * already disposed reports `worker-crashed`, a job missing from memory `storage-unavailable`. Those
 * are rare, and the run has failed either way. `unsupported-capability` is left out on purpose,
 * because its common sources are the document's — a page rotated 45°, a character the bundled font
 * lacks — and another browser would fail the same way.
 */
const BROWSER_CAUSED: ReadonlySet<DocumentEngineErrorCode> = new Set<DocumentEngineErrorCode>([
  "worker-crashed",
  // An app's built-in browser can refuse a worker's script, which arrives as this code once
  // `worker-client.ts` tells a load from a crash, so it keeps the same advice.
  "worker-load-failed",
  "storage-unavailable",
]);

/**
 * A worker that never loaded, said inside an app's built-in browser. There it is most often the
 * browser refusing the script, so "check your connection" would send the reader after the wrong
 * cause; the in-app advice that follows says what does help.
 */
export const IN_APP_WORKER_LOAD_SENTENCE =
  "Part of this tool did not load, so your file was not processed.";

function safeMessage(code: DocumentEngineErrorCode): string {
  const inApp = BROWSER_CAUSED.has(code) ? currentInAppBrowser() : null;
  if (!inApp) return SAFE_MESSAGES[code];
  const sentence =
    code === "worker-load-failed" ? IN_APP_WORKER_LOAD_SENTENCE : SAFE_MESSAGES[code];
  return `${sentence} ${inAppBrowserAdvice(inApp)}`;
}

/**
 * Every code the engine can report, at runtime.
 *
 * Derived from {@link SAFE_MESSAGES}, which is already a **total** `Record` over the union, so this
 * list cannot fall behind a code being added — the map would stop compiling first.
 *
 * Exported for tests. Nothing in the engine reads it.
 */
export const DOCUMENT_ENGINE_ERROR_CODES = Object.freeze(
  Object.keys(SAFE_MESSAGES) as DocumentEngineErrorCode[],
) as readonly DocumentEngineErrorCode[];

/**
 * The sentence a code is reported with, for a surface that receives only the message and must still
 * tell one code from another. Exact, because a `DocumentEngineError` built without a message of its
 * own carries this one.
 */
export function documentEngineErrorMessage(code: DocumentEngineErrorCode): string {
  return safeMessage(code);
}

/**
 * What kind of exception a `render-failed` was, so the catch-all can say something. Closed.
 *
 * `limit-exceeded` is a `RangeError` or a quota error: an allocation that failed, or a stack that
 * overflowed. The name cannot tell those apart, and the message that could is never read.
 */
export type RenderFailureClass =
  "unknown-pdf-error" | "format-error" | "limit-exceeded" | "canvas" | "other-render-error";

const RENDER_FAILURE_CLASS_MEMBERSHIP: Readonly<Record<RenderFailureClass, true>> = {
  "unknown-pdf-error": true,
  "format-error": true,
  "limit-exceeded": true,
  canvas: true,
  "other-render-error": true,
};

/** A value that crossed the worker boundary is one of the classes, and not an inherited key. */
export function isRenderFailureClass(value: unknown): value is RenderFailureClass {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(RENDER_FAILURE_CLASS_MEMBERSHIP, value)
  );
}

const RENDER_FAILURE_BY_NAME: Readonly<Record<string, RenderFailureClass>> = {
  FormatError: "format-error",
  JpegError: "format-error",
  JpxError: "format-error",
  Jbig2Error: "format-error",
  RangeError: "limit-exceeded",
  QuotaExceededError: "limit-exceeded",
  InvalidStateError: "canvas",
  NotReadableError: "canvas",
  SecurityError: "canvas",
};

/** The class an exception's name is listed under, or `null`. An inherited key is not a name. */
function classOfName(name: string): RenderFailureClass | null {
  return Object.prototype.hasOwnProperty.call(RENDER_FAILURE_BY_NAME, name)
    ? RENDER_FAILURE_BY_NAME[name]!
    : null;
}

/**
 * The class of whatever pdf.js threw, from names alone.
 *
 * **pdf.js renames what its worker throws.** `wrapReason` in `pdf.mjs` turns every exception it does
 * not know into `UnknownErrorException`, with the original's `toString()` as `details`: a corrupt
 * image reaches here as `{ name: "UnknownErrorException", details: "FormatError: …" }`. So the leading
 * token of `details`, up to its colon, is the real name. It is only ever a key into the closed table:
 * the token is not returned and nothing after the colon is looked at, because a pdf.js message can
 * quote the document.
 */
export function classifyRenderFailure(error: unknown): RenderFailureClass {
  if (!error || typeof error !== "object") return "other-render-error";
  const { name, details } = error as { name?: unknown; details?: unknown };
  if (name === "UnknownErrorException") {
    const token = typeof details === "string" ? /^[A-Za-z][A-Za-z0-9]*(?=:|$)/.exec(details) : null;
    return (token && classOfName(token[0])) ?? "unknown-pdf-error";
  }
  return (typeof name === "string" && classOfName(name)) || "other-render-error";
}

export class DocumentEngineError extends Error {
  readonly code: DocumentEngineErrorCode;
  /** Set only on a `render-failed` raised from an exception. Crosses the worker with the code. */
  readonly renderFailure: RenderFailureClass | undefined;

  constructor(
    code: DocumentEngineErrorCode,
    message = safeMessage(code),
    options?: ErrorOptions & { readonly renderFailure?: RenderFailureClass | undefined },
  ) {
    super(message, options);
    this.name = "DocumentEngineError";
    this.code = code;
    this.renderFailure = options?.renderFailure;
  }
}

/**
 * The codes that mean the worker a run used is gone: it crashed, stopped answering, or never
 * loaded. Its client must be dropped, so the next run starts a fresh worker, which for a load
 * failure means fetching the script again. Every guard that asks whether the worker is gone reads
 * this, so a new code of the same kind cannot be missed at one of them.
 */
const WORKER_GONE_CODES: ReadonlySet<DocumentEngineErrorCode> = new Set<DocumentEngineErrorCode>([
  "worker-crashed",
  "worker-timeout",
  "worker-load-failed",
]);

export function isWorkerGoneCode(code: DocumentEngineErrorCode): boolean {
  return WORKER_GONE_CODES.has(code);
}

/**
 * The leading words each engine gives a dynamic `import()` whose module never arrived: Chromium,
 * Gecko and WebKit, in that order. Only the prefix is compared and nothing is kept, because the rest
 * of the message is an address.
 */
const MODULE_LOAD_FAILURE_PREFIXES = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  // pdf.js's own words when its worker file never loads and its in-thread fallback cannot load
  // either: the same failure, from a pdf.js on the main thread.
  "Setting up fake worker failed",
] as const;

/**
 * Whether `error` is a dynamic import whose code never arrived, rather than a fault in the code or
 * in the document: a chunk the network failed to deliver, or one a release replaced while the tab was
 * open. Read by {@link toSafeDocumentEngineError}, and by the page's error boundaries to decide
 * whether a reload can help.
 */
export function isModuleLoadFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return false;
  return MODULE_LOAD_FAILURE_PREFIXES.some((prefix) => message.startsWith(prefix));
}

export function toSafeDocumentEngineError(error: unknown): DocumentEngineError {
  if (error instanceof DocumentEngineError) return error;
  if (error instanceof DOMException && error.name === "AbortError") {
    return new DocumentEngineError("cancelled");
  }
  if (isModuleLoadFailure(error)) {
    return new DocumentEngineError("code-load-failed", undefined, { cause: error });
  }
  return new DocumentEngineError("processing-failed", undefined, { cause: error });
}

/**
 * The codes that are about one document rather than about the run, the browser or the device: for
 * these, a tool that reads several files says which one it was.
 */
const DOCUMENT_CODES: ReadonlySet<DocumentEngineErrorCode> = new Set<DocumentEngineErrorCode>([
  "password-required",
  "incorrect-password",
  "invalid-document",
  "render-failed",
  "resource-exhausted",
  "output-invalid",
  "workload-refused",
  "worker-crashed",
  "worker-timeout",
  "processing-failed",
]);

/**
 * A failure while one of several files was read, said with that file's name, or a phrase such as "The
 * original", so the reader knows which to replace.
 *
 * **The code is kept**: only the sentence changes, so every guard that reads the code, and the
 * anonymous usage record that counts it, see exactly what the engine raised. A file that needs a
 * password is only named here, because the page says what to do about it separately. Cancellation and
 * the browser's own refusals pass through unchanged.
 */
export function namedDocumentError(error: unknown, subject: string): DocumentEngineError {
  const safe = toSafeDocumentEngineError(error);
  if (!DOCUMENT_CODES.has(safe.code)) return safe;
  const message =
    safe.code === "password-required"
      ? `${subject} needs a password to open.`
      : `${subject}: ${safe.message}`;
  return new DocumentEngineError(safe.code, message, {
    cause: error,
    renderFailure: safe.renderFailure,
  });
}
