import { test } from "node:test";
import assert from "node:assert/strict";

import {
  attach,
  SessionLock,
  type AppStateLike,
  type LockReason,
  type LockState,
  type Snapshot,
  type Timer,
} from "../src/index.ts";

const MINUTE = 60_000;

/** A clock the test moves by hand. */
function clock(start = "2026-08-16T10:00:00Z") {
  let at = new Date(start).getTime();
  return {
    now: () => new Date(at),
    advance(ms: number) {
      at += ms;
    },
  };
}

function lockWith(time: ReturnType<typeof clock>, overrides = {}) {
  return new SessionLock({ idleAfterMs: 5 * MINUTE, now: time.now, ...overrides });
}

test("a fresh session is unlocked", () => {
  const lock = lockWith(clock());
  assert.equal(lock.locked, false);
  assert.equal(lock.snapshot.reason, null);
});

test("inactivity locks it, and activity postpones that", () => {
  const time = clock();
  const lock = lockWith(time);

  time.advance(4 * MINUTE);
  assert.equal(lock.check().state, "unlocked");

  lock.touch();
  time.advance(4 * MINUTE);
  assert.equal(lock.check().state, "unlocked", "the touch restarted the clock");

  time.advance(MINUTE);
  const snapshot = lock.check();
  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "idle");
});

// The hole this library exists to close: a setTimeout does not run while the
// app is backgrounded, so an app that locks "after five minutes" using a timer
// does not lock at all when the phone is put down for an hour.
test("an hour in the background locks it, though no timer ran", () => {
  const time = clock();
  const lock = lockWith(time);

  lock.background();
  time.advance(60 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

// Face ID backgrounds the app. Counting that as leaving locks the user out of
// their own unlock, and they are stuck in a loop.
test("a trip through a system prompt does not count as leaving", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  lock.background();
  time.advance(800);
  assert.equal(lock.foreground().state, "unlocked");

  // And the return counts as activity, so the idle clock restarts.
  time.advance(4 * MINUTE);
  assert.equal(lock.check().state, "unlocked");
});

// The wall clock can be set, and a clock moved back while the app is away
// makes the absence negative — under every limit. Two hours in the background
// came back as a trip through a biometric sheet and the session stayed open.
test("a clock set back while away locks instead of reading as a short trip", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  lock.background();
  time.advance(-2 * 60 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

// Clocks are corrected by small amounts all the time, and a correction is not
// a reason to lock someone out.
test("a small backwards skew is still a short trip", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  lock.background();
  time.advance(-200);
  assert.equal(lock.foreground().state, "unlocked");
});

// The poll is an optimisation, so leaving can be the first moment anyone asks
// whether the session is still live. Recording a departure for one already past
// its idle deadline handed it the grace period on return: a 0.8 s trip through
// a biometric sheet refreshed activity and reopened it.
test("leaving a session that has already idled out locks it on the way out", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  time.advance(6 * MINUTE);
  const leaving = lock.background();
  assert.equal(leaving.state, "locked");
  assert.equal(leaving.reason, "idle");

  time.advance(800);
  const back = lock.foreground();
  assert.equal(back.state, "locked");
  assert.equal(back.reason, "idle", "the grace period cannot reopen it");
});

test("leaving a session that is still live keeps the grace period", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  time.advance(4 * MINUTE);
  assert.equal(lock.background().state, "unlocked");

  time.advance(800);
  assert.equal(lock.foreground().state, "unlocked");
});

test("the background timeout can be shorter than the idle one", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: MINUTE });

  lock.background();
  time.advance(2 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded", "the app switcher is more exposed than the owner's hand");
});

// iOS reports "inactive" when the app switcher opens, with the app's content
// visible in it, and "background" only when the user moves on. Both arrive as
// background(), so letting the second one move the departure meant the time
// the app sat in the switcher did not count.
test("a second departure before returning keeps the first one", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: MINUTE });

  lock.background();
  time.advance(50_000);
  lock.background();
  time.advance(20_000);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

