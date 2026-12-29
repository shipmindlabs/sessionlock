# sessionlock

Lock a mobile app after inactivity, counted with a clock that cannot be paused.

## The problem

Banking and health apps all need an inactivity lock, and the naive version has a
hole big enough to walk through: **`setTimeout` does not run while the app is
backgrounded**, and on iOS it does not run while the device is asleep either. An
app that locks "after five minutes of inactivity" using a timer does not lock at
all when the phone is put down for an hour. The timer fires late, or never, and
the session stays open in the app switcher — the one place the lock was bought
for.

The fix is not a better timer. It is to stop counting elapsed time and start
comparing timestamps: record when activity last happened, and on every return to
the foreground ask how long ago that was. A timer then becomes an optimisation
for the app that stays open, not the mechanism that closes the lock.

```console
$ npm run demo
app open, user reading
  4 minutes without a tap                    unlocked
  6 minutes without a tap                    locked (idle)

phone put down for an hour — no timer runs while backgrounded
  returning after an hour                    locked (backgrounded)

Face ID sheet, which backgrounds the app for a moment
  returning after 0.9 s                      unlocked

app force-quit, reopened an hour later
  restoring a session last used an hour ago  locked (backgrounded)
  restoring one used a minute ago            unlocked
```

## The three cases people miss

**The background timeout is not the idle timeout.** An app sitting in the app
switcher is more exposed than one in its owner's hand, so `backgroundAfterMs` is
usually shorter, and it is a separate setting. `backgroundAfterMs: 0` locks as
soon as the app is left. iOS announces leaving twice — `inactive` when the app
switcher opens, `background` only when the user moves on — and the first of them
is the departure, so the time the app spends visible in the switcher counts.

**Face ID backgrounds your app.** So does a permission dialog and a share sheet.
Counting that as leaving locks the user out of their own unlock and traps them
in a loop, so a short grace period covers the round trip. It covers a session
that was still live on the way out: one already past its idle deadline locks as
the app is left, so the trip cannot reopen it.

**Force-quitting must not be a way around the lock.** `restore` judges a stored
session by the age of its last activity, not by the fact that the process is
new.

## Use

```ts
const lock = new SessionLock({
  idleAfterMs: 5 * 60_000,
  backgroundAfterMs: 60_000,
  warnBeforeMs: 30_000,
});

const detach = attach(lock, {
  appState: AppState,
  onChange: (snapshot) => {
    setLocked(snapshot.state === "locked");
    setClosingSoon(snapshot.warning === true);
  },
});

// on a cold start, with whatever was last written to storage
lock.restore(stored);

// on any interaction
<Pressable onPress={() => lock.touch()} />

// after authenticating
lock.unlock();
```

## Options

| | Default | |
|---|---|---|
| `idleAfterMs` | required | How long without activity before locking. |
| `backgroundAfterMs` | `idleAfterMs` | How long in the background before locking. Usually the shorter of the two. `0` locks on leaving. |
| `warnBeforeMs` | `0` | How long before the idle deadline a session counts as closing soon, so a screen can ask "still there?". `0` never warns. |
| `graceMs` | `1500` | How long an absence may be and still count as a trip through a system prompt rather than leaving. Also how much backwards clock movement is forgiven. Must be finite: an endless grace period is a lock that never closes on return. |
| `now` | `() => new Date()` | The clock. See below. |

The durations are checked when the lock is built: one that is not a non-negative
number — `Number("5m")` is `NaN` — throws a `RangeError` naming the option,
rather than producing a lock that never closes.

## The lock

`touch()` records activity. It is ignored while locked, where a tap on the
passcode screen is not evidence that the session is live, and ignored while the
app is away: a headless task, a push handler or a network callback runs with
nobody in front of the screen, so it is not the user.

`background()` and `foreground()` are the two halves of the mechanism, and
`attach` calls them for you. `check()` asks whether the idle deadline has
passed, `lock()` closes the lock deliberately, and `unlock()` opens it and
starts the idle clock again from now.

`restore(snapshot)` takes what was last written to storage and judges it by the
age of its last activity. A snapshot that was locked, or that cannot be read —
an older version of the app wrote it, a write was cut short, a value was edited
by hand — restores locked, because a snapshot nobody can read is no reason to
leave a session open.

