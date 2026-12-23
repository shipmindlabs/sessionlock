import { test } from "node:test";
import assert from "node:assert/strict";

import { attach, SessionLock, type AppStateLike, type Snapshot, type Timer } from "../src/index.ts";

const MINUTE = 60_000;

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

const pollOnly: AppStateLike = { addEventListener: () => ({ remove() {} }) };

test("a warning falls due before the idle deadline", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  assert.equal(lock.msUntilIdleWarning, 4 * MINUTE);
  time.advance(4 * MINUTE - 1);
  assert.equal(lock.check().warning, false);

  time.advance(1);
  const warned = lock.check();
  assert.equal(warned.state, "unlocked", "a warning is not a lock");
  assert.equal(warned.warning, true);
  assert.equal(lock.msUntilIdleLock, MINUTE);

  time.advance(MINUTE);
  const closed = lock.check();
  assert.equal(closed.state, "locked");
  assert.equal(closed.reason, "idle");
  assert.equal(closed.warning, false, "a closed lock has nothing left to warn about");
});

test("without a warning window nothing ever warns", () => {
  const time = clock();
  const lock = lockWith(time);

  time.advance(5 * MINUTE - 1);
  assert.equal(lock.snapshot.warning, false);
  assert.equal(lock.msUntilIdleWarning, lock.msUntilIdleLock);
});

// A banner that stays up after the user taps is worse than no banner, so the
// clearing has to reach the screen too.
test("a subscriber hears a warning fall due and a tap clear it", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const seen: Snapshot[] = [];
  lock.subscribe((snapshot) => seen.push(snapshot));

  time.advance(4 * MINUTE);
  lock.check();
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.state, "unlocked");
  assert.equal(seen[0]?.warning, true);

  lock.check();
  assert.equal(seen.length, 1, "a warning already heard is not repeated");

  lock.touch();
  assert.equal(seen.length, 2);
  assert.equal(seen.at(-1)?.warning, false);
  assert.equal(lock.msUntilIdleWarning, 4 * MINUTE, "the tap moved the deadline");
});

// Every listener wired to the same lock is a screen that has to agree with the
// others, and one that stops listening must not be told anything further.
test("every subscriber hears the warning, and one that stops hears no more", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const banner: Snapshot[] = [];
  const screen: Snapshot[] = [];
  const stop = lock.subscribe((snapshot) => banner.push(snapshot));
  lock.subscribe((snapshot) => screen.push(snapshot));

  time.advance(4 * MINUTE);
  lock.check();
  assert.equal(banner.at(-1)?.warning, true);
  assert.equal(screen.at(-1)?.warning, true);

  stop();
  stop();

  time.advance(MINUTE);
  lock.check();
  assert.equal(banner.length, 1, "the banner unsubscribed before the lock closed");
  assert.equal(screen.length, 2);
  assert.equal(screen.at(-1)?.reason, "idle");
});

test("unlocking clears the warning the lock closed on", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  time.advance(4 * MINUTE);
  assert.equal(lock.check().warning, true);
  lock.unlock();
  assert.equal(lock.snapshot.warning, false);
  assert.equal(lock.msUntilIdleWarning, 4 * MINUTE);
});

// A locked screen is already asking for a passcode, so there is nothing left to
// warn about and no countdown to one.
test("locking during a warning leaves nothing to warn about", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  time.advance(4 * MINUTE);
  assert.equal(lock.warning, true);

  lock.lock();
  assert.equal(lock.warning, false);
  assert.equal(lock.msUntilIdleWarning, 0, "no countdown on a closed session");
  assert.equal(lock.snapshot.warning, false);
});

// The warning is read from the clock, so a stored one is not evidence of
// anything: a snapshot written during a warning and restored a second later is
// a session with four minutes left.
test("a stored warning is not read back", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: time.now().toISOString(),
    reason: null,
    warning: true,
  });

  assert.equal(restored.state, "unlocked");
  assert.equal(restored.warning, false);
  assert.equal(lock.msUntilIdleWarning, 4 * MINUTE);
});

// The other half of reading it from the clock: a snapshot stored without a
// warning, restored inside the window, warns at once — and the screen hears it
// rather than waiting for the poll to come round.
test("a session restored inside the window warns at once", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const seen: Snapshot[] = [];
  lock.subscribe((snapshot) => seen.push(snapshot));

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() - 4 * MINUTE).toISOString(),
    reason: null,
  });

  assert.equal(restored.state, "unlocked");
  assert.equal(restored.warning, true);
  assert.equal(lock.msUntilIdleLock, MINUTE);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.warning, true);
});

test("a restored session that is past its deadline warns about nothing", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  const restored = lock.restore({
    state: "unlocked",
    lastActivityAt: new Date(time.now().getTime() - 60 * MINUTE).toISOString(),
    reason: null,
    warning: true,
  });

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
  assert.equal(restored.warning, false);
});

// A trip through a biometric sheet counts the return as activity, which moves
// the deadline — so the banner that was up on the way out has to come down.
test("a trip through a system prompt clears a warning", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE, graceMs: 2000 });
  const seen: Snapshot[] = [];
  lock.subscribe((snapshot) => seen.push(snapshot));

  time.advance(4 * MINUTE);
  assert.equal(lock.background().warning, true, "leaving a session that is warning");

  time.advance(800);
  const back = lock.foreground();
  assert.equal(back.state, "unlocked");
  assert.equal(back.warning, false);
  assert.equal(lock.msUntilIdleWarning, 4 * MINUTE);
  assert.deepEqual(seen.map((snapshot) => snapshot.warning), [true, false]);
});