// The usual setup for locking as soon as the app is left: the grace period is
// still what tells a Face ID sheet apart from walking away.
test("a zero background timeout locks on leaving, but not on a Face ID trip", () => {
  const time = clock();
  const leaving = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: 0 });

  leaving.background();
  time.advance(2000);
  const snapshot = leaving.foreground();
  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");

  const prompt = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: 0 });
  prompt.background();
  time.advance(1000);
  assert.equal(prompt.foreground().state, "unlocked");
});

test("returning after a short absence still locks if the session went idle", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 5 * MINUTE, backgroundAfterMs: 30 * MINUTE });

  time.advance(4 * MINUTE); // idle in the foreground
  lock.background();
  time.advance(2 * MINUTE); // under the background limit
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "idle");
});

// An "active" event with no departure behind it — a stray one, or the first
// after the process was launched in the background — once counted as a 0 ms
// trip through a biometric sheet. That refreshed activity, so it reopened a
// session that had been idle for an hour.
test("an active event with no recorded departure is judged on idle time", () => {
  const time = clock();
  const lock = lockWith(time);

  time.advance(60 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "idle");
});

test("an active event with no recorded departure does not refresh activity", () => {
  const time = clock();
  const lock = lockWith(time);
  const before = lock.snapshot.lastActivityAt;

  time.advance(2 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "unlocked");
  assert.equal(snapshot.lastActivityAt, before, "nothing happened, so the idle clock runs on");
  assert.equal(lock.msUntilIdleLock, 3 * MINUTE);
});

// Number("5m") is NaN, every comparison against NaN is false, and a lock
// configured that way was still unlocked after ten hours.
test("a timeout that is not a non-negative number is refused", () => {
  const time = clock();

  assert.throws(() => lockWith(time, { idleAfterMs: Number("5m") }), {
    name: "RangeError",
    message: /idleAfterMs/,
  });
  assert.throws(() => lockWith(time, { idleAfterMs: -1 }), {
    name: "RangeError",
    message: /idleAfterMs/,
  });
  assert.throws(() => lockWith(time, { backgroundAfterMs: Number.NaN }), {
    name: "RangeError",
    message: /backgroundAfterMs/,
  });
});

// An endless grace period treats every absence as a system prompt.
test("a grace period must be finite and non-negative", () => {
  const time = clock();

  assert.throws(() => lockWith(time, { graceMs: -1 }), {
    name: "RangeError",
    message: /graceMs/,
  });
  assert.throws(() => lockWith(time, { graceMs: Number.POSITIVE_INFINITY }), {
    name: "RangeError",
    message: /graceMs/,
  });
});

// A tap on the passcode screen is not a reason to consider the session live.
test("activity while locked is ignored", () => {
  const time = clock();
  const lock = lockWith(time);
  lock.lock();

  lock.touch();
  time.advance(MINUTE);
  assert.equal(lock.check().state, "locked");
  assert.equal(lock.snapshot.reason, "manual");
});

// A headless task, a push handler or a network callback can call touch() with
// nobody in front of the screen. That once moved activity, so a session which
// left 29 minutes into a 30-minute idle limit came back unlocked four minutes
// later — the absence itself was inside the 5-minute background limit.
test("activity while the app is away is ignored", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: 5 * MINUTE });

  time.advance(29 * MINUTE);
  lock.background();
  time.advance(2 * MINUTE);
  lock.touch();
  time.advance(2 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "idle");
});

test("activity after returning restarts the idle clock", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: 5 * MINUTE });

  time.advance(MINUTE);
  lock.background();
  time.advance(2 * MINUTE);
  assert.equal(lock.foreground().state, "unlocked");

  lock.touch();
  time.advance(29 * MINUTE);
  assert.equal(lock.check().state, "unlocked", "the touch after returning counted");
});

test("unlocking restarts the idle clock", () => {
  const time = clock();
  const lock = lockWith(time);
  time.advance(10 * MINUTE);
  lock.check();
  assert.equal(lock.locked, true);

  lock.unlock();
  assert.equal(lock.locked, false);
  time.advance(4 * MINUTE);
  assert.equal(lock.check().state, "unlocked");
});

