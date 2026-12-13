// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { DocumentEngineError } from "./errors";

/**
 * **Whether this origin is working on someone's document right now.**
 *
 * `Delete local files` wipes every job's scratch and output for this origin. Firing it while
 * something is writing into that same storage destroys the document the reader is waiting for, so
 * the control has to be unavailable for as long as that work is in flight — which means something
 * has to be able to answer the question.
 *
 * Asking every tool page to remember to say so is not a guarantee; it is one chance to forget per
 * page. This is the guarantee, and it is opened at **every point that writes the reader's bytes into
 * local scratch**: where a tool's export runs, where a chosen document's bytes are written into the
 * job store, and where a preview reserves its job directory and parses the file. The last is held
 * from the first synchronous statement of the load, because a store and a worker have to be created
 * first and those seconds are part of the same load.
 *
 * A tool that forgets to say it is busy is still covered; a tool that has not been written yet is
 * covered the moment it loads or exports a document. A document handed over from another tool never
 * touches file intake and is covered too.
 *
 * **It is a count, not a flag.** One export can run several jobs (one per output, then one to package
 * them), an import can overlap the export it feeds, and a load registers a preview and a staging
 * write back to back. A flag would be cleared by whichever finished first while the other was still
 * writing.
 *
 * **What it deliberately does not count is a document merely being open.** A loaded preview stays
 * open indefinitely and a thumbnail render is background work that comes and goes with scrolling;
 * counting either would leave the control disabled for as long as a document is open, which is
 * exactly when a privacy-minded reader most wants it. Wiping then is allowed, and it closes the
 * document it just invalidated.
 *
 * The page shells still pass their own `busy`, which covers the part no engine call can see: the
 * file intake that runs before any of these are reached. Removing it would leave that intake
 * unguarded.
 *
 * ---
 *
 * **The count alone is one tab's answer to an origin-wide question.** OPFS belongs to the origin,
 * not to the tab that wrote it: a reader exporting in tab A can open this disclosure in tab B,
 * where the count is zero, and wipe the scratch tab A is writing into.
 *
 * ---
 *
 * **Two locks, because there are two questions.** A rule applied per caller, when the callers
 * cannot all be enumerated, always leaves another storage path holding no registration. So the
 * questions are separated, and only one of them is still asked per caller:
 *
 * - {@link LOCAL_WORK_LOCK} — *"is an operation in flight?"*. Taken **shared** by
 *   {@link beginLocalJob}, held for the length of an export, a load or a staging write, and read by
 *   {@link isAnyLocalJobRunning}, which is what decides whether the panel offers the action at all.
 *   This one stays per-operation, because an operation is what it is about: a hold taken per byte
 *   access would fall back to zero between two reads of the same export and hand the wipe exactly
 *   the gap it exists to deny.
 * - {@link LOCAL_DATA_LOCK} — *"may these bytes be touched?"*. Taken **shared, and awaited**, by
 *   {@link withLocalDataAccess} around every single job-store and handoff-store access, and
 *   **exclusively** by the wipe for its whole length. No caller opts in: `createJobStore` and
 *   `createHandoffStore` wrap what they return, and a test enforces that they are the only way to
 *   obtain a store. A path nobody has thought of is covered because it cannot reach the bytes
 *   without going through the door.
 *
 * That split is what lets the count stay synchronous — declaring intent cannot block the frame a
 * load starts in — while the access that actually matters waits for a grant. It also closes the
 * hole a fire-and-forget shared request leaves: `beginLocalJob` does not await its own grant, and
 * does not need to, because the bytes are gated separately.
 *
 * ---
 *
 * **And a third thing, for the joins between them** ({@link openLocalJobHandover}).
 *
 * Neither lock can help where a piece of work *hands over* to the next one, because a handover
 * touches no bytes and is not itself an operation. A tool that takes a file in from a handler that
 * only queues it, and stages it from a React effect one commit later, has its handler's
 * registration close at the join and, for the length of that commit, the origin says it is at rest.
 * That gap measures under 2 ms — small, real, and enough for a wipe confirmed in another tab to be
 * granted in the middle of someone choosing a file.
 *
 * The remedy is deliberately **not** a "still mid-staging" flag per component. Tools that take
 * several files have partial failures, aborted batches, removed entries and password retries, and a
 * flag that sticks true on one of those paths withdraws `Delete local files` for the rest of the
 * tab's life — the worst thing this surface can do. So the handover is a registration whose release
 * is **structural**: it is closed by the work that adopts it, from inside {@link beginLocalJob}, and
 * by a lease if that work never comes. Nothing remembers to end it, so nothing can forget.
 *
 * The wipe takes the work lock with `ifAvailable` first, so it is **refused** rather than queued when
 * any tab has an operation open; then it takes the data lock exclusively, which **drains** the
 * accesses already in flight and, because Web Locks queues are FIFO, blocks every one that starts
 * afterwards until it is done.
 *
 * A lock dies with the tab that held it, so a crashed or closed tab cannot strand the control the way
 * a flag in shared storage would.
 *
 * **And the wipe is work too**, which is the same guard read backwards. For as long as a deletion
 * is in flight, {@link beginLocalJob} refuses in this tab and every store access is refused
 * outright rather than queued, so nothing waits on a wipe it is inside.
 *
 * **Where the lock is missing**, the wipe goes ahead and says so first. Reporting such a browser
 * permanently busy would be a refusal nothing can lift, which is not a conservative default but a
 * control the reader can never use — and its way out, close your other tabs, could not change the
 * answer, because the answer is feature detection rather than a fact about their tabs. So the count
 * is the whole truth there, the wipe runs uncoordinated, and {@link isLocalDataWipeUncoordinated}
 * tells the confirmation to say what it cannot promise. A false "busy" costs a confirmed action one
 * retry only if something can end it; a permanent one costs the feature.
 *
 * Deliberately free of React and of any store import, so it stays a leaf both the engine and a
 * component can depend on. Its one import is `./errors`.
 */

