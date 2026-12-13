// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

import { withLocalDataAccess } from "../local-job-activity";

/**
 * **The choke point, on the side of the guarantee that has one**.
 *
 * `Delete local files` is protected from concurrent work by two different mechanisms, and this is
 * the second of them. The first — a registration opened by whatever is doing the work — answers
 * "may the wipe start?", and it has to live at each operation, because the unit it is about is an
 * operation and not a byte:
 *
 * - a registration opened per store call would fire a `navigator.locks` request per call, and
 * - it would fall back to zero between two calls of the same export, handing the exclusive wipe lock
 *   exactly the gap the registration exists to deny it, at finer granularity than before, and
 * - it cannot tell an export's source read from a thumbnail render, and counting renders would
 *   disable the wipe for as long as a document is open — which `local-job-activity` rejects by
 *   design, because that is when a privacy-minded reader most wants it.
 *
 * So registrations stay where they are. This bounds the **other** question — "may this storage
 * access proceed?" That one is not left to each call site, because a rule applied per caller, to a
 * surface with more callers than anyone can enumerate, always misses one.
 *
 * This answers it once, for every caller there is and every caller there will be. Both store
 * factories return a store wrapped in this, and every access it lets through goes via
 * `withLocalDataAccess`, which takes the origin's data lock shared **and waits for the grant**.
 * A wipe holds that lock exclusively for its whole length, so an access already running keeps the
 * wipe waiting and one that starts afterwards waits for the wipe — in any tab, including from code
 * that has never heard of `local-job-activity`.
 *
 * **Why a proxy and not a hand-written wrapper.** A wrapper listing today's methods would leave
 * tomorrow's method unguarded and silently so, which is the exact failure this exists to end. The
 * proxy's guarantee is that a method nobody has written yet is refused by default.
 *
 * **What it deliberately allows.** Removals. The wipe performs `clearAll` on both stores, and a
 * store that refused it would refuse the very operation it is protecting; more generally an
 * operation whose only effect is to remove local data cannot damage a deletion, and refusing one
 * would break the tool clears and startup sweeps that run alongside. So the allowance is stated as a
 * property — "removes and does not read or write" — rather than as a list of exceptions.
 *
 * **What it does not cover**, stated because a named gap is worth more than an implied guarantee.
 * Two things, both bounded:
 *
 * - A browser with no `navigator.locks` has no origin-wide arbitration to offer, so the guard falls
 *   back to this tab's deletion flag. That is the same browser the confirmation already warns is
 *   uncoordinated, for the same reason.
 * - Anything that reaches the two stores' directories (`jobs/`, `handoffs/`) *without* a store.
 *   One thing does, and it only looks: `mayHoldStoredDocuments` (`stored-documents.ts`) asks at
 *   application start whether a store's directory has anything in it, read-only, and removes and
 *   writes nothing. Nothing else does, and an automated test fails if a file outside `storage/`
 *   constructs a store, which is the only way it could start to. Outside those two directories, the
 *   write probe (`opfs-writability.ts`) writes at the OPFS root and the shares
 *   (`src/pwa/share-target.ts`) live in Cache Storage, neither of them behind this guard.
 *
 * What it deliberately does **not** try to cover is which operations count as "the device is busy" —
 * that is the work lock's question, and a thumbnail render is excluded from it on purpose. A render
 * still passes through this door and is still ordered against a wipe; it simply does not withdraw
 * the offer while a reader scrolls.
 */

/**
 * Store methods that only ever remove local data.
 *
 * A test reads this in both directions: a name here that is not a method on either store fails, so
 * the list cannot outlive the API it describes.
 */
const REMOVES_ONLY = new Set(["delete", "clearJob", "clearAll", "cleanupExpired"]);

/**
 * Wrap a store so that reading or writing local data while this tab is deleting it is refused.
 *
 * Applied by `createJobStore` and `createHandoffStore`, which are the only ways product code obtains
 * a store — a test enforces that no file outside `storage/` constructs one directly, so there is no
 * route around this.
 */
export function refusingDuringLocalDataDeletion<Store extends object>(store: Store): Store {
  return new Proxy(store, {
    get(target, property) {
      // `target` rather than the proxy as the receiver: these stores hold `#private` state, and a
      // getter invoked with the proxy as `this` would throw on the first field it touched.
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function" || typeof property !== "string") return value;
      if (REMOVES_ONLY.has(property)) return (value as (...args: never[]) => unknown).bind(target);
      return async (...args: never[]) =>
        await withLocalDataAccess(
          async () =>
            await (Reflect.apply(
              value as (...args: never[]) => unknown,
              target,
              args,
            ) as Promise<unknown>),
        );
    },
  });
}

/** The allowance, exported so a test can hold it against the stores' real method names. */
export const REMOVES_ONLY_METHODS: readonly string[] = [...REMOVES_ONLY];