test("a subscriber hears real changes, and nothing else", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];
  const unsubscribe = lock.subscribe((snapshot) => seen.push(snapshot));

  lock.lock();
  lock.lock();
  assert.equal(seen.length, 1, "locking an already locked session changes nothing");
  assert.equal(seen[0]?.reason, "manual");

  lock.unlock();
  lock.unlock();
  assert.equal(seen.length, 2, "nor does unlocking an open one");
  assert.equal(seen.at(-1)?.state, "unlocked");

  unsubscribe();
  lock.lock();
  assert.equal(seen.length, 2);
});

test("a subscriber hears the lock that leaving an idled session closes", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];
  lock.subscribe((snapshot) => seen.push(snapshot));

  time.advance(6 * MINUTE);
  lock.background();

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.state, "locked");
  assert.equal(seen[0]?.reason, "idle");
});

// A screen whose render throws was the first listener, and the plain loop that
// called it silenced every listener after it — including attach's reschedule.
test("a listener that throws does not silence the rest", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];

  lock.subscribe(() => {
    throw new Error("render failed");
  });
  lock.subscribe((snapshot) => seen.push(snapshot));

  assert.throws(() => lock.lock(), { message: "render failed" });

  assert.equal(seen.length, 1, "the listener behind the throwing one still heard it");
  assert.equal(seen[0]?.state, "locked");
  assert.equal(seen[0]?.reason, "manual");
});

// The error surfaces after the change rather than instead of it: a caller that
// catches it is looking at a lock that has already closed.
test("the state a throwing listener was told about is already in place", () => {
  const time = clock();
  const lock = lockWith(time);
  let stateWhenThrown: LockState | null = null;

  lock.subscribe(() => {
    stateWhenThrown = lock.snapshot.state;
    throw new Error("first");
  });
  lock.subscribe(() => {
    throw new Error("second");
  });

  time.advance(6 * MINUTE);
  assert.throws(() => lock.check(), { message: "first" }, "the first error is the one rethrown");

  assert.equal(stateWhenThrown, "locked");
  assert.equal(lock.locked, true);
  assert.equal(lock.snapshot.reason, "idle");
  assert.doesNotThrow(() => lock.check(), "a change already reported is not announced again");
});

// Force-quitting the app must not be a way around the lock.
test("a cold start judges the stored session by its age", () => {
  const time = clock();
  const stale: Snapshot = {
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() - 60 * MINUTE).toISOString(),
    reason: null,
  };
  assert.equal(lockWith(time).restore(stale).state, "locked");

  const recent: Snapshot = {
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() - MINUTE).toISOString(),
    reason: null,
  };
  assert.equal(lockWith(time).restore(recent).state, "unlocked");
});

// A stamp later than now cannot be aged: it is either a clock that was set
// back since the write, or a value edited by hand. One a day ahead restored
// unlocked and reported a countdown of about twenty-four hours.
test("a stored session stamped in the future restores locked", () => {
  const time = clock();
  const lock = lockWith(time);
  const ahead: Snapshot = {
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() + 24 * 60 * MINUTE).toISOString(),
    reason: null,
  };

  const restored = lock.restore(ahead);
  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
  assert.equal(lock.msUntilIdleLock, 0, "no countdown a day long");
});

test("a stored locked session stays locked", () => {
  const time = clock();
  const snapshot: Snapshot = {
    state: "locked",
    lastActivityAt: time.now().toISOString(),
    reason: "backgrounded",
  };
  const restored = lockWith(time).restore(snapshot);
  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
});

// A snapshot whose date cannot be read once restored unlocked and stayed that
// way: every comparison against NaN is false, so no amount of waiting locked
// it and the countdown reported NaN.
test("a stored session with an unreadable date restores locked", () => {
  const time = clock();
  const lock = lockWith(time);
  const restored = lock.restore({ state: "unlocked", lastActivityAt: "garbage", reason: null });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");

  time.advance(60 * MINUTE);
  assert.equal(lock.check().state, "locked");
  assert.equal(lock.msUntilIdleLock, 0);
});

test("a stored session with an unknown state restores locked", () => {
  const time = clock();
  const restored = lockWith(time).restore({
    state: "weird" as LockState,
    lastActivityAt: time.now().toISOString(),
    reason: null,
  });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");
});

