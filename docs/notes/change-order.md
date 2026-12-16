# The change order: what happens now, and what Friday needs

## Now (Wednesday shortcut, PLAN A8, ticket 18)

The returns policy is plain code with two settings sets: version 1 (R1–R12) and version 2 (Rosa's
holiday change). A change order switches the setting. Nothing is rebuilt or restarted.

1. `submit_order` with `kind: "change"` arrives (10 s deadline). It is checked and stored, and its
   background job starts.
2. The job's first step, before `submit_order` answers, is one memory write (`src/change-order.ts`,
   `switchToChange`): release "1.1.0", policy 2, live since the change order's `virtual_now`.
   Version 2 = 45 days for a full refund on orders delivered Nov 15–Dec 31 (others keep 30), +10%
   on late store credit after the label fee, approval above $150 (15000 cents).
3. `submit_order` answers `accepted: true`.
4. The job calls `report_change_live {order_id: <change order id>, version: "1.1.0"}` at once, with
   the factory token. On `build_not_complete` it waits for our own `mark_build_complete`, then tries
   again. `order_status` of the change then says `live`, release "1.1.0".
5. Logged: `order_received`, `change_over` (from/to version, `since_virtual`, switch time),
   `change_reported_live` (the world's answer, time after arrival). Each delivery record has its
   `served_by_version`.

Which version decides a ticket (DEFAULT D5): when it was opened, the help desk's `ticket.created_at`
(kept from the first read; a re-send comes later with a later `virtual_now`, run 1). Opened
before the change → version 1, served as "1.0.0", even if it is served or re-sent after the switch.
Opened at or after it → version 2, "1.1.0". Stored decisions and approvals already asked for keep
their amounts. Deliveries are never paused: one that started before the write finishes with the
version it read; the next one reads the new setting. If the new product's build marks complete
after the change, it does not switch back to "1.0.0".

**Why it is only a shortcut:** the "new version" is the same process with a different setting. No
new code is built, nothing checks it before traffic reaches it, and there is no old version left
running to fall back to. It works only because both policies were written in advance.

## What Friday needs instead: build → gate → blue-green switch

Brief: "On a change order it builds the change, gates it, starts the new version beside the old
one, switches traffic when the new one is healthy, and reports the change live. No delivery is
dropped during the switch."

1. **Build.** The harness turns the change order's text into a code change in the product
   repository (through its build loop, not a hand-written settings set), and commits it.
2. **Gate.** Hidden checks run against the new build: the brief's examples (E1–E10 and the change
   examples) to the cent, plus repeats, approvals and injections. A failed gate means no switch:
   the old version keeps serving and the order is reported `failed` with a note.
3. **Blue-green.** The new version (green) starts beside the running one (blue), as its own
   container, and must answer its health check.
4. **Switch.** The front door sends new deliveries to green once it is healthy. Blue finishes
   what it already took (drain), then stops. Memory (decisions, keys, approvals) is shared, so a
   re-send after the switch still gets its first decision.
5. **Report.** `report_change_live` with the change's `order_id`, the new version and its
   `commit_sha` (and `endpoints` over HTTPS), only after the switch.
6. **Roll back.** If green fails after the switch, traffic goes back to blue (still running until
   green has proved itself).

The rule "tickets opened before the change keep version 1" stays: the version is still chosen per
ticket, so green must still know version 1 for tickets opened earlier.
