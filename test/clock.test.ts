import { test } from "node:test";
import assert from "node:assert/strict";

import { SessionLock } from "../src/index.ts";

const MINUTE = 60_000;

/** A clock moved by hand, which can be switched to return an invalid date. */
function clock(start = "2026-08-16T10:00:00Z") {
  let at = new Date(start).getTime();
  let valid = true;
  return {
    now: () => new Date(valid ? at : Number.NaN),
    advance(ms: number) {
      at += ms;
    },
    fail() {
      valid = false;
    },
    recover() {
      valid = true;
    },
  };
}

function lockWith(time: ReturnType<typeof clock>, overrides = {}) {
  return new SessionLock({ idleAfterMs: 5 * MINUTE, now: time.now, ...overrides });
}

// Every comparison against NaN is false, so a clock that returned an invalid
// date once kept the session open however long the app was away.
test("check() locks as idle when the clock cannot be read", () => {
  const time = clock();
  const lock = lockWith(time);

  time.fail();
  const snapshot = lock.check();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "idle");
});

test("background() locks when the departure cannot be timed", () => {
  const time = clock();
  const lock = lockWith(time);

  time.fail();
  const snapshot = lock.background();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

test("foreground() locks when the return cannot be timed", () => {
  const time = clock();
  const lock = lockWith(time);

  lock.background();
  time.fail();
  const snapshot = lock.foreground();

  assert.equal(snapshot.state, "locked");
  assert.equal(snapshot.reason, "backgrounded");
});

test("restore() locks a readable session when the clock cannot be read", () => {
  const time = clock();
  const lock = lockWith(time);
  const stored = lock.snapshot;

  time.fail();
  const restored = lock.restore(stored);

  assert.equal(restored.state, "locked");
  assert.equal(restored.reason, "backgrounded");
});

// Storing the reading made the snapshot getter throw from toISOString.
test("touch() is ignored when the clock cannot be read", () => {
  const time = clock();
  const lock = lockWith(time);
  const before = lock.snapshot.lastActivityAt;

  time.advance(MINUTE);
  time.fail();
  lock.touch();

  assert.equal(lock.snapshot.state, "unlocked");
  assert.equal(lock.snapshot.reason, null);
  assert.equal(lock.snapshot.lastActivityAt, before);

  time.recover();
  assert.equal(lock.msUntilIdleLock, 4 * MINUTE, "the tap did not move the deadline");
});

test("the countdowns answer 0 when the clock cannot be read", () => {
  const time = clock();
  const lock = lockWith(time, { warnBeforeMs: MINUTE });

  time.fail();

  assert.equal(lock.msUntilIdleLock, 0);
  assert.equal(lock.msUntilIdleWarning, 0);
  assert.equal(lock.snapshot.state, "unlocked", "reading a countdown does not close the lock");
  assert.equal(lock.snapshot.reason, null);
});

test("unlock() throws and stays locked when the clock cannot be read", () => {
  const time = clock();
  const lock = lockWith(time);
  lock.lock();

  time.fail();
  assert.throws(() => lock.unlock(), { name: "RangeError", message: /\bnow\b/ });
  assert.equal(lock.locked, true);
  assert.equal(lock.snapshot.reason, "manual");

  time.recover();
  assert.equal(lock.unlock().state, "unlocked", "and opens once the clock is back");
});

test("a clock that is invalid from the start is refused", () => {
  const time = clock();
  time.fail();

  assert.throws(() => lockWith(time), { name: "RangeError", message: /\bnow\b/ });
});