// An empty storage entry reads back as null, and reading state off it threw a
// TypeError before the lock could close — the one unreadable snapshot that
// left the session open instead of locking it.
test("a stored null restores locked rather than throwing", () => {
  const time = clock();
  const lock = lockWith(time);
  const restored = lock.restore(null);

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");

  time.advance(60 * MINUTE);
  assert.equal(lock.check().state, "locked");
  assert.equal(lock.msUntilIdleLock, 0);
});

test("no stored snapshot at all restores locked", () => {
  const time = clock();
  const restored = lockWith(time).restore(undefined);

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");
});

test("a stored value that is not an object restores locked", () => {
  const time = clock();
  const restored = lockWith(time).restore("unlocked" as unknown as Snapshot);

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");
});

test("a stored object with no fields restores locked", () => {
  const time = clock();
  const restored = lockWith(time).restore({} as Snapshot);

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");
});

test("an unknown reason is not passed through to the passcode screen", () => {
  const time = clock();
  const restored = lockWith(time).restore({
    state: "locked",
    lastActivityAt: time.now().toISOString(),
    reason: "bogus" as LockReason,
  });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "manual");
});

test("the countdown reports how long is left", () => {
  const time = clock();
  const lock = lockWith(time);
  assert.equal(lock.msUntilIdleLock, 5 * MINUTE);

  time.advance(3 * MINUTE);
  assert.equal(lock.msUntilIdleLock, 2 * MINUTE);

  time.advance(3 * MINUTE);
  assert.equal(lock.msUntilIdleLock, 0);
});

// The wiring, against a fake AppState and a fake timer, so the test does not
// wait for anything.
test("attach follows the app's lifecycle", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];

  let listener: ((state: string) => void) | null = null;
  let removed = false;
  const appState: AppStateLike = {
    addEventListener(_type, callback) {
      listener = callback;
      return {
        remove() {
          removed = true;
        },
      };
    },
  };

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback) {
      scheduled = callback;
      return 1;
    },
    clear() {
      scheduled = null;
    },
  };

  const detach = attach(lock, { appState, onChange: (s) => seen.push(s), timer });

  listener!("background");
  time.advance(60 * MINUTE);
  listener!("active");

  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "backgrounded");

  detach();
  assert.equal(removed, true, "the listener must be removed on unmount");
  assert.equal(scheduled, null, "and the timer cancelled");
});

// onChange was once called only from the poll and from app state changes, so a
// "lock now" button closed the lock and left the screen showing it open.
test("lock() and unlock() each reach onChange once", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];
  const timer: Timer = { set: () => 1, clear() {} };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });
  assert.equal(seen.length, 0, "attaching to an open session changes nothing");

  lock.lock();
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.state, "locked");
  assert.equal(seen[0]?.reason, "manual");

  lock.unlock();
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.state, "unlocked");
  assert.equal(seen[1]?.reason, null);
});

test("a grace-length trip that changes nothing does not reach onChange", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });
  const seen: Snapshot[] = [];

  let listener: ((state: string) => void) | null = null;
  const appState: AppStateLike = {
    addEventListener(_type, callback) {
      listener = callback;
      return { remove() {} };
    },
  };
  const timer: Timer = { set: () => 1, clear() {} };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });

  listener!("background");
  time.advance(2000);
  listener!("active");

  assert.equal(lock.locked, false);
  assert.deepEqual(seen, []);
});

test("detaching stops onChange from hearing later changes", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];
  const timer: Timer = { set: () => 1, clear() {} };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  const detach = attach(lock, { appState, onChange: (s) => seen.push(s), timer });
  lock.lock();
  assert.equal(seen.length, 1);

  detach();
  lock.unlock();
  lock.lock();
  assert.equal(seen.length, 1);
});

// Recording the departure of an app launched into the background can itself
// close the lock, and no later event would announce that change again.
test("a lock that attaching closes reaches onChange", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];
  const timer: Timer = { set: () => 1, clear() {} };
  const appState: AppStateLike = {
    currentState: "background",
    addEventListener: () => ({ remove() {} }),
  };

  time.advance(6 * MINUTE);
  attach(lock, { appState, onChange: (s) => seen.push(s), timer });

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.state, "locked");
  assert.equal(seen[0]?.reason, "idle");
});