// touch() is ignored while the app is away, so a push handler cannot clear a
// warning the user has not answered. A longer absence that is still under both
// limits comes back to the same warning.
test("a warning is not cleared by activity while the app is away", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE, backgroundAfterMs: 30 * MINUTE });

  time.advance(4 * MINUTE);
  lock.background();
  assert.equal(lock.warning, true);

  lock.touch();
  assert.equal(lock.warning, true, "a push handler is not the user");
  assert.equal(lock.msUntilIdleWarning, 0);

  time.advance(30_000);
  const back = lock.foreground();
  assert.equal(back.state, "unlocked");
  assert.equal(back.warning, true, "still inside the window on return");
});

test("a warning window as long as the idle limit warns from the start", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: 10 * MINUTE });

  assert.equal(lock.warning, true);
  assert.equal(lock.msUntilIdleWarning, 0);

  time.advance(5 * MINUTE);
  assert.equal(lock.check().reason, "idle", "and still locks when it is due");
  assert.equal(lock.warning, false);
});

// A lock that only applies on leaving has no idle deadline to warn about, and
// subtracting the window from an infinite one must not produce NaN.
test("an endless idle limit never warns", () => {
  const time = clock();
  const lock = lockWith(time, {
    idleAfterMs: Number.POSITIVE_INFINITY,
    backgroundAfterMs: MINUTE,
    warnBeforeMs: MINUTE,
  });

  assert.equal(lock.msUntilIdleWarning, Number.POSITIVE_INFINITY);
  assert.equal(lock.warning, false);
});

test("a warning window that is not a non-negative number is refused", () => {
  const time = clock();

  assert.throws(() => lockWith(time, { warnBeforeMs: Number("30s") }), {
    name: "RangeError",
    message: /warnBeforeMs/,
  });
  assert.throws(() => lockWith(time, { warnBeforeMs: -1 }), {
    name: "RangeError",
    message: /warnBeforeMs/,
  });
});

// Waking only for the deadline meant the warning arrived with the lock, or at
// whatever app state change happened to come first.
test("the poll wakes for the warning and then for the deadline", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const seen: Snapshot[] = [];
  const delays: number[] = [];

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback, ms) {
      delays.push(ms);
      scheduled = callback;
      return 1;
    },
    clear() {},
  };

  attach(lock, { appState: pollOnly, onChange: (s) => seen.push(s), timer });
  assert.deepEqual(delays, [4 * MINUTE], "woken when the warning falls due, not the lock");

  time.advance(4 * MINUTE);
  scheduled!();
  assert.equal(seen.at(-1)?.state, "unlocked");
  assert.equal(seen.at(-1)?.warning, true);
  assert.equal(delays.at(-1), MINUTE, "and then for the deadline itself");

  time.advance(MINUTE);
  scheduled!();
  assert.equal(seen.at(-1)?.state, "locked");
  assert.equal(seen.at(-1)?.reason, "idle");
});

// onChange was once called only from the poll and from app state changes, so
// the banner the poll put up stayed up after the tap that answered it.
test("a tap that clears a warning reaches onChange", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const seen: Snapshot[] = [];
  const delays: number[] = [];

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback, ms) {
      delays.push(ms);
      scheduled = callback;
      return 1;
    },
    clear() {},
  };

  attach(lock, { appState: pollOnly, onChange: (s) => seen.push(s), timer });

  time.advance(4 * MINUTE);
  scheduled!();
  assert.equal(seen.length, 1, "the poll reports the warning once");
  assert.equal(seen[0]?.warning, true);

  time.advance(10_000);
  lock.touch();
  assert.equal(seen.length, 2);
  assert.equal(seen.at(-1)?.state, "unlocked");
  assert.equal(seen.at(-1)?.warning, false);
  assert.equal(delays.at(-1), 4 * MINUTE, "and the poll waits for the next warning");

  lock.touch();
  assert.equal(seen.length, 2, "a tap with no warning to clear changes nothing");
});

// Attaching to a session that is already warning — a cold start inside the
// window, or a hook mounted late — leaves only the deadline to wake for.
test("the poll of a session already warning wakes for the deadline", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const delays: number[] = [];
  const timer: Timer = {
    set(_callback, ms) {
      delays.push(ms);
      return 1;
    },
    clear() {},
  };

  time.advance(4 * MINUTE + 30_000);
  attach(lock, { appState: pollOnly, onChange: () => {}, timer });

  assert.deepEqual(delays, [30_000], "the warning is due, so it is not what is next");
});

// The poll keeps a floor under its delay, so a warning falling due in a moment
// does not arm a timer that fires in a millisecond and re-arms on every tick.
test("a warning about to fall due does not arm a timer shorter than the floor", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });
  const seen: Snapshot[] = [];
  const delays: number[] = [];

  let scheduled: (() => void) | null = null;
  const timer: Timer = {
    set(callback, ms) {
      delays.push(ms);
      scheduled = callback;
      return 1;
    },
    clear() {},
  };

  time.advance(4 * MINUTE - 100);
  attach(lock, { appState: pollOnly, onChange: (s) => seen.push(s), timer });
  assert.deepEqual(delays, [250], "100 ms away, woken in 250");

  time.advance(250);
  scheduled!();
  assert.equal(seen.at(-1)?.warning, true);
  assert.equal(delays.at(-1), 59_850, "then the deadline, from the clock rather than the floor");
});
