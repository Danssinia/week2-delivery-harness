# 4. Deliveries, webhooks and doing things once

A delivery (`deliver`) brings one ticket; the refund desk reads it, decides with the policy, acts in the world and answers.
The same `request_id` twice gets the first answer back; `payload.repeat_of` gets the original's answer; nothing runs again.
A re-send under new ids reuses the stored decision for that ticket, or for the same order and text: the policy never runs twice (the R6 trap).
Every money call has a key from run + ticket + line + action, and we record each action per order line.
Before a refund we re-read the order: if `refunded` already holds this amount, we count it as done and make no call.
Webhooks (`approval.decided`, `refund.settled`) are answered within 8 s and checked by webhook id, then approval or refund id.
In a help desk 503 outage, calls retry with backoff; the answer goes out 15 s before the deadline (120 s in Halden).
If the work is not done by then, we answer `deferred`, and the same work, with the same keys, finishes once in the background.

**At standup:**
A repeated or re-sent delivery now gets the same decision, and money never moves twice, even if the payments service forgets its keys.
During a help desk outage we retry inside the deadline, answer `deferred` in time, and finish the work once after it recovers.
Next is the change order: switch to policy version 2 while traffic continues and report it live.
