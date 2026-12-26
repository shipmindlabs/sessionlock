/**
 * Locking a mobile app after inactivity, counted with a clock that cannot be
 * paused.
 *
 * Banking and health apps all need this, and the naive version has a hole big
 * enough to walk through: a timer set with setTimeout does not run while the
 * app is in the background, and on iOS it does not run while the device is
 * asleep either. An app that locks after five minutes of inactivity, using a
 * timer, does not lock at all if the phone is put down for an hour — the timer
 * simply fires late, or never, and the session stays open.
 *
 * The fix is not a better timer. It is to stop counting elapsed time and start
 * comparing timestamps: record when activity last happened, and on every
 * return to the foreground ask how long ago that was. A timer then becomes an
 * optimisation for the case where the app stays open, not the mechanism.
 *
 * This module holds the rule. It imports nothing from React Native: AppState
 * and the clock arrive as arguments.
 */

export type LockState = "unlocked" | "locked";

export type Snapshot = {
  readonly state: LockState;
  /**
   * When activity was last seen. Kept when the lock closes, and ignored when a
   * locked snapshot is restored.
   */
  readonly lastActivityAt: string | null;
  /** Why the lock closed, for the screen that asks for a passcode. */
  readonly reason: LockReason | null;
  /**
   * Whether the idle deadline is close enough to say so. A reading of the
   * clock rather than something stored: a restored snapshot is judged again by
   * the age of its last activity, and one written before this field existed is
   * read without it.
   */
  readonly warning?: boolean;
};

export type LockReason =
  /** Enough time passed without the user doing anything. */
  | "idle"
  /** The app was in the background longer than allowed. */
  | "backgrounded"
  /** The caller locked it deliberately, e.g. a "lock now" button. */
  | "manual";

export type Options = {
  /** How long without activity before locking, in milliseconds. */
  readonly idleAfterMs: number;
  /**
   * How long in the background before locking. Usually shorter than the idle
   * timeout: a banking app in the app switcher is more exposed than one in
   * front of its owner. Defaults to the idle timeout. Zero locks on leaving,
   * with the grace period still covering a trip through a system prompt.
   */
  readonly backgroundAfterMs?: number;
  /**
   * How long before the idle deadline a session counts as closing soon, so a
   * screen can ask "still there?" instead of closing on someone mid-sentence.
   * Defaults to zero, which never warns. It applies to the idle deadline only:
   * an absence has nobody to warn.
   */
  readonly warnBeforeMs?: number;
  /**
   * A short grace period so that returning from a system prompt — a biometric
   * sheet, a permission dialog, a share sheet — does not count as leaving the
   * app. Without it, Face ID itself backgrounds the app and locks it, and the
   * user is stuck in a loop. It is also how much clock skew is forgiven.
   */
  readonly graceMs?: number;
  /**
   * The clock. Defaults to the wall clock, which keeps counting while the
   * device sleeps and the app is suspended; a replacement has to do the same.
   * A reading that is not a valid date closes the lock.
   */
  readonly now?: () => Date;
};

export const DEFAULT_GRACE_MS = 1500;

const REASONS: readonly LockReason[] = ["idle", "backgrounded", "manual"];

/**
 * Durations arrive from application code, where one is easy to get wrong:
 * Number("5m") is NaN, every comparison against NaN is false, and a lock
 * configured that way never closes however long the app is left open.
 */