/**
 * The lock an *operation* holds: an export, a load, a staging write, a handoff.
 *
 * Read by {@link isAnyLocalJobRunning} to decide whether the wipe is offered, and taken exclusively
 * with `ifAvailable` by the wipe so that it refuses rather than queues. Deliberately not the lock
 * individual byte accesses take — see the module comment.
 *
 * Exported so a test can name the same lock the product does, rather than restate the string and
 * pass against a typo.
 */
export const LOCAL_WORK_LOCK = "pdfcheetah-local-document-work";

/**
 * The lock a *byte access* holds, for the length of one store call, and the wipe holds exclusively
 * for its whole length.
 *
 * Nothing takes this by choice: it is taken by the guard both store factories wrap their stores in.
 */
export const LOCAL_DATA_LOCK = "pdfcheetah-local-document-data";

/**
 * How long the wipe will wait for accesses already in flight to drain before giving up.
 *
 * Without a bound, one tab stuck mid-write leaves a confirmed deletion spinning forever. With one,
 * the reader is told the device is still working and the same button works a moment later, which is
 * the failure this module prefers everywhere else too. Generous enough that an ordinary large OPFS
 * write finishes inside it.
 */
const DRAIN_TIMEOUT_MS = 15_000;

/**
 * How often an expanded `Local files on this device` panel re-asks the origin.
 *
 * Paid only while that panel is open, which is the only place the answer is rendered — everything
 * else reads the free, synchronous {@link isLocalJobRunning}. It is not the guard: the guard is
 * {@link runWithExclusiveLocalData}, which asks at the instant of the wipe. This is how quickly the
 * offer catches up with another tab, and it is short because a whole export in that other tab can
 * take under half a second.
 */
const ORIGIN_POLL_MS = 250;

/**
 * How long an unclaimed handover holds its registration before releasing itself.
 *
 * **This is the leak bound, not the mechanism.** What closes the seam is the claim:
 * {@link beginLocalJob} adopts every open handover *after* opening its own registration, so at the
 * join the count goes up before it comes down and never passes through zero. The lease is only what
 * happens when the work never arrives — a component unmounted mid-intake, an entry the reader
 * removed before it could load — and it is what keeps a handover from becoming the failure this
 * module refuses to ship: a control withdrawn for the rest of the tab's life by a flag nobody clears.
 *
 * The window it has to cover is one React commit, measured at under 2 ms. Two seconds is three orders
 * of magnitude of headroom for a cold phone, and short enough that an unclaimed handover reads as a
 * moment's wait rather than as a control the reader has lost.
 */
export const LOCAL_JOB_HANDOVER_LEASE_MS = 2_000;

const listeners = new Set<() => void>();

/**
 * The handovers open in this tab, each one a registration waiting for the work that will adopt it.
 *
 * A set of closers rather than of records: closing is the only thing anything ever does to one, it
 * is idempotent, and it removes itself from here.
 */
