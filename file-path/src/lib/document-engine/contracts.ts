// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

export type Brand<Value, Name extends string> = Value & { readonly __brand: Name };

export type JobId = Brand<string, "JobId">;
export type RequestId = Brand<string, "RequestId">;
export type SourceHandle = Brand<string, "SourceHandle">;
export type ArtifactHandle = Brand<string, "ArtifactHandle">;
export type ByteCount = Brand<number, "ByteCount">;

export type IdFactory = () => string;

export function createOpaqueId<Id extends string>(
  factory: IdFactory = () => crypto.randomUUID(),
): Id {
  return factory() as Id;
}

export function asByteCount(value: number): ByteCount {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Byte counts must be non-negative safe integers.");
  }
  return value as ByteCount;
}

export type LocalArtifact = {
  id: ArtifactHandle;
  mimeType: string;
  size: ByteCount;
  storage: "opfs" | "memory";
};

export type JobContext = {
  jobId: JobId;
  requestId: RequestId;
  signal: AbortSignal;
  reportProgress: (progress: JobProgress) => void;
};

export type JobProgressStage =
  "reading" | "inspecting" | "rendering" | "writing" | "validating" | "packaging" | "cleaning-up";

export type JobProgress = {
  stage: JobProgressStage;
  completed: number;
  total?: number;
  item?: number;
};
