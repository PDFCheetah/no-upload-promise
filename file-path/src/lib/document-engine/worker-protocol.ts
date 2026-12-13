// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { ArtifactHandle, JobId, JobProgress, RequestId, SourceHandle } from "./contracts";
import type { DocumentEngineErrorCode, RenderFailureClass } from "./errors";

/**
 * Feature modules extend this interface with declaration merging. Keeping the
 * request map open lets later adapters add operations without weakening the
 * worker boundary to `any`.
 */
export interface DocumentEngineRequestMap {
  "system:ping": {
    request: { nonce: string };
    response: { nonce: string };
  };
}

export type WorkerOperation = keyof DocumentEngineRequestMap;
export type WorkerRequestPayload<Operation extends WorkerOperation> =
  DocumentEngineRequestMap[Operation]["request"];
export type WorkerResponsePayload<Operation extends WorkerOperation> =
  DocumentEngineRequestMap[Operation]["response"];

export type WorkerExecuteMessage<Operation extends WorkerOperation = WorkerOperation> = {
  type: "execute";
  jobId: JobId;
  requestId: RequestId;
  operation: Operation;
  payload: WorkerRequestPayload<Operation>;
};

export type WorkerControlMessage =
  | { type: "cancel-request"; jobId: JobId; requestId: RequestId }
  | { type: "cancel-job"; jobId: JobId }
  | { type: "shutdown"; jobId: JobId };

export type WorkerInboundMessage = WorkerExecuteMessage | WorkerControlMessage;

export type WorkerProgressMessage = {
  type: "progress";
  jobId: JobId;
  requestId: RequestId;
  progress: JobProgress;
};

export type WorkerSuccessMessage<Operation extends WorkerOperation = WorkerOperation> = {
  type: "success";
  jobId: JobId;
  requestId: RequestId;
  operation: Operation;
  payload: WorkerResponsePayload<Operation>;
};

export type WorkerFailureMessage = {
  type: "failure";
  jobId: JobId;
  requestId: RequestId;
  error: { code: DocumentEngineErrorCode; message: string; renderFailure?: RenderFailureClass };
};

export type WorkerCancelledMessage = {
  type: "cancelled";
  jobId: JobId;
  requestId: RequestId;
};

export type WorkerOutboundMessage =
  WorkerProgressMessage | WorkerSuccessMessage | WorkerFailureMessage | WorkerCancelledMessage;

export type TransferableResult<Value> = {
  value: Value;
  transfer: Transferable[];
};

export type WorkerDispatcher = <Operation extends WorkerOperation>(
  operation: Operation,
  payload: WorkerRequestPayload<Operation>,
  context: {
    jobId: JobId;
    requestId: RequestId;
    signal: AbortSignal;
    reportProgress: (progress: JobProgress) => void;
  },
) => Promise<TransferableResult<WorkerResponsePayload<Operation>>>;

export type StoredInputReference = { source: SourceHandle };
export type StoredOutputReference = { artifact: ArtifactHandle };

export function isWorkerOutboundMessage(value: unknown): value is WorkerOutboundMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.jobId !== "string" || typeof candidate.requestId !== "string") return false;
  if (candidate.type === "cancelled") return true;
  if (candidate.type === "progress")
    return Boolean(candidate.progress && typeof candidate.progress === "object");
  if (candidate.type === "success")
    return typeof candidate.operation === "string" && "payload" in candidate;
  if (candidate.type !== "failure" || !candidate.error || typeof candidate.error !== "object") {
    return false;
  }
  const error = candidate.error as Record<string, unknown>;
  return typeof error.code === "string" && typeof error.message === "string";
}