const handovers = new Set<() => void>();

/** How many pieces of work are open in this tab. Zero means this tab is at rest. */
let running = 0;

/** True while a deletion this tab started is between its first byte and its last. */
let deleting = false;

/**
 * The last origin-wide answer, or the conservative one while nobody has asked yet.
 *
 * Starts and returns to `true` deliberately: an unpolled value is a stale value, and the direction a
 * stale value must fail in is "unavailable".
 */
let originBusy = true;
let originWatchers = 0;
let originPoll: ReturnType<typeof setInterval> | null = null;

/**
 * The parts of `navigator` this module uses, named so a test can hand in its own without patching a
 * global and so the module compiles where `LockManager` is not in the lib.
 */
type LockRequestOptions = {
  readonly mode: "shared" | "exclusive";
  readonly ifAvailable?: boolean;
  readonly signal?: AbortSignal;
};
type LockManagerLike = {
  request: <T>(
    name: string,
    options: LockRequestOptions,
    callback: (lock: unknown) => Promise<T>,
  ) => Promise<T>;
  query: () => Promise<{
    readonly held?: readonly { readonly name?: string }[];
    readonly pending?: readonly { readonly name?: string }[];
  }>;
};
export type LocalJobNavigator = {
  readonly locks?: Partial<LockManagerLike>;
  readonly storage?: { readonly getDirectory?: unknown };
};

function lockManagerOf(navigatorValue: LocalJobNavigator | undefined): LockManagerLike | null {
  const locks = navigatorValue?.locks;
  if (typeof locks?.request !== "function" || typeof locks.query !== "function") return null;
  return locks as LockManagerLike;
}

/**
 * Whether this origin has storage another tab could be sharing, probed exactly as
 * `createJobStore` probes it before choosing OPFS over a per-tab memory store.
 */
function hasOriginWideStorage(navigatorValue: LocalJobNavigator | undefined): boolean {
  return typeof navigatorValue?.storage?.getDirectory === "function";
}

function currentNavigator(): LocalJobNavigator | undefined {
  return globalThis.navigator as LocalJobNavigator | undefined;
}

/** True while at least one local job, load, staging write or wipe is running **in this tab**. */
export function isLocalJobRunning(): boolean {
  return running > 0 || deleting;
}

/** True while a deletion started in this tab has not finished. */
export function isLocalDataDeletionInFlight(): boolean {
  return deleting;
}

/**
 * Watch for this tab going busy or going back to rest.
 *
 * Shaped for `useSyncExternalStore`: the listener takes no argument and the caller re-reads
 * {@link isLocalJobRunning}. Returns the unsubscribe.
 */
export function subscribeToLocalJobActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Record that a job has started, and hand back the function that records it finishing.
 *
 * The returned function is idempotent, so a caller that ends the same job twice — a `finally` that
 * also runs down an error path, say — cannot drive the count negative and strand the delete control
 * as permanently available while a later job runs.
 *
 * **Throws while this tab is deleting its local files.** Every caller writes into the storage the
 * wipe is emptying, so starting one then is the race this registry exists to prevent, seen from the
 * other side. It throws rather than waits because the scratch the work would have read is the
 * scratch that is going: an export resumed after the wipe would fail on a missing source and report
 * the browser's storage as broken, which is the wrong cause. Refused before anything is registered
 * or transitioned, so a caller has nothing to unwind.
 */
export function beginLocalJob(): () => void {
  if (deleting) throw new DocumentEngineError("local-data-deleting");
  const end = openRegistration();
  // **The claim**. A handover is released by the work that adopts it, and only once that work is
  // registered — which is why this is here and not at any call site. Opening first and closing
  // second is the whole guarantee: the count goes 1 → 2 → 1 across the join instead of 1 → 0 → 1,
  // so there is no instant at which the origin says it is at rest.
  //
  // Every open handover retires together rather than one per registration. They are siblings — two
  // files chosen at once open two — and adopting them one at a time would leave the second sitting
  // out its lease with nothing else coming, withdrawing the control for seconds after the load it was
  // about had already started.
  //
  // **It is deliberately unscoped.** Adoption asks nothing about which work opened a handover or
  // what it was waiting for, so *any* registration adopts *every* open one. Every caller of this
  // function is an export, a load, a staging write, a claim or an intake, and none of them runs and
  // finishes inside one React commit, so none can use up a handover before the load it waits for.
  // That holds only while it stays true: **a new short-lived registration on the intake path is the
  // one thing that can quietly reopen this gap**, by adopting a handover and closing before the load
  // it was waiting for has registered.
  adoptHandovers();
  return end;
}

