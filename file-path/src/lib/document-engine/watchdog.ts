// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * How long a request may go silent before the engine stops it.
 *
 * **This bounds silence, not duration.** A wall-clock cap on total runtime is the obvious reading of
 * "kill it if it takes too long" and it is the wrong control here: the honest budget for a 200-page
 * merge on a slow phone is minutes, so any cap generous enough not to break that device is too
 * generous to catch anything. Silence is the better signal — every stage reports progress per
 * source, per page and per write, so a request that says nothing for a minute is not working slowly,
 * it is stuck.
 *
 * That also makes the failure mode safe in the direction that matters. A slow device keeps
 * reporting and is never killed; a hung parse, an infinite loop in a malformed cross-reference
 * table, or a worker thrashing itself to death on a decompression bomb all stop reporting and are.
 */

/**
 * Progress lands per source while reading, per page while copying and per file while writing, and the
 * longest quiet stretches are parsing a document and saving the finished one. Those are seconds on a
 * 100 MB document on a desktop, not a minute; {@link inactivityBudgetForSource} covers the slower
 * devices, where the same stretches are longer.
 *
 * Sixty seconds is therefore roughly an order of magnitude above the longest legitimate silence,
 * which is the right margin for a control whose false positive is a reader losing work.
 */
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 60_000;

/**
 * Preflight — the preview render that happens immediately after intake, before the reader has done
 * anything. It is the first code to touch a hostile file and the most likely place for a malformed
 * document to hang, so it gets a shorter leash than the export path: the reader is still waiting on
 * a first paint, and a small file's preview that has produced nothing for twenty seconds has failed
 * whether or not it is technically still running. A large file gets longer to open, through
 * {@link inactivityBudgetForSource}, since the reader's wait there is the file's and not a hang.
 */
export const PREFLIGHT_INACTIVITY_TIMEOUT_MS = 20_000;

/** How much later than asked a timer may fire and still mean the page was awake to run it. */
export const LATE_TIMER_SLACK_MS = 5_000;

/** Chrome holds a hidden page's timers to about one a minute, so a pass can honestly take this. */
const THROTTLED_TIMER_MS = 60_000;

/**
 * How much silence earns a request no further wait, however it is spread across hidden time, late
 * timers and returns to the page. Those all earn a job another pass, and without a limit a worker
 * thrashing on a decompression bomb, whose memory pressure makes every timer late, would earn one
 * forever. Checked as each pass ends, so a hang can run on by up to one budget.
 */
const SILENCE_CEILING_MS = 10 * 60_000;
const SILENCE_CEILING_IN_BUDGETS = 4;

/** The most a large source can stretch a budget, as a multiple of it. */
const MAX_BUDGET_MULTIPLE = 5;
const BUDGET_MS_PER_MIB = 1_000;
const MIB = 1024 * 1024;

/**
 * A budget for a request over `sourceBytes`. The quiet stretches, opening a document and saving one,
 * grow with the file, so one figure is either too tight for a large file or too loose for a small
 * one: a second per MiB on top of the base, capped so a stuck job on the largest file is still
 * stopped.
 */
export function inactivityBudgetForSource(baseMs: number, sourceBytes: number): number {
  const scaled = baseMs + Math.ceil(Math.max(0, sourceBytes) / MIB) * BUDGET_MS_PER_MIB;
  return Math.min(scaled, baseMs * MAX_BUDGET_MULTIPLE);
}

function pageIsHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Four passes at the longest budget, ten at the default: room for a few sleeps either way. */
export function silenceCeiling(budgetMs: number): number {
  return Math.max(SILENCE_CEILING_MS, budgetMs * SILENCE_CEILING_IN_BUDGETS);
}

export type InactivityWatchdog = {
  /** The request reported: restart the silence. */
  touch: () => void;
  /** The request settled: stop, and forget the page. */
  clear: () => void;
};

/**
 * Calls `onExpired` once the request has been silent for `budgetMs` of time it could have used.
 *
 * **Silence only counts while the page is awake.** A browser pauses or starves a worker in a hidden
 * tab, and a sleeping laptop stops everything while the clock runs on, so without this a job the
 * reader left for a moment would be reported as stuck the instant they return. So:
 *
 * - a timer that expires while the page is hidden waits again;
 * - coming back to the page restarts the budget, so a job gets its full allowance once it can run;
 * - a timer that fires well past its time slept through it, and also waits again. A worker that is
 *   really stuck leaves the page's own timers on time, so it is still stopped on the next pass.
 *
 * Each pass counts toward {@link silenceCeiling}, by no more than one budget or one throttled
 * timer, so a night's sleep costs a single pass and a real hang is still stopped.
 */
export function startInactivityWatchdog(
  budgetMs: number,
  onExpired: () => void,
): InactivityWatchdog {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let armedAt = 0;
  let countedSilence = 0;
  const ceiling = silenceCeiling(budgetMs);

  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    armedAt = Date.now();
    timer = setTimeout(check, budgetMs);
  };
  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
  const expire = () => {
    clear();
    onExpired();
  };
  const countPass = (now: number) => {
    countedSilence += Math.max(0, Math.min(now - armedAt, Math.max(budgetMs, THROTTLED_TIMER_MS)));
  };
  const check = () => {
    const now = Date.now();
    const late = now - armedAt > budgetMs + LATE_TIMER_SLACK_MS;
    countPass(now);
    if (countedSilence < ceiling && (pageIsHidden() || late)) arm();
    else expire();
  };
  const onVisibilityChange = () => {
    if (pageIsHidden()) return;
    countPass(Date.now());
    if (countedSilence < ceiling) arm();
    else expire();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const touch = () => {
    countedSilence = 0;
    arm();
  };
  touch();
  return { touch, clear };
}
