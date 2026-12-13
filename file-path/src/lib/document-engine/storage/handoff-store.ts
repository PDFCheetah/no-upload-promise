// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { Brand } from "../contracts";

/**
 * A cross-tool handoff stores one validated output under a random opaque ID so a
 * destination tool can claim it once, without the filename or document bytes ever appearing in a
 * URL. This is a distinct lifecycle from job scratch: handoffs expire quickly and are claimed
 * exactly once, so they get their own store and directory rather than sharing `JobStore`.
 */
export type HandoffId = Brand<string, "HandoffId">;

/**
 * The stored metadata plus the document. The display filename is kept in OPFS, never in the URL.
 *
 * **The document travels as a `Blob`, not a byte array.** A `Blob` is immutable, so a store may
 * keep or return the one it was given instead of copying it defensively, and OPFS can write one
 * without its bytes ever being read into the JavaScript heap. A byte array in its place would hold
 * three to four whole copies of the PDF at once on each side of a handoff.
 */
export type HandoffRecord = {
  readonly handoffId: HandoffId;
  readonly createdAt: number;
  readonly filename: string;
  readonly mimeType: string;
  readonly blob: Blob;
};

/** What a caller provides to create a handoff. The store assigns the id and creation time. */
export type HandoffInput = {
  readonly filename: string;
  readonly mimeType: string;
  readonly blob: Blob;
};

export type HandoffStore = {
  readonly kind: "opfs" | "memory";
  /** Persists the artifact and returns its opaque id. */
  put(input: HandoffInput, createdAt?: number): Promise<HandoffId>;
  /**
   * Returns the record and removes it, so a second claim of the same id returns null. Returns
   * null when the id is unknown, already claimed, or malformed.
   */
  claim(handoffId: HandoffId): Promise<HandoffRecord | null>;
  /**
   * Removes a handoff nobody will claim, **without reading it**: a batch's results given up on are
   * hundreds of megabytes a claim would bring into memory only to drop. An unknown id is left alone.
   */
  discard(handoffId: HandoffId): Promise<void>;
  /**
   * Starts a handoff's age again, for one still on its way: a batch waiting its turn to be uploaded
   * outlasts the time an abandoned handoff is kept. An unknown or claimed id is left alone.
   */
  touch(handoffId: HandoffId, now?: number): Promise<void>;
  /** Removes handoffs created before `now - ttlMs`. Returns the ids removed. */
  cleanupExpired(now: number, ttlMs: number): Promise<HandoffId[]>;
  /** Removes every handoff for this origin. Tries them all, then rejects if one would not go. */
  clearAll(): Promise<void>;
};

export const HANDOFF_MANIFEST_FILENAME = "handoff.json";

/** Opaque id and blob filename shape, matching the job store's constraint. */
export const HANDOFF_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export type PersistedHandoffManifest = {
  readonly schemaVersion: 1;
  readonly handoffId: HandoffId;
  readonly createdAt: number;
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly blobFilename: string;
};

/**
 * A handoff carries a display filename so the destination can reconstruct a sensibly named File.
 * That value is document-derived, so it is validated here and never placed in a URL, log, or
 * analytics payload. Anything outside this shape is replaced with a safe default by the caller.
 */
export function isSafeHandoffManifest(value: unknown): value is PersistedHandoffManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Record<string, unknown>;
  return (
    manifest.schemaVersion === 1 &&
    typeof manifest.handoffId === "string" &&
    HANDOFF_ID_PATTERN.test(manifest.handoffId) &&
    typeof manifest.createdAt === "number" &&
    Number.isFinite(manifest.createdAt) &&
    typeof manifest.filename === "string" &&
    typeof manifest.mimeType === "string" &&
    Number.isSafeInteger(manifest.bytes) &&
    Number(manifest.bytes) >= 0 &&
    typeof manifest.blobFilename === "string" &&
    /^[a-zA-Z0-9_-]+\.bin$/.test(String(manifest.blobFilename))
  );
}