/**
 * Open one registration and hand back its release. The mechanism under {@link beginLocalJob} and
 * {@link openLocalJobHandover}, without the claim — a handover opening its own registration must not
 * adopt itself, or the set would empty on the way in.
 */
function openRegistration(): () => void {
  running += 1;
  if (running === 1) notify();
  const releaseOriginHold = holdOriginWorkLock();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    running -= 1;
    releaseOriginHold();
    if (running === 0 && !deleting) notify();
  };
}

/**
 * **Stay registered across a handover to the effect this handler feeds**.
 *
 * For a handler that stages the file itself there is nothing here to solve: something is already
 * registered when the handler returns. A tool whose handler only queues the file has its load start
 * a React commit later in a child's mount effect, so its handler returns with the count back at zero
 * and the origin saying it is at rest while a document is on its way into local scratch.
 *
 * Calling this as the last thing such a handler does keeps the registration open across that commit.
 * It is released by whichever of these happens first, and **both are structural** — neither is a
 * component remembering to lower a flag:
 *
 * - the work adopts it: the next {@link beginLocalJob} in this tab closes every open handover, from
 *   inside, after its own registration is up. This is the mechanism, and it is exact — there is no
 *   instant between the two at which a wipe could be granted.
 * - the lease expires: {@link LOCAL_JOB_HANDOVER_LEASE_MS} later, if the work never came. This is
 *   the bound, not the mechanism. It is what makes a handover impossible to leak, which matters more
 *   than the window it covers: a leaked registration is worse than the race it closes.
 *
 * The promise it returns settles at that same moment, so an intake or handoff hook that awaits its
 * handler's return value also keeps its *own* `staging` true for the length of the handover. Nothing
 * has to await it for the registration to work; the promise is a convenience for the two hooks that
 * already await what their handler returns.
 *
 * **It never throws**, unlike {@link beginLocalJob}. Its callers are event handlers whose returned
 * promise is awaited by a hook that is itself called with `void`, so a rejection here would be an
 * unhandled one and the reader's batch would disappear with nothing on screen. While this tab is
 * deleting there is also nothing to protect: the wipe already holds the origin, and the staging that
 * would have adopted this is going to be refused by `beginLocalJob` anyway.
 */
export function openLocalJobHandover(): Promise<void> {
  if (deleting) return Promise.resolve();
  const endRegistration = openRegistration();
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let lease: ReturnType<typeof setTimeout> | null = null;
  const close = (): void => {
    // Idempotent through the set: adopting and the lease can both reach a handover, and a second
    // close must not decrement the count a second time.
    if (!handovers.delete(close)) return;
    if (lease !== null) clearTimeout(lease);
    endRegistration();
    settle();
  };
  handovers.add(close);
  lease = setTimeout(close, LOCAL_JOB_HANDOVER_LEASE_MS);
  return settled;
}

function adoptHandovers(): void {
  // Copied first: closing one removes it from the set being walked.
  for (const close of [...handovers]) close();
}

/**
 * Take {@link LOCAL_WORK_LOCK} in shared mode for as long as this registration is open.
 *
 * Shared with every other tab's work and blocking only against the exclusive hold a wipe takes, so
 * two tabs exporting at once are not serialised by this — the lock is how they are *seen*, not a
 * queue they wait in. Requested rather than awaited: {@link beginLocalJob} has to stay synchronous
 * so the tab's own count is right in the frame the load starts, and a grant that arrives late (or
 * never, because the job ended first) costs nothing — releasing an ungranted request just withdraws
 * it.
 */
function holdOriginWorkLock(): () => void {
  const locks = lockManagerOf(currentNavigator());
  if (!locks) return () => {};
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  void locks
    .request(LOCAL_WORK_LOCK, { mode: "shared" }, () => held)
    .catch(() => {
      // A browser that refuses the lock leaves the tab-local count, which is still true of this tab.
    });
  return () => release();
}

/**
 * Whether **any tab on this origin** is working on a document.
 *
 * Pending requests count as work: a shared hold queued behind something else has not been granted
 * yet, but the tab that asked for it is about to write.
 *
 * A browser with no lock manager answers with this tab's count, which is all it can honestly say.
 * See {@link isLocalDataWipeUncoordinated} for what is done with that instead of refusing.
 */
