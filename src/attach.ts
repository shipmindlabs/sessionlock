/**
 * Wiring the lock to an app's lifecycle.
 *
 * React Native's AppState is not imported: it arrives as anything with an
 * addEventListener that hands back a remove function, which is exactly its
 * shape. The same wiring then works with the browser's visibilitychange, or
 * with a fake in a test.
 */

import { SessionLock, type Snapshot } from "./lock.ts";

/** The part of React Native's AppState this needs. */
export type AppStateLike = {
  /**
   * The state the app is in right now, which React Native already exposes. A
   * process started by a silent push or a background fetch is launched into
   * the background, and no "change" event announces a departure it began in.
   */
  readonly currentState?: string;
  addEventListener(
    type: "change",
    listener: (state: string) => void,
  ): { remove(): void };
};

export type Timer = {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export const systemTimer: Timer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The largest delay setTimeout can hold, in Node and in browsers. A larger one
 * overflows the 32-bit field it is stored in and fires almost at once.
 */
const MAX_DELAY_MS = 2_147_483_647;

export type AttachOptions = {
  readonly appState: AppStateLike;
  /** Called once for each change the lock announces, and for nothing else. */
  readonly onChange: (snapshot: Snapshot) => void;
  readonly timer?: Timer;
};

/**
 * Listen for foreground and background transitions, and poll while the app is
 * open.
 *
 * The poll is an optimisation so the lock appears promptly for a user who is
 * looking at the screen. It is not the mechanism — a timer does not run in the
 * background, which is the hole this whole library exists to close.
 */
export function attach(lock: SessionLock, options: AttachOptions): () => void {
  const timer = options.timer ?? systemTimer;
  let handle: unknown = null;

  const schedule = () => {
    if (handle !== null) {
      timer.clear(handle);
      handle = null;
    }
    if (lock.locked) return;
    const idle = lock.msUntilIdleLock;
    const warning = lock.msUntilIdleWarning;
    // Wake for the warning as well, so a screen asking "still there?" gets it
    // when it falls due rather than at the next app state change. Once it is
    // due, the deadline itself is all that is left to wake for.
    const due = warning > 0 && warning < idle ? warning : idle;
    // idleAfterMs: Infinity is a lock that only applies on leaving, so there is
    // no idle deadline to wake for. Handing that to setTimeout gave a 1 ms
    // timer that re-armed forever and reported on every tick.
    if (!Number.isFinite(due)) return;
    // Wake exactly when the deadline falls due, not on a fixed interval. One
    // beyond what a timer can hold is woken for early, which only checks and
    // reschedules.
    handle = timer.set(() => {
      lock.check();
      schedule();
    }, Math.min(MAX_DELAY_MS, Math.max(250, due)));
  };

  // The only road to onChange, so a change made by touch(), lock() or unlock()
  // reaches the screen like one the poll noticed. Rescheduling comes first: an
  // onChange that throws must not cost the session its poll. Subscribed before
  // the departure below is recorded, because recording it can close the lock.
  const unsubscribe = lock.subscribe((snapshot) => {
    schedule();
    options.onChange(snapshot);
  });

  // A process launched into the background is already away, and the departure
  // it started in is never announced as a change. Without one recorded here,
  // opening the app ten minutes later had nothing to measure, so the
  // background timeout was not applied. "active", "unknown", "extension" and
  // an AppState that does not report its state leave this alone.
  const initial = options.appState.currentState;
  if (initial === "background" || initial === "inactive") lock.background();

  const subscription = options.appState.addEventListener("change", (state) => {
    if (state === "active") lock.foreground();
    else lock.background();
    // A return can move the deadline without changing anything a screen shows,
    // and the subscription above is silent then.
    schedule();
  });

  schedule();

  return () => {
    unsubscribe();
    subscription.remove();
    if (handle !== null) {
      timer.clear(handle);
      handle = null;
    }
  };
}
