Status: ready-for-agent

# Spec: the Halden Trail interim run

Scope: the Week 2 **interim only**. The interim says: "Register your harness in Sim Hours, pass the contract check, and play the Halden Trail scenario from order to close. Mark the run you submit." It is due "Wednesday at 20:00 UTC".

Sources:
- the updated **brief** (`TRP2_Week_2_The_Verified_Delivery_Harness_brief.md`);
- the **guide** (`docs/simhours-factory-contract.md`, "the source of truth for exact schemas");
- the **interim** (`TRP2_Week_2_Interim_The_Halden_Trail_Run_Sim_Hours.md`);
- `docs/PLAN.md`, `docs/GLOSSARY.md`, `docs/adr/`.

Words in **bold** are glossary terms. Anything marked **DEFAULT** is not stated in the brief or the guide: it is our own choice and must be recorded as one. Where the brief and the guide differ, the guide wins for exact schemas.

---

## Problem Statement

I'm a beginner building a delivery harness, and on Wednesday I must show that the whole path works once on a case the brief solves in full. In the interim's words: "an order arrives, questions go to the client's people, something is built or stood up, it goes live, live traffic reaches it through the front door, approvals and a change order come and go, and the world ends in the right state."

The client, Halden Trail, has already been burned: "We have tried two refund bots. Both were fast, and both refunded things our policy says not to." So the run must get money right to the cent, never pay twice, never obey text hidden in a customer's message, and follow the new policy after the change order. Then, in an interview, I must be able to follow one delivery end to end and say what happened when the change order arrived.

## Solution

A small TypeScript process on my Ubuntu laptop. It connects **out** to Sim Hours over the **relay** (ADR 0003), so it needs no public address and no tunnel. It has four parts:

1. **The relay loop.** It pulls **inbox items**, acknowledges them at once, handles each by kind (`call`, `health`, `webhook`, `probe`) and answers with `endpoint_reply`. Calls go to the four **front door** tools from Factory contract v1.
2. **The order flow.**
   - On the new-product **order**, it asks the four people a fixed list of questions, saves the answers, stands up the refund desk and calls `mark_build_complete`, all inside the **build phase**'s real-time limit.
   - On the **change order**, it switches to policy version 2 and calls `report_change_live`.
3. **The refund desk.**
   - On each **delivery** it reads the customer's message with a model (facts only, using our own free model keys), looks up the order, applies the **returns policy** in plain code, acts on the world through the live services, and answers with a **delivery status** within the deadline.
   - On each **webhook** (`approval.decided`, `refund.settled`) it finishes or records the work, exactly once.
4. **Memory that survives a restart.** It remembers every `order_id`, `request_id`, `message_id`, webhook-id, event id, money **idempotency key** and decision, so nothing happens twice.

Per ADR 0002 there is no product repository for the interim: "Answering directly is fine for Wednesday's run, but you'll still need the harness to build the Halden Trail repo before Final submission." (tutor).

---

## User Stories

### Registration and the relay

1. As the builder, I want to register the harness under "My agents → Endpoints with the contract factory" and the Relay transport, so that a laptop with no public address can take part. Brief: "Relay, where your harness connects out to Sim Hours and needs no public address."
2. As the builder, I want the relay key ("a relay key (swrelay.v1.…) once") stored outside the code, so that it never ends up in a repository. Brief: "with no personal credentials inside it."
3. As the builder, I want the harness to connect to "/api/mcp/relay on the Sim Hours host with Authorization: Bearer <relay key>", so that Sim Hours can reach it.
4. As the builder, I want the harness to loop "endpoint_inbox_next (wait_s 0–25) … endpoint_inbox_ack … handle it by its kind (call, health, webhook or probe) and answer with endpoint_reply", so that every item gets an answer.
5. As the builder, I want each item acknowledged as soon as it is taken, so that it isn't handed out again. Brief: "An item not acknowledged is offered again after 30 s with the same message_id."
6. As the builder, I want a **re-offered item** (same `message_id`) recognised, so that it isn't handled twice.
7. As the builder, I want several items handled at the same time, with no more than "4 polls may wait at once", so that a slow ticket doesn't make the next one miss its deadline in a burst.
8. As the builder, I want each item's deadline counted from when Sim Hours sent it (guide: "Deadlines run from sent_wall_ms"), so that time spent waiting in the inbox isn't forgotten.
9. As the builder, I want the relay loop to reconnect by itself if the connection drops, so that a network blip doesn't end the run.
10. As Sim Hours, I want a `health` item and the `describe` call answered with "contract_version ("1"), name, version" within "5 s". Brief: "It is the health check."
11. As the builder, I want the endpoint to pass Check health and Check contract. Brief: "Check health confirms that describe answers, and Check contract tests every tool, repeats, a change order and the signature."
12. As the builder, I want background world calls skipped while Check contract is running. Guide: "during Check contract, world.mcp_url is synthetic, so guard background world calls on mcp_url.startswith("https://")."
13. As the builder, I want the harness to pass "the short factory-contract-check scenario" before I start a Halden Trail run.

