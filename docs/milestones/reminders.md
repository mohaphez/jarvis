# Reminders, due follow-ups and notifications

Checked 19 December 2026 with disposable SQLite profiles and the synthetic owner terminal.

## Contract

- `jarvis reminders` opens a private terminal to add, list, cancel or reschedule explicit reminders,
  choose notification consent (off by default) and set quiet hours (`HH:MM` in each reminder's
  IANA time zone). Inputs accept `in N seconds` or local `YYYY-MM-DD HH:MM`; invalid zones,
  nonexistent DST wall times and inverted ranges are refused.
- Reminder records live in a private profile SQLite database (`profile.json.reminders/`) with a
  due index and statuses `pending`, `claimed`, `delivered`, `cancelled`. Listing is bounded; exact
  totals use a count query. Reschedule changes due time/zone while pending; cancel persists
  cancellation; quiet hours and the service's own `enabled` check defer without claiming.
- Claiming scans a bounded indexed due window and skips quiet time zones rather than stopping at
  the first quiet reminder. Each claim is a current-row compare-and-set over the exact
  id/label/due/time-zone/created facts so a simultaneous reschedule or cancellation cannot make an
  old due row deliverable. Delivery rechecks the exact claim token immediately before display.
- The running owner polls once per second and also checks immediately at start/later run under
  existing consent, showing one bounded private `Reminder: <label>` line. It requires a private,
  unmuted, non-question, unlocked verified desktop; on lock or withdrawal before display the claim
  is released back to `pending` for recovery. A failed private display attempt remains `claimed`
  and is reported/listed as `claimed (not delivered)`, never replayed or called delivered. It
  never opens a hosted connection, speaks, or puts reminder labels into provider context.
- Duplicate completion/delivery attempts observe the delivered/claimed row and do nothing.

## Verification

With a disposable profile, create reminders in different zones around quiet hours, verify a quiet
UTC reminder stays pending while a non-quiet Tehran reminder is delivered, test disabled consent,
a pre-display deferral returning to pending, a cancel during pre-display, cancellation/reschedule,
restart persistence and a display failure leaving the row `claimed (not delivered)`. Run the owner
in a private terminal with a synthetic or real lock observer while a reminder becomes due: verify
no display before unlock and one display after unlock, and verify an already-due reminder is
retrieved at a later start without putting its label in provider instructions.

The fresh synthetic checkpoint passed mixed-zone delivery, quiet deferral, disabled service,
lock/withdrawal deferral returning pending, cancel-race non-display, failed-display claimed state,
bounded listing/restart persistence, owner lock-before-display recheck and immediate startup
retrieval with the label absent from provider signaling.
- **NOT VERIFIED:** system suspend/timezone changes during real sleeps, physical desktop
  notifications, multi-user concurrency beyond SQLite compare-and-set, and long retention.