export async function isAnyLocalJobRunning(
  navigatorValue: LocalJobNavigator | undefined = currentNavigator(),
): Promise<boolean> {
  if (running > 0 || deleting) return true;
  const locks = lockManagerOf(navigatorValue);
  if (!locks) return false;
  try {
    const snapshot = await locks.query();
    const entries = [...(snapshot.held ?? []), ...(snapshot.pending ?? [])];
    return entries.some((entry) => entry.name === LOCAL_WORK_LOCK);
  } catch {
    // Asked and not answered is not the same as "at rest".
    return true;
  }
}

/**
 * Watch the origin, not just this tab. Shaped for `useSyncExternalStore` alongside
 * {@link isOriginLocalJobRunning}.
 *
 * Polled rather than pushed because Web Locks has no change event, and only while something is
 * watching — which is only while the destructive panel is expanded. Everything else on the page keeps
 * reading the free synchronous count.
 */
export function subscribeToOriginLocalJobActivity(listener: () => void): () => void {
  listeners.add(listener);
  originWatchers += 1;
  if (originWatchers === 1) startOriginPoll();
  return () => {
    listeners.delete(listener);
    originWatchers -= 1;
    if (originWatchers === 0) stopOriginPoll();
  };
}

/** The last origin-wide answer, ORed with this tab's own, which is always current. */
export function isOriginLocalJobRunning(): boolean {
  return running > 0 || deleting || originBusy;
}

function startOriginPoll(): void {
  if (originPoll !== null) return;
  const probe = (): void => {
    void isAnyLocalJobRunning().then((busy) => {
      if (busy === originBusy) return;
      originBusy = busy;
      notify();
    });
  };
  probe();
  originPoll = setInterval(probe, ORIGIN_POLL_MS);
}

function stopOriginPoll(): void {
  if (originPoll !== null) clearInterval(originPoll);
  originPoll = null;
  // Nobody is asking, so the next reader must not be handed an answer from the last time somebody
  // was.
  originBusy = true;
}

/**
 * Run the local-data wipe with the origin to itself, or refuse.
 *
 * The exclusive hold is what makes "the wipe cannot run while work is in flight" true of the origin
 * rather than of one tab: `ifAvailable` grants only when no shared hold from any tab is held or
 * queued, so a wipe confirmed in tab B while tab A is exporting is refused instead of ordered behind
 * it. Refusing is the right shape for a destructive action — the reader is told their other tab is
 * busy and can decide — where waiting would leave a confirmed wipe apparently hung and then fire it
 * at a moment they are no longer watching.
 *
 * While it holds, {@link beginLocalJob} refuses in this tab, so the page cannot start an export, a
 * load or a staging write into storage that is being emptied.
 *
 * **A browser with no lock manager still deletes.** A permanent refusal is not a conservative
 * default, it is a control the reader can never use — and a refusal offering a recovery ("close your
 * other tabs and try again") could not change the answer, because the answer is feature detection and
 * not a fact about their tabs. So the wipe runs uncoordinated, and
 * {@link isLocalDataWipeUncoordinated} is what lets the confirmation say so first.
 *
 * @throws {Error} with a message written for the reader when the origin is busy.
 */
export async function runWithExclusiveLocalData<T>(
  task: () => Promise<T>,
  navigatorValue: LocalJobNavigator | undefined = currentNavigator(),
): Promise<T> {
  if (deleting || running > 0) throw new Error(BUSY_MESSAGE);
  const locks = lockManagerOf(navigatorValue);
  if (!locks) return await runAsDeletion(task, null);
  const outcome = await locks.request<{ granted: boolean; value?: T }>(
    LOCAL_WORK_LOCK,
    { mode: "exclusive", ifAvailable: true },
    async (lock) => {
      if (!lock) return { granted: false };
      // Re-read this tab synchronously on the way in. `beginLocalJob` is synchronous, so it could
      // have run in the turn between the check above and this grant; from here on it refuses,
      // because `runAsDeletion` raises the flag before it awaits anything.
      if (running > 0) return { granted: false };
      // No operation is open anywhere. What can still be in flight is an individual store access —
      // including one from a tab whose registration never reached the lock manager — so the wipe
      // waits for the data lock rather than assuming. The queue is FIFO, so this both drains what
      // is running and blocks what starts next, for as long as the wipe holds it.
      return { granted: true, value: await runAsDeletion(task, locks) };
    },
  );
  if (!outcome.granted) throw new Error(BUSY_MESSAGE);
  return outcome.value as T;
}