// attach maps every non-active state to background(), and iOS sends two of
// them when the app switcher opens: the time spent visible in the switcher has
// to count towards the background timeout.
test("attach measures the absence from the first departure event", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: MINUTE });
  const seen: Snapshot[] = [];

  let listener: ((state: string) => void) | null = null;
  const appState: AppStateLike = {
    addEventListener(_type, callback) {
      listener = callback;
      return { remove() {} };
    },
  };
  const timer: Timer = { set: () => 1, clear() {} };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });

  listener!("inactive");
  time.advance(50_000);
  listener!("background");
  time.advance(20_000);
  listener!("active");

  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "backgrounded");
});

// A process started by a silent push or a background fetch is launched into
// the background, and the departure it began in is never announced as a change
// event. With nothing recorded, opening the app ten minutes later had no
// absence to measure and the background timeout was never applied.
test("attach records the departure of an app launched into the background", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: MINUTE });
  const seen: Snapshot[] = [];

  let listener: ((state: string) => void) | null = null;
  const appState: AppStateLike = {
    currentState: "background",
    addEventListener(_type, callback) {
      listener = callback;
      return { remove() {} };
    },
  };
  const timer: Timer = { set: () => 1, clear() {} };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });

  time.advance(10 * MINUTE);
  listener!("active");

  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "backgrounded");
});

// A cold start wires the lock up and reads its stored snapshot, in whichever
// order the app happens to do it. Clearing the departure in restore() made
// attach-then-restore lose the absence that attach-then-restore's mirror kept.
test("restoring after attach keeps the departure attach recorded", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: MINUTE });
  const seen: Snapshot[] = [];

  let listener: ((state: string) => void) | null = null;
  const appState: AppStateLike = {
    currentState: "background",
    addEventListener(_type, callback) {
      listener = callback;
      return { remove() {} };
    },
  };
  const timer: Timer = { set: () => 1, clear() {} };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });
  lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() - 10_000).toISOString(),
    reason: null,
  });

  time.advance(10 * MINUTE);
  listener!("active");

  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "backgrounded");
});

test("the poll locks a session that idles with the app open", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback) {
      scheduled = callback;
      return 1;
    },
    clear() {},
  };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });
  time.advance(6 * MINUTE);
  scheduled!();

  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "idle");
});

// setTimeout stores its delay in 32 bits, so anything past 2^31-1 ms fires
// almost at once. idleAfterMs: Infinity — a lock that only applies on leaving —
// therefore armed a 1 ms timer that re-armed forever and reported every tick.
test("the poll skips an endless idle limit and caps a long one", () => {
  const time = clock();
  const delays: number[] = [];
  const timer: Timer = {
    set(_callback, ms) {
      delays.push(ms);
      return 1;
    },
    clear() {},
  };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  const endless = lockWith(time, {
    idleAfterMs: Number.POSITIVE_INFINITY,
    backgroundAfterMs: MINUTE,
  });
  attach(endless, { appState, onChange: () => {}, timer });
  assert.deepEqual(delays, [], "no idle deadline to wake for, so no timer");

  const long = lockWith(time, { idleAfterMs: 40 * 24 * 60 * MINUTE });
  attach(long, { appState, onChange: () => {}, timer });
  assert.deepEqual(delays, [2_147_483_647], "woken early, which only checks and reschedules");

  const usual = lockWith(time, { idleAfterMs: 5 * MINUTE });
  attach(usual, { appState, onChange: () => {}, timer });
  assert.deepEqual(delays, [2_147_483_647, 300_000], "an ordinary deadline is unchanged");
});

