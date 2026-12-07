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

test("unlocking clears the warning the lock closed on", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  time.advance(4 * MINUTE);
  assert.equal(lock.check().warning, true);
  lock.unlock();
  assert.equal(lock.snapshot.warning, false);
  assert.equal(lock.msUntilIdleWarning, 4 * MINUTE);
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
