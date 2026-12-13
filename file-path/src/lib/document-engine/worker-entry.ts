// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { createMonotonicProgressReporter } from "./progress";
import { DocumentEngineError, toSafeDocumentEngineError } from "./errors";
import type {
  WorkerDispatcher,
  WorkerExecuteMessage,
  WorkerInboundMessage,
  WorkerOperation,
  WorkerOutboundMessage,
} from "./worker-protocol";

export type WorkerScopeLike = {
  postMessage(message: WorkerOutboundMessage, transfer?: Transferable[]): void;
};

/**
 * **One task-queue turn between the work ending and the answer going out, so a stop that is already
 * on the wire is heard before the request is called a success**.
 *
 * A worker learns it was cancelled by handling a queued `cancel-request`, and a message is a *task*:
 * it is delivered only when the worker returns to its event loop. A long synchronous stretch of PDF
 * work never reaches the task queue, so an abort queued during it waits. Resuming from
 * `await dispatch(...)` is a *microtask*, and every microtask runs before the next task. So without
 * this the resumption would always win: `signal.aborted` would read `false`, `success` would go out
 * for a request the reader had already stopped, and the `cancel-request` would then abort a
 * controller this handler's `finally` had already dropped out of `active`.
 *
 * `MessageChannel` rather than `setTimeout`, and this is the whole reason the fix is a barrier rather
 * than a delay. A port message and the `cancel-request` the page posts are both queued on the
 * **posted message task source**, and tasks from one task source run in the order they were queued.
 * So a ping queued when the work finishes is guaranteed to run *after* every stop message queued
 * while the work was still going. A timer is a different task source with no such ordering, and a
 * timer long enough to usually win would be the arbitrary wait this is here instead of.
 *
 * Paid once per completed request, not per page, and only where the answer would otherwise be
 * `success`: a request whose signal is already aborted needs no barrier to know it.
 */
function pendingMessagesDelivered(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

export function createWorkerMessageHandler(scope: WorkerScopeLike, dispatch: WorkerDispatcher) {
  const active = new Map<string, { jobId: string; controller: AbortController }>();

  const postCancelled = (message: WorkerExecuteMessage) => {
    scope.postMessage({
      type: "cancelled",
      jobId: message.jobId,
      requestId: message.requestId,
    });
  };

  const execute = async <Operation extends WorkerOperation>(
    message: WorkerExecuteMessage<Operation>,
  ) => {
    if (active.has(message.requestId)) {
      const error = new DocumentEngineError("invalid-request");
      scope.postMessage({
        type: "failure",
        jobId: message.jobId,
        requestId: message.requestId,
        error: { code: error.code, message: error.message },
      });
      return;
    }

    const abortController = new AbortController();
    active.set(message.requestId, { jobId: message.jobId, controller: abortController });
    const reportProgress = createMonotonicProgressReporter((progress) => {
      scope.postMessage({
        type: "progress",
        jobId: message.jobId,
        requestId: message.requestId,
        progress,
      });
    });

    try {
      const result = await dispatch(message.operation, message.payload, {
        jobId: message.jobId,
        requestId: message.requestId,
        signal: abortController.signal,
        reportProgress,
      });
      // The barrier, inside the `try` so `finally` still holds this request in `active` while it
      // runs: the queued `cancel-request` has to find its controller there to abort it.
      if (!abortController.signal.aborted) await pendingMessagesDelivered();
      if (abortController.signal.aborted) {
        postCancelled(message);
      } else {
        scope.postMessage(
          {
            type: "success",
            jobId: message.jobId,
            requestId: message.requestId,
            operation: message.operation,
            payload: result.value,
          },
          result.transfer,
        );
      }
    } catch (error) {
      const safeError = abortController.signal.aborted
        ? new DocumentEngineError("cancelled")
        : toSafeDocumentEngineError(error);
      if (safeError.code === "cancelled") {
        postCancelled(message);
      } else {
        scope.postMessage({
          type: "failure",
          jobId: message.jobId,
          requestId: message.requestId,
          error: {
            code: safeError.code,
            message: safeError.message,
            ...(safeError.renderFailure ? { renderFailure: safeError.renderFailure } : {}),
          },
        });
      }
    } finally {
      active.delete(message.requestId);
    }
  };

  return (event: { data: WorkerInboundMessage }) => {
    const message = event.data;
    if (message.type === "execute") {
      void execute(message);
      return;
    }
    if (message.type === "cancel-request") {
      const request = active.get(message.requestId);
      if (request?.jobId === message.jobId) request.controller.abort();
      return;
    }
    if (message.type === "cancel-job" || message.type === "shutdown") {
      for (const request of active.values()) {
        if (request.jobId === message.jobId) request.controller.abort();
      }
    }
  };
}