function duration(name: string, value: number): number {
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative number of milliseconds, got ${String(value)}`);
  }
  return value;
}

/**
 * A snapshot arrives from storage, where its type is a promise rather than a
 * guarantee: an older version of the app wrote it, a write was cut short, a
 * value was edited by hand, JSON.parse handed back null for an empty entry. A
 * snapshot that cannot be read is no reason to leave a session open, so the
 * shape is checked before any field of it is.
 */
function readable(snapshot: unknown): snapshot is Snapshot {
  if (typeof snapshot !== "object" || snapshot === null) return false;
  const { state, reason, lastActivityAt } = snapshot as Snapshot;
  if (state !== "locked" && state !== "unlocked") return false;
  if (reason !== null && !REASONS.includes(reason)) return false;
  if (lastActivityAt && !Number.isFinite(new Date(lastActivityAt).getTime())) {
    return false;
  }
  return true;
}

function storedReason(snapshot: unknown): LockReason {
  const reason =
    typeof snapshot === "object" && snapshot !== null ? (snapshot as Snapshot).reason : null;
  return REASONS.find((known) => known === reason) ?? "manual";
}

/** The lock's rule, as a value that can be stored and restored. */
export class SessionLock {
  #state: LockState = "unlocked";
  #lastActivityAt: number;
  #leftForegroundAt: number | null = null;
  #reason: LockReason | null = null;
  #listeners = new Set<(snapshot: Snapshot) => void>();
  #reported: Snapshot;
  #options: Required<Options>;

  constructor(options: Options) {
    const idleAfterMs = duration("idleAfterMs", options.idleAfterMs);
    const graceMs = duration("graceMs", options.graceMs ?? DEFAULT_GRACE_MS);
    // An endless grace period treats every absence as a system prompt, so the
    // lock never closes on return however long the app was away.
    if (!Number.isFinite(graceMs)) {
      throw new RangeError(`graceMs must be a finite number of milliseconds, got ${String(graceMs)}`);
    }

    this.#options = {
      backgroundAfterMs:
        options.backgroundAfterMs === undefined
          ? idleAfterMs
          : duration("backgroundAfterMs", options.backgroundAfterMs),
      graceMs,
      now: options.now ?? (() => new Date()),
      idleAfterMs,
      warnBeforeMs: duration("warnBeforeMs", options.warnBeforeMs ?? 0),
    };
    const now = this.#readClock();
    if (now === null) throw new RangeError("now must return a valid date, got an invalid one");
    this.#lastActivityAt = now;
    this.#reported = this.snapshot;
  }

  get snapshot(): Snapshot {
    return {
      state: this.#state,
      lastActivityAt: this.#lastActivityAt ? new Date(this.#lastActivityAt).toISOString() : null,
      reason: this.#reason,
      warning: this.warning,
    };
  }

  get locked(): boolean {
    return this.#state === "locked";
  }

  /**
   * Milliseconds until an idle lock, or 0 when it is already due. A clock that
   * cannot be read makes it due.
   */
  get msUntilIdleLock(): number {
    if (this.#state === "locked") return 0;
    const now = this.#readClock();
    if (now === null) return 0;
    return Math.max(0, this.#options.idleAfterMs - (now - this.#lastActivityAt));
  }

  /**
   * Milliseconds until the session counts as closing soon, or 0 when it
   * already does.
   */
  get msUntilIdleWarning(): number {
    if (this.#state === "locked") return 0;
    const { idleAfterMs, warnBeforeMs } = this.#options;
    // A window as long as the idle limit covers the whole session. Left to the
    // subtraction below it would also be Infinity minus Infinity for a lock
    // that only applies on leaving, and NaN is under no limit and over none.
    if (warnBeforeMs >= idleAfterMs) return 0;
    const now = this.#readClock();
    if (now === null) return 0;
    return Math.max(0, idleAfterMs - warnBeforeMs - (now - this.#lastActivityAt));
  }

  /**
   * Whether the session is inside its warning window. Part of the snapshot, so
   * a screen hears it along with everything else.
   */
  get warning(): boolean {
    return this.#options.warnBeforeMs > 0 && this.#state === "unlocked" && this.msUntilIdleWarning === 0;
  }

  /**
   * Be told when the lock opens or closes, and get back a function that stops
   * it. The listener runs only on a real change, so unlock() on a session that
   * is already open is silent.
   */
  subscribe(listener: (snapshot: Snapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * The user did something. Ignored while locked, where a tap on the passcode
   * screen is not a reason to consider the session live, and ignored while a
   * departure is recorded: a headless task, a push handler or a network
   * callback runs with nobody in front of the screen, so it is not the user.
   * Letting it move activity meant a session that left 29 minutes into a
   * 30-minute idle limit came back unlocked four minutes later, because the
   * absence itself was inside the background limit.
   *
   * Ignored too when the clock cannot be read: there is no time to record.
   */
  touch(): this {
    if (this.#state === "locked" || this.#leftForegroundAt !== null) return this;
    const now = this.#readClock();
    if (now === null) return this;
    this.#lastActivityAt = now;
    this.#announce();
    return this;
  }

  /**
   * Check whether enough idle time has passed. Called by a timer while the app
   * is open — an optimisation, not the mechanism.
   */
  check(): Snapshot {
    if (this.#state === "locked") return this.snapshot;
    const now = this.#readClock();
    if (now === null || now - this.#lastActivityAt >= this.#options.idleAfterMs) {
      return this.#lock("idle");
    }
    return this.#announce();
  }

  /**
   * The app went to the background.
   *
   * A session already past its idle deadline closes here instead of being
   * carried into the absence: the poll is only an optimisation, so leaving can
   * be the first moment anyone asks. Recording a departure for it meant a 0.8 s
   * trip through a biometric sheet took the grace period on return, refreshed
   * activity, and reopened a session that had been idle for an hour.
   */
  background(): Snapshot {
    if (this.#state === "locked") return this.snapshot;
    const now = this.#readClock();
    // A departure with no time on it leaves the absence unmeasurable.
    if (now === null) return this.#lock("backgrounded");
    if (now - this.#lastActivityAt >= this.#options.idleAfterMs) return this.#lock("idle");
    // Leaving is announced more than once: iOS reports "inactive" when the app
    // switcher opens, with the app's content visible in it, and "background"
    // only when the user moves on. Both arrive here, so the later call must not
    // move the departure — that dropped the time spent in the switcher.
    if (this.#leftForegroundAt === null) this.#leftForegroundAt = now;
    return this.#announce();
  }

  /**
   * The app came back. This is where the decision is actually made, by
   * comparing timestamps rather than trusting a timer that was not running.
   */
  foreground(): Snapshot {
    if (this.#state === "locked") return this.snapshot;

    const now = this.#readClock();
    if (now === null) return this.#lock("backgrounded");
    const leftAt = this.#leftForegroundAt;
    this.#leftForegroundAt = null;

    // No departure behind this return, so there is nothing to forgive and
    // nothing to measure: a stray "active" event, or the first one after the
    // process was launched in the background. Treating it as an absence of
    // zero made it a trip through a biometric sheet, which refreshed activity
    // and reopened a session that had been idle for an hour.
    if (leftAt === null) {
      if (now - this.#lastActivityAt >= this.#options.idleAfterMs) return this.#lock("idle");
      return this.#announce();
    }

    const away = now - leftAt;

    // Setting the clock back while the app is away makes the absence negative,
    // and a negative number is under every limit: an hour in the background
    // came back as a trip through a biometric sheet, refreshed activity, and
    // left the session open. An absence that cannot be measured is no evidence
    // the session is still live. Skew inside the grace period falls through to
    // the branch below, which treats it as an absence of zero.
    if (away < -this.#options.graceMs) return this.#lock("backgrounded");

    // A trip through a biometric or permission sheet backgrounds the app for a
    // moment. Counting that as leaving locks the user out of their own unlock.
    if (away <= this.#options.graceMs) {
      this.#lastActivityAt = now;
      return this.#announce();
    }
    if (away >= this.#options.backgroundAfterMs) return this.#lock("backgrounded");
    if (now - this.#lastActivityAt >= this.#options.idleAfterMs) return this.#lock("idle");
    return this.#announce();
  }

  /** Lock deliberately. */
  lock(): Snapshot {
    return this.#lock("manual");
  }

  /**
   * The user authenticated. The idle clock starts again from now, so a clock
   * that cannot be read throws a RangeError and the lock stays closed.
   */
  unlock(): Snapshot {
    const now = this.#readClock();
    if (now === null) {
      throw new RangeError("now must return a valid date to unlock, got an invalid one");
    }
    this.#state = "unlocked";
    this.#reason = null;
    this.#leftForegroundAt = null;
    this.#lastActivityAt = now;
    return this.#announce();
  }

  /**
   * Restore after a cold start.
   *
   * A session that was open when the process died is only still open if its
   * last activity is recent enough. Treating a cold start as a fresh session
   * would mean force-quitting the app is a way around the lock.
   *
   * Nothing at all is accepted too: an empty storage entry reads back as null,
   * and the lock closing is the answer to that as much as to a snapshot whose
   * fields cannot be read.
   */
  restore(snapshot: Snapshot | null | undefined): Snapshot {
    // Typed as a snapshot, but checked as a value of unknown shape: reading
    // state off a stored null threw a TypeError before the lock could close.
    const stored: unknown = snapshot;
    if (!readable(stored) || stored.state === "locked" || !stored.lastActivityAt) {
      this.#close(storedReason(stored));
      return this.#announce();
    }
    this.#lastActivityAt = new Date(stored.lastActivityAt).getTime();
    this.#state = "unlocked";
    this.#reason = null;
    // A departure recorded before this call is kept. attach() stamps one for a
    // process launched into the background, and clearing it here made the
    // order of the two calls decide whether the absence was ever measured.

    const now = this.#readClock();
    if (now === null) return this.#lock("backgrounded");

    // Judged directly rather than through foreground(). That path grants a
    // grace period for a trip through a biometric sheet, and a cold start is
    // not that — routing through it made force-quitting the app a way around
    // the lock, which is the hole this method exists to close.
    const away = now - this.#lastActivityAt;
    // A snapshot stamped later than now — written before the clock was set
    // back, or by hand — has a negative age, which is under every limit. It
    // restored unlocked with a countdown as long as the stamp was wrong.
    if (away < -this.#options.graceMs) this.#close("backgrounded");
    else if (away >= this.#options.backgroundAfterMs) this.#close("backgrounded");
    else if (away >= this.#options.idleAfterMs) this.#close("idle");
    return this.#announce();
  }

  /**
   * The time in milliseconds, or null when the clock returns an invalid date.
   * Every comparison against NaN is false, so a reading used unchecked kept
   * the session open however long the app was away.
   */
  #readClock(): number | null {
    const at = this.#options.now().getTime();
    return Number.isFinite(at) ? at : null;
  }

  #close(reason: LockReason): void {
    this.#state = "locked";
    this.#reason = reason;
    this.#leftForegroundAt = null;
  }

  #lock(reason: LockReason): Snapshot {
    this.#close(reason);
    return this.#announce();
  }

  // Every path that closes the lock goes through #close, so announcing here
  // covers methods added later as well as the ones that exist today.
  //
  // What listeners last heard is compared, rather than the state at the start
  // of the call: a warning falls due with the passage of time rather than with
  // a call, so there is nothing for the call itself to have changed.
  // lastActivityAt is deliberately not compared — a tap is not a change a
  // screen needs waking for.
  #announce(): Snapshot {
    const snapshot = this.snapshot;
    const last = this.#reported;
    if (
      last.state === snapshot.state &&
      last.reason === snapshot.reason &&
      last.warning === snapshot.warning
    ) {
      return snapshot;
    }
    this.#reported = snapshot;
    // One screen throwing is not a reason for the others to miss the lock
    // closing, and attach() reschedules its poll from here. The state is
    // already in place above, so an error surfaces after the change rather
    // than instead of it.
    let failure: { error: unknown } | null = null;
    for (const listener of this.#listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
    return snapshot;
  }
}
