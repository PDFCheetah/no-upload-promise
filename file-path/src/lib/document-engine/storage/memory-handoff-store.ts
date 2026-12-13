// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { DocumentEngineError } from "../errors";
import {
  HANDOFF_ID_PATTERN,
  type HandoffId,
  type HandoffInput,
  type HandoffRecord,
  type HandoffStore,
} from "./handoff-store";

type StoredHandoff = {
  createdAt: number;
  filename: string;
  mimeType: string;
  blob: Blob;
};

/**
 * Fallback for private browsing and browsers without OPFS. Memory is scarcer than disk, so total
 * retained bytes are bounded and creation is refused past the cap.
 */
export class MemoryHandoffStore implements HandoffStore {
  readonly kind = "memory" as const;
  readonly #handoffs = new Map<HandoffId, StoredHandoff>();
  readonly #maxBytes: number;
  readonly #idFactory: () => string;
  #usedBytes = 0;

  constructor(maxBytes: number, idFactory: () => string = () => crypto.randomUUID()) {
    this.#maxBytes = maxBytes;
    this.#idFactory = idFactory;
  }

  async put(input: HandoffInput, createdAt = Date.now()): Promise<HandoffId> {
    if (this.#usedBytes + input.blob.size > this.#maxBytes) {
      throw new DocumentEngineError("storage-quota");
    }
    const handoffId = this.#idFactory() as HandoffId;
    if (!HANDOFF_ID_PATTERN.test(handoffId) || this.#handoffs.has(handoffId)) {
      throw new DocumentEngineError("invalid-request");
    }
    // Kept by reference: a Blob cannot be mutated, so the defensive copy a byte array needed
    // would only duplicate the whole PDF for as long as the handoff waits to be claimed.
    this.#handoffs.set(handoffId, {
      createdAt,
      filename: input.filename,
      mimeType: input.mimeType,
      blob: input.blob,
    });
    this.#usedBytes += input.blob.size;
    return handoffId;
  }

  async claim(handoffId: HandoffId): Promise<HandoffRecord | null> {
    const stored = this.#handoffs.get(handoffId);
    if (!stored) return null;
    // Remove before returning so a second claim of the same id sees nothing.
    this.#handoffs.delete(handoffId);
    this.#usedBytes -= stored.blob.size;
    return {
      handoffId,
      createdAt: stored.createdAt,
      filename: stored.filename,
      mimeType: stored.mimeType,
      blob: stored.blob,
    };
  }

  async discard(handoffId: HandoffId): Promise<void> {
    await this.claim(handoffId);
  }

  async touch(handoffId: HandoffId, now = Date.now()): Promise<void> {
    const stored = this.#handoffs.get(handoffId);
    if (stored) stored.createdAt = now;
  }

  async cleanupExpired(now: number, ttlMs: number): Promise<HandoffId[]> {
    const removed: HandoffId[] = [];
    for (const [handoffId, stored] of this.#handoffs) {
      if (now - stored.createdAt > ttlMs) {
        this.#handoffs.delete(handoffId);
        this.#usedBytes -= stored.blob.size;
        removed.push(handoffId);
      }
    }
    return removed;
  }

  async clearAll(): Promise<void> {
    this.#handoffs.clear();
    this.#usedBytes = 0;
  }
}
