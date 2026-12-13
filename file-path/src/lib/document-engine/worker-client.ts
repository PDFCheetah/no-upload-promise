// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { JobId, JobProgress, RequestId } from "./contracts";
import { createOpaqueId } from "./contracts";
import { DocumentEngineError, isRenderFailureClass } from "./errors";
import {
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  inactivityBudgetForSource,
  startInactivityWatchdog,
} from "./watchdog";
import {
  isWorkerOutboundMessage,
  type WorkerInboundMessage,
  type WorkerOperation,
  type WorkerRequestPayload,
  type WorkerResponsePayload,
} from "./worker-protocol";

type MessageEventLike = { data: unknown };
/**
 * What a worker's `error` listener is handed: a plain `Event` when its script never loaded, an
 * `ErrorEvent` when code inside it threw. Typed loosely so a test can stand in for either.
 */
type ErrorEventLike = Event | { readonly message?: unknown; readonly error?: unknown };

/**
 * Whether an `error` event fired at a `Worker` reports code that ran and threw, rather than a script
 * that never ran.
 *
 * The HTML standard fires a plain `Event` at the `Worker` when its script, or a module in its static
 * graph, cannot be fetched, and an `ErrorEvent` — with a message, a file and a line — for an
 * exception nothing inside the worker caught. Where `ErrorEvent` does not exist (Node, under test)
 * the event is read by its shape instead: a plain `Event` has neither a `message` nor an `error`.
 */
function reportsRuntimeError(event: unknown): boolean {
  if (typeof ErrorEvent !== "undefined" && event instanceof ErrorEvent) return true;
  if (!event || typeof event !== "object") return false;
  return typeof (event as { message?: unknown }).message === "string" || "error" in event;
}

/**
 * The code an `error` event at a worker stands for.
 *
 * `worker-load-failed` only for a plain `Event` that arrives **before the worker has said anything**:
 * a worker that has posted a message has loaded, so whatever ends it later is a crash. Telling the
 * two apart matters to the reader: a script the network failed to deliver is not a fault in their
 * file or their device.
 *
 * Exported for the workers that keep their own `error` handler rather than a
 * {@link DocumentWorkerClient}.
 */
export function workerErrorCode(
  event: unknown,
  heardFromWorker: boolean,
): "worker-load-failed" | "worker-crashed" {
  return !heardFromWorker && !reportsRuntimeError(event) ? "worker-load-failed" : "worker-crashed";
}

