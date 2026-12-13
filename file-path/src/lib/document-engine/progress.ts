// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import type { JobProgress } from "./contracts";

/**
 * Rate-limit progress reports without ever losing the last word of a burst.
 *
 * The rate limit is the leading edge of a throttle: the first report in a window goes out and the
 * rest are dropped. On its own that is a defect. A producer whose whole loop runs inside one window
 * — copying the pages of an ordinary document takes a few milliseconds, against a 100 ms window — has
 * its *first* report accepted and every later one dropped, including the one that says it finished,
 * and a reader sees `aria-valuenow="0"` from the first frame of a job to the last, on a job that
 * completed.
 *
 * So a report that **completes its stage** is never rate-limited. That is the trailing edge, and it
 * is written as a condition on the report rather than as a timer for three reasons: a worker whose
 * loop never returns to the task queue would not run a timer until the loop was over anyway; a flush
 * call is one more thing every producer has to remember to make; and this keeps the reporter a pure
 * function of the reports it is handed, which a test can hold it to without faking a scheduler.
 *
 * `completed > lastCompleted` is what stops that exemption becoming a hole. A producer that reports
 * its stage complete over and over would otherwise be exempt every time, and the rate limit would
 * not exist for it at all.
 *
 * And as any progress bar needs: progress never goes backwards within a stage, a stage change is
 * always reported, and a report claiming more than its own total is refused rather than clamped.
 *
 * **This governs message traffic and re-render count, not what the bar means.** A stage's
 * `completed`/`total` is local to that stage, so "all of writing" is not "all of the job"; turning a
 * sequence of stages into the one number a reader watches is the page's job.
 */
export function createMonotonicProgressReporter(
  report: (progress: JobProgress) => void,
  minimumIntervalMs = 100,
  now: () => number = () => performance.now(),
) {
  let lastCompleted = -1;
  let lastStage: JobProgress["stage"] | undefined;
  let lastReportedAt = Number.NEGATIVE_INFINITY;

  return (progress: JobProgress) => {
    if (!Number.isFinite(progress.completed) || progress.completed < 0) return;
    if (progress.total !== undefined && progress.completed > progress.total) return;

    const stageChanged = progress.stage !== lastStage;
    if (!stageChanged && progress.completed < lastCompleted) return;
    const completesStage =
      progress.total !== undefined &&
      progress.completed >= progress.total &&
      progress.completed > lastCompleted;
    const currentTime = now();
    if (!stageChanged && !completesStage && currentTime - lastReportedAt < minimumIntervalMs) {
      return;
    }

    lastStage = progress.stage;
    lastCompleted = progress.completed;
    lastReportedAt = currentTime;
    report(progress);
  };
}