// Once the poll locked the session it stopped, and nothing restarted it until
// the next app state change — so a user who never left the app, unlocked, and
// kept it open did not idle out a second time.
test("unlocking restarts the poll without an app state change", () => {
  const time = clock();
  const lock = lockWith(time);
  const seen: Snapshot[] = [];

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback) {
      scheduled = callback;
      return 1;
    },
    clear() {
      scheduled = null;
    },
  };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });
  time.advance(6 * MINUTE);
  scheduled!();
  assert.equal(seen.at(-1)?.reason, "idle");
  assert.equal(scheduled, null, "a locked session is not polled");

  lock.unlock();
  assert.notEqual(scheduled, null, "unlocking sets the timer again");

  time.advance(6 * MINUTE);
  scheduled!();
  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "idle");
});

// attach reschedules through subscribe, so a screen that throws ahead of it in
// the listener set once cost the session its poll altogether.
test("a throwing listener does not cost attach its reschedule", () => {
  const time = clock();
  const lock = lockWith(time);

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback) {
      scheduled = callback;
      return 1;
    },
    clear() {
      scheduled = null;
    },
  };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  lock.subscribe(() => {
    throw new Error("render failed");
  });
  attach(lock, { appState, onChange: () => {}, timer });

  assert.throws(() => lock.lock(), { message: "render failed" });
  assert.equal(scheduled, null, "a locked session is not polled");

  assert.throws(() => lock.unlock(), { message: "render failed" });
  assert.notEqual(scheduled, null, "the poll was set again despite the throw");

  time.advance(6 * MINUTE);
  assert.throws(() => scheduled!(), { message: "render failed" });
  assert.equal(lock.locked, true, "and the session still idled out");
});

// onChange shares a listener with the reschedule, so the order inside it is
// what keeps a screen that fails to render from stopping the poll.
test("a throwing onChange does not cost the poll its reschedule", () => {
  const time = clock();
  const lock = lockWith(time);

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback) {
      scheduled = callback;
      return 1;
    },
    clear() {
      scheduled = null;
    },
  };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };
  const onChange = () => {
    throw new Error("render failed");
  };

  attach(lock, { appState, onChange, timer });

  assert.throws(() => lock.lock(), { message: "render failed" });
  assert.equal(scheduled, null, "a locked session is not polled");

  assert.throws(() => lock.unlock(), { message: "render failed" });
  assert.notEqual(scheduled, null, "the poll was set before onChange threw");
});

test("after detaching, unlocking sets no timer", () => {
  const time = clock();
  const lock = lockWith(time);

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback) {
      scheduled = callback;
      return 1;
    },
    clear() {
      scheduled = null;
    },
  };
  const appState: AppStateLike = { addEventListener: () => ({ remove() {} }) };

  const detach = attach(lock, { appState, onChange: () => {}, timer });
  lock.lock();
  detach();

  lock.unlock();
  assert.equal(scheduled, null, "a detached lock must not keep waking a timer");
});

// The grace period is for a trip through a biometric sheet, not for a cold
// start. Routing a restore through foreground() once made force-quitting the
// app a way around the lock.
test("a cold start does not get the biometric grace period", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 10 * MINUTE });
  const stale: Snapshot = {
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() - 60 * MINUTE).toISOString(),
    reason: null,
  };
  assert.equal(lock.restore(stale).state, "locked");
});

// The floor under the absence is a window, and a window has two edges: an
// absence of exactly minus the grace period is a clock correction, and one
// millisecond further back is an absence that cannot be measured.
test("a backwards skew of exactly the grace period is still a short trip", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  lock.background();
  time.advance(-2000);
  assert.equal(lock.foreground().state, "unlocked");
});

test("a backwards skew one millisecond past the grace period locks", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  lock.background();
  time.advance(-2001);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

// graceMs is also how much skew is forgiven, so asking for no grace period at
// all asks for no tolerance of a clock that moves back either.
test("without a grace period any backwards movement locks", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 0 });

  lock.background();
  time.advance(-1);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

// A forgiven skew takes the same path as a biometric sheet, which counts the
// return as activity — stamped with the clock as it reads after the
// correction, not as it read before.
test("a forgiven backwards skew restarts the idle clock from the corrected time", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  time.advance(4 * MINUTE);
  lock.background();
  time.advance(-200);
  assert.equal(lock.foreground().state, "unlocked");

  time.advance(4 * MINUTE);
  assert.equal(lock.check().state, "unlocked", "the return counted as activity");

  time.advance(MINUTE + 200);
  const snapshot = lock.check();
  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "idle");
});