export type WorkerLike = {
  postMessage(message: WorkerInboundMessage, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  addEventListener(type: "error", listener: (event: ErrorEventLike) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "error", listener: (event: ErrorEventLike) => void): void;
  terminate(): void;
};

type PendingRequest = {
  operation: WorkerOperation;
  resolve: (value: unknown) => void;
  reject: (error: DocumentEngineError) => void;
  onProgress?: (progress: JobProgress) => void;
  removeAbortListener?: () => void;
  /** Restart the silence timer. Called on every progress message for this request. */
  touchWatchdog?: () => void;
  /** Stop the silence timer, on settle or on terminate. */
  clearWatchdog?: () => void;
};

type ExecuteOptions = {
  signal?: AbortSignal;
  transfer?: Transferable[];
  onProgress?: (progress: JobProgress) => void;
  requestId?: RequestId;
  /**
   * How long this request may report nothing before the engine decides it is stuck and stops it. See
   * `./watchdog.ts` for why the bound is on silence rather than on total runtime. The base: what this
   * request transfers can stretch it (`inactivityBudgetForSource`). Pass `0` to disable, which only
   * tests should do.
   */
  inactivityTimeoutMs?: number;
};

export class DocumentWorkerClient {
  readonly jobId: JobId;
  readonly #worker: WorkerLike;
  readonly #pending = new Map<RequestId, PendingRequest>();
  readonly #onMessage = (event: MessageEventLike) => {
    this.#heardFromWorker = true;
    this.#handleMessage(event.data);
  };
  readonly #onError = (event: ErrorEventLike) => this.#handleCrash(event);
  #terminated = false;
  /** Whether the worker has posted anything at all, which it cannot do unless its script loaded. */
  #heardFromWorker = false;

  constructor(jobId: JobId, worker: WorkerLike) {
    this.jobId = jobId;
    this.#worker = worker;
    worker.addEventListener("message", this.#onMessage);
    worker.addEventListener("error", this.#onError);
  }

  execute<Operation extends WorkerOperation>(
    operation: Operation,
    payload: WorkerRequestPayload<Operation>,
    options: ExecuteOptions = {},
  ): Promise<WorkerResponsePayload<Operation>> {
    if (this.#terminated) return Promise.reject(new DocumentEngineError("worker-crashed"));
    if (options.signal?.aborted) return Promise.reject(new DocumentEngineError("cancelled"));

    const requestId = options.requestId ?? createOpaqueId<RequestId>();
    if (this.#pending.has(requestId)) {
      return Promise.reject(new DocumentEngineError("invalid-request"));
    }

    return new Promise<WorkerResponsePayload<Operation>>((resolve, reject) => {
      const pending: PendingRequest = {
        operation,
        resolve: (value) => resolve(value as WorkerResponsePayload<Operation>),
        reject,
      };
      if (options.onProgress) pending.onProgress = options.onProgress;

      // The watchdog. A request that has said nothing for its budget is not slow, it is stuck —
      // every adapter reports per source, per page and per write. Terminating the worker rather
      // than only rejecting is deliberate: a worker that stopped answering cannot be trusted to
      // have stopped *working*, and leaving it running is how a decompression bomb keeps eating
      // the device after the reader has been told the job failed.
      const base = options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
      if (base > 0) {
        // Read here, before `postMessage` detaches them. A tool that transfers its document gets a
        // budget that follows the file without saying so. Other transfers (pictures, a zip's
        // entries) only lengthen the leash, within the cap; a tool that clones passes its own base.
        const budget = inactivityBudgetForSource(
          base,
          (options.transfer ?? []).reduce<number>(
            (total, item) => total + (item instanceof ArrayBuffer ? item.byteLength : 0),
            0,
          ),
        );
        const watchdog = startInactivityWatchdog(budget, () => {
          if (!this.#pending.has(requestId)) return;
          this.terminate(new DocumentEngineError("worker-timeout"));
        });
        pending.touchWatchdog = watchdog.touch;
        pending.clearWatchdog = watchdog.clear;
      }

      if (options.signal) {
        const cancel = () => {
          this.#worker.postMessage({ type: "cancel-request", jobId: this.jobId, requestId });
        };
        options.signal.addEventListener("abort", cancel, { once: true });
        pending.removeAbortListener = () => options.signal?.removeEventListener("abort", cancel);
      }

      this.#pending.set(requestId, pending);
      try {
        this.#worker.postMessage(
          { type: "execute", jobId: this.jobId, requestId, operation, payload },
          options.transfer,
        );
      } catch (error) {
        this.#pending.delete(requestId);
        pending.clearWatchdog?.();
        pending.removeAbortListener?.();
        reject(new DocumentEngineError("invalid-request", undefined, { cause: error }));
      }
    });
  }

  /**
   * Ask the worker to abandon every request for this job, and wait for what is in flight to
   * settle. The worker is left running.
   *
   * `cancel-job` aborts each active request and shuts nothing down (`worker-entry.ts`), so a
   * caller whose worker holds state worth keeping across a cancel calls this instead of
   * {@link cancelJob}. Requests that were still queued behind the long one are reached as well: the
   * worker registers a request the moment it dispatches the message, and messages are handled in the
   * order they were posted, so everything posted before this call is in the worker's active set when
   * the abort arrives.
   *
   * Waiting is bounded rather than guaranteed: a request whose work cannot be interrupted answers
   * when it answers, and `timeoutMs` is how long this is willing to watch for it.
   */
  async stopAll(timeoutMs = 2_000): Promise<void> {
    if (this.#terminated) return;
    this.#worker.postMessage({ type: "cancel-job", jobId: this.jobId });
    if (this.#pending.size > 0) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearInterval(interval);
          clearTimeout(timeout);
          resolve();
        };
        const interval = setInterval(() => {
          if (this.#pending.size === 0) finish();
        }, 10);
        const timeout = setTimeout(finish, timeoutMs);
        const check = () => {
          if (this.#pending.size === 0) {
            finish();
          }
        };
        check();
      });
    }
  }

  /** {@link stopAll}, and then the worker itself. Every later `execute` rejects. */
  async cancelJob(timeoutMs = 2_000): Promise<void> {
    if (this.#terminated) return;
    await this.stopAll(timeoutMs);
    this.terminate(new DocumentEngineError("cancelled"));
  }

  /**
   * True once the worker is gone — cancelled, crashed, or stopped by the watchdog — after which
   * every `execute` rejects with `worker-crashed`. A session that holds one client for a document's
   * life reads this to know it has to start a new one, since a crash ends the worker without the
   * session being told.
   */
  get terminated(): boolean {
    return this.#terminated;
  }

  terminate(error = new DocumentEngineError("worker-crashed")): void {
    if (this.#terminated) return;
    this.#terminated = true;
    this.#worker.removeEventListener("message", this.#onMessage);
    this.#worker.removeEventListener("error", this.#onError);
    this.#worker.terminate();
    for (const [requestId, pending] of this.#pending) {
      pending.clearWatchdog?.();
      pending.removeAbortListener?.();
      pending.reject(error);
      this.#pending.delete(requestId);
    }
  }

  #handleMessage(value: unknown) {
    if (!isWorkerOutboundMessage(value) || value.jobId !== this.jobId) return;
    const pending = this.#pending.get(value.requestId);
    if (!pending) return;

    if (value.type === "progress") {
      pending.touchWatchdog?.();
      pending.onProgress?.(value.progress);
      return;
    }

    this.#pending.delete(value.requestId);
    pending.clearWatchdog?.();
    pending.removeAbortListener?.();
    if (value.type === "success") {
      if (value.operation !== pending.operation) {
        pending.reject(new DocumentEngineError("invalid-request"));
      } else {
        pending.resolve(value.payload);
      }
      return;
    }
    if (value.type === "cancelled") {
      pending.reject(new DocumentEngineError("cancelled"));
      return;
    }
    pending.reject(
      new DocumentEngineError(value.error.code, value.error.message, {
        // Stripped rather than trusted: only a value this build knows crosses from the worker.
        renderFailure: isRenderFailureClass(value.error.renderFailure)
          ? value.error.renderFailure
          : undefined,
      }),
    );
  }

  #handleCrash(event: ErrorEventLike) {
    this.terminate(new DocumentEngineError(workerErrorCode(event, this.#heardFromWorker)));
  }
}