A session within `warnBeforeMs` of its idle deadline is `warning`, which is how
a screen offers "still there?" rather than closing on someone mid-sentence. It
is read from the clock rather than stored, so a tap clears it and a restored
snapshot is judged again by the age of its last activity — a stored `warning` is
not evidence of anything. It applies to the idle deadline only: an absence has
nobody to warn.

`snapshot` is the value to persist, `locked` is the one a screen usually wants,
and `msUntilIdleLock` and `msUntilIdleWarning` are the countdowns, `0` once
their moment has passed.

`subscribe(listener)` reports every real change — a lock closing, a warning
falling due or cleared, or an unlock of a session that was closed, but not an
`unlock()` on one already open — and returns a function that stops it. A
warning falls due with the passage of time rather than with a call, so what
notices it is whatever asks the clock next: usually the poll. Every listener is
called even when an earlier one throws, and the first error is then rethrown: a
screen that fails to render must not keep the others, or the poll, from hearing
the lock close. The change itself is already in place by the time the error
surfaces.

## The wiring

`attach` listens for foreground and background transitions and returns a
function that removes the listener and cancels the timer.

`onChange` receives every change the lock announces, and nothing else. A tap
that clears a warning, a `lock()` and an `unlock()` reach the screen just as a
timeout does, each of them once, and a trip through a system prompt that changed
nothing is not reported. After detaching it hears nothing further.

It also reads `appState.currentState`. A process launched into the background —
by a silent push or a background fetch — is never sent a change event for the
departure it began in, so `attach` records one, and the background timeout
applies when the user finally opens the app. Restoring a stored session keeps
that departure, so `attach` then `restore` and `restore` then `attach` reach the
same place.

`attach` also polls while the app is open, so the lock appears promptly for
someone looking at the screen. That poll is an optimisation, not the mechanism —
which is the distinction the whole library rests on. It wakes when the idle
deadline falls due, and earlier when a warning does, which means
`idleAfterMs: Infinity` — a lock that applies only on leaving — sets no timer at
all. It uses `subscribe` so that unlocking restarts the poll straight away,
instead of leaving the session unpolled until the app next changes state. The
poll is rescheduled before `onChange` is called, so a screen that throws does
not stop it.

## The clock

`now` defaults to `() => new Date()`, the wall clock, because that is the clock
which keeps counting while the device sleeps and the app is suspended — which is
exactly the interval this library has to measure. A replacement `now` has to do
the same: one that stops along with the process cannot measure an absence the
process did not see. Whether some other source has that property on the
platforms you ship to is a thing to check rather than assume.

The wall clock can also be set, and that is the price of using it. Moving it
back while the app is away makes the absence negative, and a negative number is
under every limit, so the return would read as a brief trip through a biometric
sheet; a stored snapshot stamped later than now has the same problem. Both lock,
with the reason `backgrounded` — an absence that cannot be measured is not
evidence that the session is still live. A clock moved forward can only make an
absence look longer, so it can lock early but never late. Skew smaller than
`graceMs` is ignored, like any other short absence.

A clock that cannot be read closes the lock for the same reason. When `now`
returns an invalid date there is no interval to measure, so `check()` locks with
the reason `idle`, and leaving, returning or restoring an open session locks
with `backgrounded`. Until the clock reads again `touch()` is ignored, the
countdowns answer `0`, and `unlock()` throws a `RangeError` and leaves the lock
closed. A clock that is invalid from the start is refused with a `RangeError`
when the lock is built.

## No React Native import

`AppState` arrives as an argument typed by its shape, and so does the clock and
the timer. The package depends on nothing, every case above is tested in a plain
runner without a device, and the same lock works in a browser wired to
`visibilitychange`.

## What it is not

**Not authentication.** It decides *when* to ask. Asking — a passcode, Face ID,
a re-login — is yours, and so is what the locked screen shows.

**Not secure storage.** Locking the UI does not protect data at rest. Keep
secrets in the keychain and clear what you can when the lock closes; this cannot
do either for you.

**Not a screenshot or overlay guard.** Hiding sensitive content in the app
switcher is a separate, platform-specific job.

## Status

| | |
|---|---|
| Implemented | idle and background timeouts, grace period for system prompts, manual lock, restore across cold starts, clock skew, countdown, warning before the idle deadline, change subscription, lifecycle wiring with cleanup |
| Not yet | a React hook wrapper, persistence helpers, per-screen sensitivity |

## Development

```bash
npm test        # node --test, no device and no waiting
npm run demo
npm run typecheck
```

## License

MIT © [Shipmind Labs](https://shipmindlabs.com)