test("a zero background timeout still forgives a small backwards skew", () => {
  const time = clock();
  const lock = lockWith(time, { idleAfterMs: 30 * MINUTE, backgroundAfterMs: 0, graceMs: 2000 });

  lock.background();
  time.advance(-500);
  assert.equal(lock.foreground().state, "unlocked");
});

// backgroundAfterMs: Infinity is a lock that only applies while the app is
// open, so no absence is ever long enough to close it. An absence that cannot
// be measured at all is a different matter.
test("an unmeasurable absence locks even when no absence is long enough to", () => {
  const time = clock();
  const lock = lockWith(time, {
    idleAfterMs: 30 * MINUTE,
    backgroundAfterMs: Number.POSITIVE_INFINITY,
    graceMs: 2000,
  });

  lock.background();
  time.advance(-60 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

// With no departure behind the return there is no absence to find negative, so
// the clock moving back leaves the session alone — and is not a tap either.
test("a backwards skew with no recorded departure neither locks nor refreshes activity", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });
  const before = lock.snapshot.lastActivityAt;

  time.advance(-60 * MINUTE);
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "unlocked");
  assert.equal(snapshot.lastActivityAt, before, "a clock correction is not activity");
  assert.equal(lock.check().state, "unlocked");
});

test("the lock a backwards skew closes is announced once", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });
  const seen: Snapshot[] = [];
  lock.subscribe((snapshot) => seen.push(snapshot));

  lock.background();
  time.advance(-2 * 60 * MINUTE);
  lock.foreground();

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.state, "locked");
  assert.equal(seen[0]?.reason, "backgrounded");
  assert.equal(lock.msUntilIdleLock, 0, "no countdown on a closed session");

  lock.foreground();
  assert.equal(seen.length, 1, "a second return changes nothing");
});

test("unlocking after a skew lock counts from the corrected clock", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  lock.background();
  time.advance(-2 * 60 * MINUTE);
  assert.equal(lock.foreground().state, "locked");

  lock.unlock();
  time.advance(4 * MINUTE);
  assert.equal(lock.check().state, "unlocked");

  time.advance(MINUTE);
  assert.equal(lock.check().reason, "idle");
});

// restore() has the same floor and the same edges: a stamp exactly the grace
// period ahead of now is a correction made between the write and the read.
test("a stored stamp exactly the grace period ahead restores unlocked", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() + 2000).toISOString(),
    reason: null,
  });

  assert.equal(restored.state, "unlocked");
  assert.equal(restored.reason, null);
});

test("a stored stamp one millisecond further ahead restores locked", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });
  const seen: Snapshot[] = [];
  lock.subscribe((snapshot) => seen.push(snapshot));

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() + 2001).toISOString(),
    reason: null,
  });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
  assert.equal(seen.length, 1, "the screen is told");
});

test("without a grace period a stored stamp a millisecond ahead restores locked", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 0 });

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() + 1).toISOString(),
    reason: null,
  });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
});

test("a stored stamp in the future locks a session no absence would close", () => {
  const time = clock();
  const lock = lockWith(time, {
    idleAfterMs: 30 * MINUTE,
    backgroundAfterMs: Number.POSITIVE_INFINITY,
    graceMs: 2000,
  });

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() + MINUTE).toISOString(),
    reason: null,
  });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
});

// Through the wiring: a clock set back while the app is away reaches
// foreground() as an absence that cannot be measured, and the screen hears it.
test("attach locks on return when the clock was set back while away", () => {
  const time = clock();
  const lock = lockWith(time, { graceMs: 2000 });
  const seen: Snapshot[] = [];

  let listener: ((state: string) => void) | null = null;
  const appState: AppStateLike = {
    addEventListener(_type, callback) {
      listener = callback;
      return { remove() {} };
    },
  };
  const timer: Timer = { set: () => 1, clear() {} };

  attach(lock, { appState, onChange: (s) => seen.push(s), timer });

  listener!("background");
  time.advance(-60 * MINUTE);
  listener!("active");

  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "backgrounded");
});