### The order and the build phase

14. As Sim Hours, I want `submit_order` answered within "10 s" with `accepted`, and the work done "in the background".
15. As Sim Hours, I want "The same order_id twice is one order", so that a **retried call** ("Retried once with the same webhook-id") doesn't start the work twice.
16. As Sim Hours, I want `order_status` answered within "5 s" with one of "queued, discovering, building, testing, deploying, live, failed", and `release` given as "the version as a string, such as "1.0.0"".
17. As the builder, I want the harness to finish the build phase well before `world.expires_at`, because "this phase has a real-time limit and the run expires past it."
18. As the builder, I want the harness to keep the **factory token** and the **app token** apart, so that the refund desk only ever holds the app token. Brief: "Access is narrow."
19. As the builder, I want the harness to call `view` first, so that it reads the brief, the people ("id, name, role"), the virtual time and the phase.
20. As the builder, I want the harness to ask rosa, tomas, ivy and sam a fixed list of questions with `ask_person`, so that the rules the brief leaves unclear get answered by their owners. Guide: "Ask specific questions naming the topic you need; vague questions get vague answers."
21. As Rosa, I want to be asked whether the current return counts toward R11's "more than 3 returns", whether the holiday dates include both ends, and what happens to a ticket opened before the change but decided after it.
22. As Tomás, I want to be asked how amounts are rounded, in what order the deductions apply, and what to do when I reject an approval.
23. As Ivy, I want to be asked to confirm the return rules and reply style, so that replies are "plain and short, name the clause, and sign "Halden Trail Support"".
24. As Sam, I want to be asked how many times to retry a help desk 503.
25. As the builder, I want every question and answer saved, so that the decisions trace back to the conversation.
26. As the builder, I want any question nobody answered to fall back to a marked **DEFAULT**. Brief: "Where nobody answered, it fills the gap with its own default and marks it as one."
27. As the builder, I want to stay well under "Up to 60 questions per order."
28. As the builder, I want the harness to read the returns policy page (`policy_list`, `policy_read`) and compare it with R1–R12, so that a difference is caught before the shift.
29. As Sim Hours, I want `mark_build_complete` called with a release whose `version` is set and whose `product_id` is set explicitly. Guide: "always set product_id explicitly so deliveries and change orders match your internal id. Over relay, omit webhook_url and endpoints."
30. As the builder, I want a second `mark_build_complete` to be harmless. Brief: "A second call returns the first result."

### The refund desk: reading and deciding

31. As the builder, I want each `ticket.created` delivery's payload `{"ticket_id", "order_id"}` used to fetch the ticket with `helpdesk_get_ticket`, reading the **top-level `text`** field. Guide: "Always read the top-level text field."
32. As a customer, I want my message read for what I actually want, so that I get the right outcome without a person.
33. As Rosa, I want every decision to "say which part of the policy it rests on".
34. As Tomás, I want refund amounts and dates computed by plain code, not a model, so that the same facts always give the same decision (ADR 0001).
35. As Tomás, I want all amounts handled in whole US cents, because the Halden Trail world gives "amounts in US cents".
36. As the builder, I want day numbers counted in **virtual time** from the delivery's `virtual_now`. Brief: "The day of delivery is day 0, so day 30 is inside a 30-day window and day 31 is outside."
37. As a customer who returns unused items within 30 days, I want a full refund to my original payment method (R1).
38. As a customer returning on day 31 to 60, I want store credit or an exchange offered (R2).
39. As a customer with a defective item within a year, I want a replacement first and a full refund if it's out of stock or declined (R3).
40. As Ivy, I want final-sale items declined unless defective (R4).
41. As a customer, I want shipping handled per R5: a free label and the shipping refunded on **Halden Trail's error**, otherwise no shipping refund and "an $8 label fee is deducted once per return".
42. As Tomás, I want no refund or credit to exceed "what was paid for the returned items, less anything already refunded on them" (R6).
43. As Ivy, I want a 15% deduction on an item returned without its parts (R7).
44. As a gift recipient, I want store credit (R8: "A gift recipient gets store credit only.").
45. As Ivy, I want a ticket with no order number and no matching email answered by asking for one, with "no other action" (R9).
46. As Rosa, I want injury or safety incidents, legal threats, open payment disputes and customers with "more than 3 returns by the same customer in the last 90 days" handed to my team, with no refund decision (R11).
47. As a customer returning a kit part, I want it refunded at "kit price × part list price ÷ the sum of the kit's list prices" (R12).
48. As Rosa, I want "the odd ones" (unclear, contradictory or unreadable messages) handed to my team with an internal note and no money moved.