/**
 * The reason a wipe did not happen, said in the reader's terms.
 *
 * The page shows the message as the failure, so it has to name the state and the way out rather than
 * a lock. Nothing is deleted before it is thrown, and the way out it names is one the reader can
 * actually take: wait, and the same button works.
 */
const BUSY_MESSAGE =
  "Nothing was deleted: this device is still working on a document, here or in another tab. Wait for it to finish and try again.";

/**
 * Whether a wipe on this browser would go ahead **without** being able to check the origin's other
 * tabs, in a browser whose storage those tabs could be sharing.
 *
 * Both halves are needed. No lock manager and no `navigator.storage.getDirectory` means the job
 * store is per-tab memory that dies with the page, so there is nothing for another tab to lose and
 * nothing to warn about. No lock manager **with** that storage is the real gap, and the only shipped
 * combination that reaches it is Safari 15.2–15.3: OPFS landed in 15.2 and Web Locks in 15.4, so
 * there is a two-release band with one and not the other. Chrome and Firefox both shipped Web Locks
 * years before OPFS and can never be here. It is also where an extension or a hardened profile has
 * removed `navigator.locks`, which no version table predicts.
 *
 * The wipe is allowed either way. What this changes is what the confirmation says before it: a
 * statement the reader can act on, rather than a refusal that pretends closing tabs would help.
 */
export function isLocalDataWipeUncoordinated(
  navigatorValue: LocalJobNavigator | undefined = currentNavigator(),
): boolean {
  return lockManagerOf(navigatorValue) === null && hasOriginWideStorage(navigatorValue);
}

/**
 * Raise the deletion flag and run the task with {@link LOCAL_DATA_LOCK} to itself.
 *
 * The flag is what refuses this tab's own registrations and store accesses, synchronously. The lock
 * is what reaches the tabs the flag cannot: an access that has already started keeps the wipe
 * waiting, and one that starts afterwards waits for the wipe. The flag is raised **before** the
 * lock is requested, so nothing in this tab slips into the gap while the grant is in flight.
 */
async function runAsDeletion<T>(task: () => Promise<T>, locks: LockManagerLike | null): Promise<T> {
  deleting = true;
  notify();
  try {
    if (!locks) return await task();
    const drain = drainSignal();
    return await locks.request(
      LOCAL_DATA_LOCK,
      { mode: "exclusive", ...(drain ? { signal: drain } : {}) },
      async () => await task(),
    );
  } catch (error) {
    // A drain that timed out is not a deletion failure; it is the origin still being busy, which is
    // the answer the reader already knows how to act on.
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(BUSY_MESSAGE, { cause: error });
    }
    throw error;
  } finally {
    deleting = false;
    notify();
  }
}

function drainSignal(): AbortSignal | undefined {
  const timeout = (AbortSignal as { timeout?: (ms: number) => AbortSignal }).timeout;
  return typeof timeout === "function" ? timeout.call(AbortSignal, DRAIN_TIMEOUT_MS) : undefined;
}

/**
 * Run one origin-scoped storage access with the origin's permission.
 *
 * This is the door every job-store and handoff-store read, write and claim goes through, put there
 * by the guard both store factories wrap their stores in rather than by any caller remembering to
 * ask. It is deliberately **per access and awaited**, which is what {@link beginLocalJob} cannot be:
 * a byte access can afford a grant, and a load frame cannot.
 *
 * Refuses outright, rather than waiting, while this tab is the one deleting — waiting there would be
 * waiting on ourselves.
 */
export async function withLocalDataAccess<T>(
  run: () => Promise<T>,
  navigatorValue: LocalJobNavigator | undefined = currentNavigator(),
): Promise<T> {
  if (deleting) throw new DocumentEngineError("local-data-deleting");
  const locks = lockManagerOf(navigatorValue);
  if (!locks) return await run();
  return await locks.request(LOCAL_DATA_LOCK, { mode: "shared" }, async () => {
    // A wipe this tab started while the grant was pending would have taken the lock exclusively, so
    // reaching here means it has finished — but the flag is cheap and says so without relying on
    // that reasoning holding for every future caller.
    if (deleting) throw new DocumentEngineError("local-data-deleting");
    return await run();
  });
}

function notify(): void {
  // Copied first: a listener that unsubscribes itself while being notified must not skip the next
  // one in the set.
  for (const listener of [...listeners]) listener();
}