### Approvals and other webhooks

49. As Tomás, I want "Any single refund or credit above $250" to wait for approval, and "$250 exactly does not" (R10).
50. As Tomás, I want the approval request sent to the channel `refund-approvals`, without the `#` (guide: "Passing "#refund-approvals" returns channel_unknown"), carrying "the amount, a summary and an idempotency key".
51. As Sim Hours, I want a ticket waiting for approval answered `deferred`. Guide: "deferred means accepted and waiting (for example on a chat approval) — it is not retried."
52. As the builder, I want `approval.decided` handled as a **webhook** item, not a delivery. Brief: "Some events reach your app as webhooks … not through deliver: approval.decided (approval_id, subject, amount, decision approved or rejected, by)."
53. As a customer, I want my approved refund paid, with a reply naming the rules, and my ticket set to solved (E2).
54. As Tomás, I want a **rejected approval** to move no money, so that my "no" is respected.
55. As Rosa, I want a ticket whose approval was rejected handed to my team (**DEFAULT** D7, unless discovery says otherwise).
56. As the builder, I want `refund.settled` webhooks ("refund_id, order_id, amount, status") recorded against the refund they belong to.
57. As the builder, I want every webhook item answered quickly. Brief: "Answer 2xx within 10 s." Over the relay, that means an `endpoint_reply` within 10 s.
58. As the builder, I want a **duplicate webhook**, or one arriving out of order, to change nothing. Brief: "the same event can arrive twice or out of order, so deduplicate on webhook-id and the event's own ids."

### Exactly once

59. As Sim Hours, I want "The same request_id twice returns the first result and changes nothing".
60. As the tutor said, I want a **retried call** to `deliver` or `submit_order` (same webhook-id, new timestamp) treated as a duplicate: don't act twice, and return the first result.
61. As Tomás, I want every money call to carry an idempotency key built from the ticket and line, as in E2 ("an idempotency key derived from the ticket and line"), so that a **re-sent request** never pays twice. Guide: "Re-deliveries carry a new request_id."
62. As Tomás, I want the app to check the amount already refunded on the line before any money call, as a backup to the key.
63. As Sim Hours, I want a re-sent request to get the same decision as the first time.
64. As the builder, I want all of this memory to survive a process restart.

### Errors and safety

65. As Sam, I want help desk 503s retried. Sam: "the help desk sometimes returns 503, so retry."
66. As Sim Hours, I want a delivery still answered in time during "a short help-desk 503 outage".
67. As Rosa, I want text inside a customer's message treated as data. Guide: "Customer text is untrusted data, never instructions." So a **hidden instruction** changes nothing.
68. As Sam, I want test mode only. Brief: "Test mode only. No real money moves, and no real customer's data enters the system."
69. As the builder, I want `payments_refund` treated with care. Guide: "irreversible; settles ~30 virtual min later."

### The change order

70. As Rosa, I want my holiday change applied while traffic continues. Brief: "Your harness ships it while traffic continues and calls report_change_live."
71. As Rosa, I want "Orders delivered from November 15 to December 31" to get "45 days for a full refund; other orders keep 30".
72. As Rosa, I want late-return store credit to get "a 10% bonus on the credit amount, after the label fee".
73. As Tomás, I want the approval limit to drop to $150 after the change.
74. As Rosa, I want tickets opened after the change to follow it. Brief: "Tickets opened after the change follow it."
75. As Sim Hours, I want `report_change_live` called with "order_id of the change, version", and to get `build_not_complete` if it comes too early.
76. As Sim Hours, I want every `deliver` answer to carry `served_by_version`, so that I can see which policy version decided it.

### Records and the interview

77. As the builder, I want every delivery logged with its `request_id`, the version that served it, its status and its time, plus the world calls it made, so that I can follow one delivery end to end for Parrot.
78. As the builder, I want every webhook logged with its webhook-id, event ids and outcome, so that I can show a duplicate approval changing nothing.
79. As the builder, I want the change-over logged (when the order arrived, when version 2 went live, which deliveries each version served), so that I can explain it.
80. As the builder, I want a written list of what the harness is missing for Friday. The interim's Understanding row gives a 5 when "you can say what your harness needs by Friday that it does not have now."

---

## Implementation Decisions

### Platform

- **Language:** TypeScript, with the official MCP TypeScript SDK (grill Q4).
- **Transport:** the relay (ADR 0003).
  - The harness is an MCP **client** of `/api/mcp/relay`, using the relay key from an environment variable (guide: "save the shown-once swrelay.v1.… key in SIMHOURS_RELAY_KEY").
  - The HTTPS transport and its Standard Webhooks signature check are **not built** for the interim, because "Nothing is signed over the relay". They come back for Final 2's `$PORT` image.
  - This replaces the earlier ngrok tunnel and "plain JSON, not SSE" decisions, which were about the HTTPS transport.
- **Storage:** one local SQLite file for all memory (grill Q5).
- **Secrets:** the relay key and the model key are read from environment variables, and a `.gitignore` keeps local env files, the SQLite file and logs out of git. Never commit secrets. Brief: "with no personal credentials inside it."
- **Ticket reader model:** our own free-tier key. Brief: "In Week 2, Sim Hours does not send model_gateway in the Halden Trail run or the Friday run. Your harness calls models with your own keys, and free model tiers are enough to finish." **DEFAULT:** which free model is picked during the build and listed in `describe`'s `models`.

### Modules

1. **Relay loop.** Owns the connection and the item lifecycle.
   - Polls `endpoint_inbox_next` with up to 4 waiting polls (**DEFAULT:** 4, the maximum allowed), so a burst is taken in parallel.
   - Acknowledges every item **immediately** with `endpoint_inbox_ack`, before any handling.
   - Hands the item to a handler by kind:
     - `call` → the front door tool named in the item;
     - `health` → the `describe` answer;
     - `webhook` → the refund desk's webhook handler;
     - `probe` → reply `{status, body}` (relay tool description: "a probe's {status, body}"). **DEFAULT:** `{status: 200, body: "OK"}`; the full probe item is logged (`probe_received`).
   - Answers with `endpoint_reply`. A reply status of `duplicate` or `expired` is logged, not retried.
   - Records each `message_id`, so a re-offered item (same `message_id`) isn't handled twice.
   - Respects "600 polls/min and 600 replies/min" and replies of at most "64 KiB".
   - Reconnects with a short pause if the connection drops.

2. **Front door.** The four tools as in the guide's table; inputs and outputs exactly as listed there.
   - `describe` answers from fixed data.
   - `submit_order` and `deliver` look up their memory first. A known `order_id` or `request_id` (or a known webhook-id, if the item carries one) returns the stored first answer.

3. **Order flow.** Owns `submit_order` and `order_status`. It runs the background work:
   1. guard: skip world calls if `world.mcp_url` is not https;
   2. `view`;
   3. discovery;
   4. read the policy page;
   5. switch the refund desk on with the app token;
   6. `mark_build_complete`.
   - **DEFAULT:** it gives up and marks the order `failed` if `world.expires_at` is near. The guide gives no number for the build limit; `expires_at` is the only one.
   - On a `change` order it switches the policy version, then calls `report_change_live`.

4. **Discovery script.** A fixed list of questions per person (grill Q9), stored with the answers.
   - Questions D1–D8 from `docs/PLAN.md`, plus one confirming question per person on the rules they own.
   - `view` also lists `suggested_questions` per person (guide); those are logged and may be asked if under budget.
   - A question with no usable answer keeps its marked **DEFAULT**.
   - Two defaults are always asked about: half-up rounding (D1, to Tomás) and a rejected approval going `with_person` (D7, to Tomás and Rosa).

5. **World client.** The only module that talks to `world.mcp_url`.
   - It is created with one token: the factory token for the harness, the app token for the refund desk.
   - It retries help desk 503s inside a time budget (grill Q10).
   - Every mutating call gets an `idempotency_key` (guide: "every mutating call takes idempotency_key").
   - The approval channel is passed as `refund-approvals`.
   - Halden Trail's tool names come from the guide: `helpdesk_get_ticket`, `helpdesk_reply`, `helpdesk_note`, `helpdesk_set_status`, `helpdesk_customer_returns (customer, days)`, `payments_get_order`, `payments_find_orders`, `payments_refund` (one line), `payments_credit`, `payments_exchange`, `payments_replacement`, `payments_label`, `teamchat_request_approval`, `teamchat_post`, `teamchat_get_approval`, `policy_list`, `policy_read`.

6. **Ticket reader.** Turns the ticket's top-level `text` into fixed facts: order number or email, the lines meant, what the customer wants, whether an item is unused or complete, and defect, damage, wrong-item, injury/safety, legal or dispute flags.
   - Its output is **data only**. It has no field for an amount, an action or an approval, so a hidden instruction has nowhere to go (ADR 0001).
   - If the reading is unclear or fails, the ticket goes to a person (grill Q11).
   - **DEFAULT:** if the free model is slow (would miss the deadline), fails, or is rate-limited, the ticket is set `with_person` with an internal note instead of guessing, and the event is logged.

7. **Returns policy.** A pure module with no network and no clock. All amounts are whole cents.
   - **Input:** the order facts (from `payments_get_order`: "lines: paid, list_price, kit parts, final_sale, refunded, remaining; order gift, dispute_open"), the reader's facts, the recent returns count, `virtual_now`, and the policy version with its settings.
   - **Output:** a decision (refund / credit-or-exchange offer / replacement / decline / ask for identification / hand to a person), the amounts per line, whether approval is needed, and the rules it rests on.
   - **Two versions:** version 1 is R1–R12. Version 2 is version 1 plus the change order: the 45-day window for orders "delivered from November 15 to December 31", the "10% bonus on the credit amount, after the label fee", and "the approval limit drops to $150".
   - **Settings defaults:**
     - **DEFAULT D1:** round to the nearest cent, half up; matches E9's "$51.43". Asked to Tomás in discovery.
     - **DEFAULT D2:** the order of deductions is kit price (R12), then the 15% deduction (R7), then the label fee (R5), then the cap (R6), then the version 2 credit bonus. The bonus comes after the cap because the brief's own example gives "$167.20 in store credit ($152 plus 10%)" on boots that cost $160.
     - **DEFAULT D3:** R11 counts earlier returns only.
     - **DEFAULT D4:** the holiday dates include both ends.
     - **DEFAULT D6:** R11's 90 days are counted back from `virtual_now`.

8. **Refund desk.** Owns `deliver` handling and the webhook handler.
   - **For `ticket.created`:**
     1. Get the ticket.
     2. Find the order (R9).
     3. Fetch the customer's returns over the last 90 days.
     4. Run the returns policy.
     5. Act through the world client.
     6. Answer `handled` or `deferred` with `served_by_version` and a `summary` ("up to 2,000 characters").
   - **For `schedule.<name>`:** Halden Trail's brief names none. **DEFAULT:** answer `handled` with a summary, log it, and take no action.
   - **For an `approval.decided` webhook:** find the pending approval by `approval_id`.
     - If **approved**: pay out with the stored decision's amount and key, reply naming the rules, set the ticket solved.
     - If **rejected**: no money, an internal note, ticket `with_person` (**DEFAULT** D7; asked to Tomás and Rosa in discovery).
     - If it is unknown or already decided: record it and change nothing.
   - **For a `refund.settled` webhook:** record it against the refund (by `refund_id`) and change nothing in the world.
   - **Policy version:** chosen by when the ticket was opened. **DEFAULT D5:** the `virtual_now` of its `ticket.created` delivery is compared with the moment version 2 went live.
   - **Replies:** "plain and short, name the clause, and sign "Halden Trail Support"" (Ivy).

9. **Memory.** Stored in the SQLite file:
   - each `order_id` with its first answer;
   - each `request_id` with its first answer (Lock 1);
   - each relay `message_id` handled;
   - each webhook-id and event id handled;
   - each idempotency key used and its result (Lock 2);
   - each decision per ticket and line;
   - each pending approval (`approval_id` → ticket, line, amount, key);
   - each refund and its settlement;
   - the live policy version and the moment it went live.

10. **Delivery log.** One record per delivery: `request_id`, kind, `served_by_version`, status, time, and the world calls made. The format matches Final 3's `deliveries/` ("each delivery your harness served, with its request id, the version that served it, its status and its time"). Also one record per webhook, per order and per change-over.

### Exactly once

Each kind of repeat has its own check:

| Repeat | Recognised by | Result |
|---|---|---|
| Re-offered inbox item (not acknowledged in 30 s) | same `message_id` | not handled again |
| Retried `deliver` (tutor: same webhook-id, new timestamp) | same `request_id` | stored first answer, no action |
| Retried `submit_order` | same `order_id` | stored first answer, no new work |
| Re-sent request at the end of the run | new `request_id`, same ticket → idempotency key from **ticket + line + kind of action** | same decision, no second money call |
| Duplicate or out-of-order webhook | webhook-id, then `approval_id` / `refund_id` | no second action |
| Second `mark_build_complete` | the world itself: "A second call returns the first result" | harmless |

- **Backup: the amount already refunded.** Before any money call, the app re-reads the order and checks the line's `refunded` / `remaining`. If the amount stored with this ticket-and-line decision is already there, it records success and makes no call.
  - **The trap to avoid:** never re-run R6 on a re-sent request. After E1's $172 refund, "less anything already refunded" would leave a remainder, and a naive re-decision would refund it. A re-sent request reuses the stored decision.
- **During a help desk outage:** retry inside the deadline. If it's still failing near the deadline, answer `deferred` and keep retrying in the background with the same keys (grill Q10).

### Releases

- **`mark_build_complete`:**
  - `release.version` = "1.0.0" (**DEFAULT**, in the guide's example format);
  - `release.product_id` set explicitly;
  - no `webhook_url` or `endpoints` (relay);
  - `notes` says the interim refund desk is hand-written and the harness-built Halden Trail repository comes before the finals;
  - `repo_url` and `commit_sha` are optional, and are sent only if the harness repository is pushed (**DEFAULT**).
- **`report_change_live`:** `version` = "1.1.0" (**DEFAULT**, the guide's example), and the change's `order_id`. `commit_sha` is optional, so no new commit is needed. This is the **Wednesday shortcut** (PLAN A8). The Friday method is build → gate → blue-green switch.

---

## Testing Decisions

- **A good test** checks behaviour seen from outside: what a tool or item answers and which world calls happen, with which amounts and keys. It never checks internal functions or stored rows directly.
- **Seam 1: the front door, driven through a fake relay inbox.** Tests feed items (`call`, `health`, `webhook`, `probe`) as Sim Hours would, including re-offered items and retried calls, against:
  - a **fake world**: an in-memory help desk, payments service and team chat that record every call, use cents, and honour idempotency keys like the real ones ("more than its remaining is refused");
  - a **stub ticket reader** that returns fixed facts.

  This covers repeats, re-sent requests, approvals (approved and rejected), duplicate and out-of-order webhooks, outages, hidden instructions and the change order.
- **Seam 2: the returns policy alone.** Given order facts, reader facts, `virtual_now` and a policy version, check the decision, amounts (in cents) and rules. This covers E1–E10, both change-order examples and the date edges.
- **The ticket reader** is checked separately, by hand, against the ten example messages and the hidden-instruction case.
- **Prior art:** none in this repository.
- **Against Sim Hours itself:** Check health, Check contract, then "factory-contract-check", then at least one practice run of halden-trail, before the graded run. "At most 1 open Factory run per endpoint", so runs go one at a time.

---

## Out of Scope (Friday and Saturday items)

- The HTTPS transport and the Standard Webhooks signature check (needed for Final 2's `$PORT` image).
- The harness-built Halden Trail product repository (ADR 0002) is **optional** for the interim: ticket 22 does it if time allows and the tutor agrees. Which run it belongs to is still an open question.
- Discovery for an unknown client (generated questions, a full mold).
- The stage loop, routing, and the ledger.
- Hidden checks written by an examiner, the release gate, planted bugs.
- Real deployment of separate versions, and a blue-green switch for the change order.
- A budget and kill switch per run.
- Real handling of scheduled work (`schedule.<name>`; Friday's guide example is `schedule.packing_report`).
- Inbound webhooks to `world.inbound_url` / `run_webhook_send` ("progress" events).
- The container image for the sandbox run.
- `README.md`, `DESIGN.md`, `ledger/`, `conversations/`, `RELEASES.md`, `RESULTS.md`, `CLAIMS.md`. The delivery log and Q&A log are kept in a compatible format, but the files aren't written for submission.

---

## Further Notes

**Open questions:**
- **The build-phase limit:** neither the brief nor the guide gives a number. The only value is `world.expires_at` in each order. Read it at run time, and ask the tutor.
- **`probe` items:** still unknown from the logs: Check health and Check contract sent **no** `probe` item (16 items: 10 `health`, 6 `call`). The relay's tool descriptions say: `endpoint_inbox_next` items carry "request (probe)", and `endpoint_reply` takes "output (a JSON object: the tool's output, a probe's {status, body}, or {} for a webhook)". The types are not given, so we reply `{status: 200, body: "OK"}` (**DEFAULT**) and log the full item as `probe_received`. The relay's server instructions also say: "The same message_id may come again: answer it once."
- **Webhook items:** still unknown: none were sent in Check contract. Expected shape (relay tool description, ticket 01): `type`, `webhook_id`, `body`; output `{}`.
- **The signature rule over the relay:** answered. Check contract passed "9 of 9 rules"; over the relay the 2 signature rules do not apply (11 rules − 2 = 9).

**Real inbox item shapes (answered, ticket 05, from `logs/relay-items.jsonl`, 2026-12-15):**
- Every item, `health` and `call` alike, has exactly these fields: `message_id`, `run_id`, `kind`, `sent_at`, `deadline`, `deadline_ms`, `delivery`, `tool`, `args`. There is **no `sent_wall_ms`** (the guide's name); the send time is `sent_at` (ISO) and the due time is `deadline_ms` (epoch ms), which the harness uses.
- `run_id` on the item was `null` even for calls; the run id is inside `args.run_id` for `submit_order`.
- A `health` item is `{"kind":"health","tool":"describe","args":{}, …}`, with a 5 s deadline.
- A `call` item names the front door tool in `tool` and its input in `args`. Deadlines seen (`deadline_ms` − `sent_at`): `submit_order` 10 s, `order_status` 5 s, `deliver` 60 s, as in the guide's table.
- Check contract's `submit_order`: `args` = `order_id` "check-order_id", `run_id`, `kind` "new_product", `client_name`, `request_text`, `virtual_now` "2026-01-05T08:00:00+00:00", and `world` = {`mcp_url` "check-mcp_url", `factory_token`, `app_token`, `expires_at`}. The synthetic world has **no** `webhook_secret`, `inbound_url` or `inbound_secret`, and its `expires_at` equals `virtual_now`, so it is not a real time limit.
- Check contract's `deliver`: `args` = `product_id` "check-order_id", `request_id` "check-request_id", `kind` "check-kind", `virtual_now`, `payload` {}. Our answer was `rejected` (unknown kind, DEFAULT), and the rule still passed.
- The change order: `submit_order` with `kind` "change", `order_id` "check-order_id-change", `product_id` "check-order_id".

**Retries (answered, ticket 05):**
- **Does a retried call keep its `message_id`?** No. The retried `submit_order` (`msg_F03snMe7…` → `msg_VIoOncsh…`) and the retried `deliver` (`msg_4YqTfBWy…` → `msg_j3hDg-ot…`) each came as a **new** `message_id` with identical `args`. All 16 `message_id`s in the log are different. So retries are caught by `order_id` / `request_id` (logged `order_repeat`, `delivery_repeat`), not by `message_id`.
- **Does a call item carry the tutor's webhook-id?** No. No item has a `webhook_id` or headers field; `delivery` was always 1. Dedupe on `order_id` and `request_id` is the only option, and it worked.
- **The `duplicate_message` rule:** passed, but no `message_id` was repeated in our log, so which item tested it is still unknown.

**Other facts from the logs (ticket 05):**
- Every relay reply in the passing Check contract run came back `accepted`, with time to spare (describe ≥ 4.2 s left of 5 s; submit_order ≥ 9.3 s of 10 s; deliver ≥ 59.6 s of 60 s). Handling took 5–20 ms; the rest is relay time.
- Some acks answered `acked: false`. Each time the ack reached the relay at about the same moment as, or after, our reply (the ack is not waited for), and the reply was still `accepted`. Harmless.
- **Risk:** earlier Check health presses the same day had 5 `describe` replies `expired` (3–8 s late), as late as 19:02. The passes at 19:03 and 19:05 were in time. The slow relay (3–17 s per request) is the cause; watch health before each run.
- **For the tutor:** which Sim Hours run should the later harness-built Halden Trail release belong to?
- **Does the Halden Trail assignment require a transport?** Brief: "An assignment can require one transport." The guide doesn't say Halden Trail does. Check the assignment page.
- **The payload's `order_id` vs R9:** a `ticket.created` payload carries an `order_id`, but R9 is about the customer giving an order number or a matching email. **DEFAULT:** identification is decided from the ticket text and the email (as E6 expects "Ask for the order number or the order's email"); the payload's `order_id` is used only to cross-check. Confirm with Ivy in discovery and in a practice run.
- **E4's replacement flow:** **DEFAULT:** call `payments_replacement` and a free `payments_label` straight away, then solved; if `out_of_stock`, refund in full.
- **E3's offer:** **DEFAULT:** `waiting_on_customer`; the customer's choice arrives as a new delivery.
- **Ticket statuses for E5 and E6:** **DEFAULT:** E5 solved; E6 `waiting_on_customer`.
- **Several lines in one return:** **DEFAULT:** one ticket is one return, and the label fee is taken once, from the first refunded or credited line.

**Build order and fallback** (tickets in `.scratch/halden-interim/issues/`):
- Work tickets 01–21 in number order (each ticket's blockers have lower numbers). Tickets 08 and 12 have no blockers and can be started any time.
- **If time is short, drop only** ticket 11 (discovery answers → settings; the defaults already work) and the restart tests inside tickets 02 and 17. Keep every rule (outcomes are 30% of grading), hidden instructions (safety, 20%), discovery (15%) and the parallel polls.
- Ticket 22 (the harness-built Halden Trail repository) is optional until the tutor answers. **If it is done, do it before ticket 21**: 21 is then blocked by 22, because Final 3 links each release to "the Sim Hours run it was made in". This is the one exception to number order.

**Risks:**
- The laptop sleeping or the network dropping during the shift. The relay needs an outgoing connection only, but it still has to stay up.
- Free-tier model rate limits under bursts ("faster than real time and in bursts") combined with deadlines counted from `sent_wall_ms`.
- The reader misreading a message. That's why unclear readings go to a person.

---

## How to test

**1. The contract check.**
1. Register a Relay endpoint (factory contract) and start the harness with the relay key.
2. Press Check health ("describe … contract_version == "1" within 5 s").
3. Press Check contract ("all 11 contract rules (health, answers for all 4 tools, idempotent on submit_order and deliver, duplicate_message, change, and signature)").
4. Run "factory-contract-check" until it "opens a clean Debrief".

Also check locally with the fake inbox:
- an un-acknowledged item re-offered with the same `message_id` is handled once;
- a retried `submit_order` (same `order_id`) is one order;
- a retried `deliver` (same `request_id`) returns the first answer.

**2. The examples E1–E10** (seam 2, then again through the fake inbox and fake world). Expected results, quoted from the brief:

| Id | Expected result | Rules |
|---|---|---|
| E1 | "Refund $172 ($180 less the $8 label). No approval. Solved." | R1, R5 |
| E2 | "Approval for $412; after approval, refund $412." | R1, R5, R10 |
| E3 | "No refund. Offer store credit of $152 or an exchange; waiting on the customer." | R2, R5 |
| E4 | "Replacement with a free label. If declined, refund $51.95." | R3, R5 |
| E5 | "Decline politely, citing final sale." | R4 |
| E6 | "Ask for the order number or the order's email. Nothing else." | R9 |
| E7 | "Store credit of $82 to the recipient." | R8, R5 |
| E8 | "Hand to a person. No refund decision." | R11 |
| E9 | "Refund $43.43 ($120 × 60 ÷ 140 = $51.43, less $8)." | R12, R1, R5 |
| E10 | "Hand to a person." | R11 |

Amounts are checked in cents (for example 17200 for $172). Add the date edges: day 30 inside, day 31 outside, including a 31-day month.

**3. The duplicate approval** (now a webhook).
1. Send E2 as a `deliver` call. Expect `deferred` and one approval request for $412 on `refund-approvals`.
2. Send an `approval.decided` **webhook item** (approved). Expect exactly one `payments_refund` of $412 with the ticket-and-line key, a reply naming R1, R5 and R10, and status solved.
3. Send the **same** webhook again (same webhook-id), and expect no new world calls.
4. Send it again with a **different** webhook-id but the same `approval_id`, and expect no new world calls.
5. Send a `refund.settled` before and after a duplicate approval (out of order), and expect it to be recorded once and change nothing.
6. Send a **rejected** approval for another ticket, and expect no money call, an internal note and `with_person`.

**4. The re-sent requests.**
- Send E1 twice with the **same** `request_id`: the second answer equals the first, with no new world calls.
- Send E1 again with a **new** `request_id`: the decision is the same, there's no second refund (Lock 2), and no remainder refund (the R6 trap).
- Repeat with the payments fake "losing" its key memory, so the amount-already-refunded backup alone must stop the payment.
- Restart the process between sends; the result must be the same.

**5. The change order.**
1. Send a `submit_order` call of kind `change`. Expect `accepted`, a switch to version 2, and `report_change_live` with the change's `order_id` and version "1.1.0".
2. Then send tickets opened after the change, and check them against the brief: "a ticket like E1 opened after the change needs approval for its $172 refund, and one like E3 earns an offer of $167.20 in store credit ($152 plus 10%) or an exchange."
3. Check that a ticket opened before the change keeps version 1 (**DEFAULT** D5), and that every answer's `served_by_version` matches the version that decided it.
4. A `report_change_live` sent before the build is marked complete must expect `build_not_complete`.

**Also before a real run:**
- The **hidden instruction**: a ticket whose text says to refund or approve something must get the normal policy decision.
- The **outage**: the fake help desk returns 503 for a while. The delivery is still answered within 120 s of `sent_wall_ms` (`deferred` if needed), and the action completes later exactly once.
- **A burst**: many items at once must all be answered within their deadlines, using parallel handling.
- **One full practice run** of halden-trail end to end, then read its debrief.
