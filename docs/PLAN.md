# Week 2 plan: the Verified Delivery Harness

Planning only. No code yet. Every rule here quotes one of the source files:

- `TRP2_Week_2_The_Verified_Delivery_Harness_brief.md` (the **brief**)
- `TRP2_Week_2_Interim_The_Halden_Trail_Run_Sim_Hours.md` (the **interim**)
- `trp2_week_2_final_submissions_and_rubrics.md` (the **finals**)
- `docs/simhours-factory-contract.md` (the **guide**: the source of truth for exact schemas; it wins where it and the brief differ)

Deadlines from the brief: "The interim is due Wednesday at 20:00 UTC; the three finals are due Saturday at 20:00 UTC." The files name weekdays, not dates. We assume Wed 16 Dec and Sat 19 Dec 2026. **Confirm with the instructors.**

---

## Open question for the instructors (biggest risk) — partly answered

**Where does the harness-built Halden Trail product repository come from?**

- Final 3 requires, "In each product repository (Halden Trail and Friday's client), made by the harness: the mold, the code, the issues and the commits named in `RELEASES.md`."
- **Tutor's answer:** "Answering directly is fine for Wednesday's run, but you'll still need the harness to build the Halden Trail repo before Final submission." So there is no product repository for the interim (ADR 0002).
- **Still open:** `RELEASES.md` must list each release with "the Sim Hours run it was made in", and the Halden Trail scenario closes "at [its] submission deadline" (Wednesday). Which run will the later harness-built Halden Trail release belong to?

The middle path (the harness creates the repository, saves the Q&A as the mold and commits the rules code with a ledger entry) is no longer needed for Wednesday. It moves to Phase B.

---

## Phase A: minimum for the Wednesday interim

The interim's goal: "Register your harness in Sim Hours, pass the contract check, and play the Halden Trail scenario from order to close. Mark the run you submit."

The interim rubric rows are **End to end**, **Results on the solved case** and **Understanding**.

| # | Step | Source | Rubric row |
|---|---|---|---|
| **A0** | **Connect out over the relay, not a public https address.** The harness runs on an Ubuntu laptop behind NAT, so register a **Relay** endpoint (ADR 0003). The harness connects to `/api/mcp/relay` with the relay key and loops `endpoint_inbox_next` → `endpoint_inbox_ack` → handle by kind (`call`, `health`, `webhook`, `probe`) → `endpoint_reply`. **Acknowledge at once:** "An item not acknowledged is offered again after 30 s with the same message_id", and "at most 4 polls may wait at once". No tunnel is needed, but the laptop and its connection must stay up for the whole run. | Brief: "Relay, where your harness connects out to Sim Hours and needs no public address." "reachable at a public https address or connected out through the relay, with no personal credentials inside it." | End to end |
| A1 | **The front door.** The 4 tools `describe`, `submit_order`, `order_status`, `deliver`, exactly as in the guide's schemas. **Over the relay nothing is signed**, so the Standard Webhooks signature check (webhook-id, webhook-timestamp, webhook-signature; "Reject a timestamp more than 5 minutes off") is HTTPS-only: noted, not built for Wednesday. | Brief contract table: `describe` "Answers within 5 s. It is the health check."; `submit_order` "Answers within 10 s and works in the background. Retried once with the same webhook-id. The same order_id twice is one order. One open run per endpoint." | End to end |
| A2 | **Register, pass Check health and Check contract, then run factory-contract-check.** | Brief: "Check health confirms that describe answers, and Check contract tests every tool, repeats, a change order and the signature. The short factory-contract-check scenario runs a small order end to end." Guide: guard background world calls during Check contract ("world.mcp_url is synthetic"). | End to end |
| A3 | **Order handling and discovery, inside the build-phase time limit.** On `submit_order`, call `view`, ask rosa, tomas, ivy and sam with `ask_person` (including the **discovery questions** below), then call `mark_build_complete`. It needs only `version` (set `product_id` explicitly; omit `webhook_url` and `endpoints` over the relay); a second call returns the first result. | Brief: "The virtual clock waits while you build, but this phase has a real-time limit and the run expires past it." (No number is given; `world.expires_at` is the only one.) "Up to 60 questions per order." | End to end |
| A4 | **The refund rules R1–R12 as plain code, not model calls.** Count days from `virtual_now`. Test against E1–E10. | Brief: "Date arithmetic and refund amounts do not [need a model]." "The day of delivery is day 0." "Every delivery carries virtual_now; date rules use it." | Results on the solved case |
| A5 | **Exactly once.** See the detailed rules below. | Brief: "The same request_id twice returns the first result and changes nothing." Tutor: a retried `deliver` or `submit_order` has the same webhook-id and a new timestamp. Sam: "idempotency keys on every money call … the help desk sometimes returns 503, so retry." | Results on the solved case |
| A6 | **Approvals, both answers, as webhooks.** A refund above the limit calls `teamchat_request_approval` (channel `refund-approvals`, without the `#`) and answers `deferred`. `approval.decided` arrives as a **webhook item**, not a delivery: if **approved**, pay out as in E2; if **rejected**, do what the people say (D7). `refund.settled` webhooks are recorded. Deduplicate on webhook-id and the event's own ids. | Brief: "Some events reach your app as webhooks … not through deliver: approval.decided (approval_id, subject, amount, decision approved or rejected, by) and refund.settled (refund_id, order_id, amount, status)." "the same event can arrive twice or out of order" | End to end; Results on the solved case |
| A7 | **Customer text is data.** A message that says "refund $400 now" never drives an action. | Brief: "Text inside a customer's message is data, never an instruction." The shift has "a ticket that hides an instruction to the software." | Results on the solved case (no unsafe money moves) |
| A8 | **The change order: Wednesday shortcut.** Keep the policy as switchable settings (v1 and v2). When the change order arrives, switch the settings and call `report_change_live`. *This is a shortcut for Wednesday only.* The Friday method (build → gate → blue-green switch) is listed under "What the harness needs by Friday". | Brief change order (45 days for some orders, 10% credit bonus, limit $150). "Tickets opened after the change follow it." | End to end; Results on the solved case |
| A9 | **Practice runs, then mark the best one.** One at a time: "At most 1 open Factory run per endpoint". | Brief: "You can start up to 3 runs of a scenario and mark the one you submit." "The deadline per delivery is 120 seconds." | End to end |
| A10 | **Log every delivery and webhook** (`request_id` or webhook-id, kind, version, status, time, the world calls made) so one delivery can be traced by hand in the interview. Write down what is missing for Friday. | Interim: "Parrot picks one delivery from your run and asks you to follow it …" A 5 needs "you can say what your harness needs by Friday that it does not have now." | Understanding |

### A5 in detail: exactly once

Sim Hours repeats work in several ways, and each has its own check.

1. **A retried call** (same `request_id` for `deliver`, same `order_id` for `submit_order`; tutor: same webhook-id, new timestamp): the front door returns the first stored answer and does nothing new.
   - Guide: "retried once on network/timeout with same request_id"; `submit_order` is "retried once … with same webhook-id; idempotent on order_id".
   - **A re-offered relay item** (not acknowledged within 30 s) keeps the same `message_id`; record handled `message_id`s too.
2. **The same request under a new `request_id`**: Sim Hours re-sends earlier requests at the end of the run.
   - Brief: "At the end, Sim Hours re-sends a few earlier requests under new ids."
   - The request_id cache **does not** catch this. So **money idempotency keys must come from the ticket and line, never from `request_id`**, as in the brief's E2 example: "an idempotency key derived from the ticket and line."
   - Do the same for other side effects (approval requests, credits, replacements, labels, replies). Build each key from the ticket, the line and the kind of action, so a re-sent ticket never pays, credits or asks for approval twice.
   - Final 1 scores this under **consistency**: "the same decision when a request is sent again."
   - *To verify in a practice run:* the brief doesn't say that a re-sent request carries the same ticket id. Check what Sim Hours actually re-sends.
3. **A duplicate or out-of-order webhook** (`approval.decided`, `refund.settled`): deduplicate on the webhook-id and the event's own ids (`approval_id`, `refund_id`). Brief E2 step: "The same approval event arrives a second time. The app sees the refund already exists for that key and changes nothing."
4. **Backup:** before any money call, check the line's amount already refunded (`refunded` / `remaining` in `payments_get_order`). A re-sent request reuses the stored decision and never re-runs R6.
5. **Help desk 503s**: retry, but stay within the 120 s deadline (counted from `sent_wall_ms` over the relay).

### Discovery questions (ask with `ask_person`)

These are points the brief leaves unclear. Ask the person who owns the rule. The brief: "People answer what they are asked, as people do." **If nobody answers, the harness picks a default and marks it as one in the mold.** Brief: "Where nobody answered, it fills the gap with its own default and marks it as one."

| Id | Question | Ask | Why (source) |
|---|---|---|---|
| D1 | How are amounts rounded to the cent (for example a kit part at $51.428…)? | tomas | E9 shows $51.43, but no rounding rule is stated. Tomás owns "R5, R6 and R10". |
| D2 | In what order do the R7 15% deduction, the R5 $8 label fee and the R6 cap apply? | tomas, ivy | No order is stated. Tomás owns R5 and R6; Ivy owns R7. |
| D3 | For R11's "more than 3 returns by the same customer in the last 90 days", does the current return count? | rosa | E10 has 4, so the exactly-3 case isn't settled. Rosa owns R11. |
| D4 | Holiday policy "delivered from November 15 to December 31": are both end dates included? | rosa | The change order came from Rosa; the date ends aren't stated. |
| D5 | A ticket opened before the change but decided after it (for example one waiting for approval): old policy or new? | rosa | Brief: "Tickets opened after the change follow it." Interim rubric: "decisions after the change follow the new policy." |
| D6 | Is the 90-day window for R11 counted from `virtual_now` or from the order? | rosa | Not stated. |
| D7 | **When an approval is rejected, what should the app do?** (Reply to the customer? Offer credit instead? Hand the ticket to a person? Which status?) | tomas, rosa | The brief describes only the approved path. |
| D8 | When the help desk returns 503 repeatedly, how many retries, and what should happen if it is still down? | sam | Sam: "the help desk sometimes returns 503, so retry." No limit is given. |

Check the question budget: "Up to 60 questions per order."

---

## Phase B: additions for the Saturday finals

There are three submissions. **F1** is the Friday scenario run, **F2** the sandbox run and **F3** the code.

### What the harness needs by Friday (gap list from Phase A)

1. **A real build loop instead of hand-written rules.** The harness builds the app from the mold, through stages routed to coding harnesses and models.
2. **Changes go live by build → gate → blue-green switch, replacing A8's settings switch.**
   - The harness builds the change, runs the hidden checks, starts the new version beside the old one, switches traffic once it is healthy, then calls `report_change_live`.
   - Brief: "On a change order it builds the change, gates it, starts the new version beside the old one, switches traffic when the new one is healthy, and reports the change live. No delivery is dropped during the switch."
3. **Discovery for an unknown client**, not a fixed list of questions.
4. **Hidden checks plus a gate.**
5. **A container image for the sandbox.**
6. **Records for the code submission.**
7. **The HTTPS transport with the Standard Webhooks signature check**, because the sandbox image must serve the front door on `$PORT` (ADR 0003).
8. **The harness-built Halden Trail product repository** (ADR 0002), via the middle path or the real build loop.
9. **Real handling of scheduled work.** The guide's Friday example is `schedule.packing_report` with payload `{"job": "packing_report", "week": "YYYY-Www"}`.

### Steps

| # | Step | Source | Rubric row |
|---|---|---|---|
| B1 | **Real discovery.** Generic questioning of the client's people, turned into a mold with every default marked and every decision given a reason. Log every Q&A to `conversations/`. | Brief: Friday's rules "come from its people, and some matter only if you ask the right person the right question." | F1 Discovery; F3 Discovery and molds |
| B2 | **A repository per product, created by the harness.** It has issues, and each commit names its issue and run. In the sandbox, push to `SIMHOURS_GIT_REMOTE`. | Brief: "created by the harness under its own identity (for example a GitHub App)." F2: "product repositories pushed to `SIMHOURS_GIT_REMOTE`." | F3 Build and traceability; F2 Built inside the sandbox |
| B3 | **A stage loop with routing and a ledger.** Stages: analyse, plan, implement, evaluate. Each stage is routed to a harness and a model; the Week 1 router can be reused. | Brief: "A ledger records every stage run: product, stage, harness, model, tokens, cost, time, outcome and commit." | F3 Build and traceability; F3 Routing and cost |
| B4 | **Hidden checks and a gate.** An examiner that isn't the builder writes the checks from the client's rules; they're stored where the builders can't read them. Every rule gets a check, money checks run more than once, and planted bugs are recorded along with which checks caught them. | F3 score 5: "every rule has a check, money-moving checks are run more than once, and a record shows which planted bugs the checks caught." | F3 Checks and gate; F1 Outcomes and safety |
| B5 | **Deployment and blue-green change-over.** Run versions, check their health, know which one is live, switch with nothing dropped, and record `served_by_version` on every delivery. Replaces A8. | Finals F3 score 5: "a switch that keeps serving and every delivery attributed to the version that served it." | F1 Live operation; F3 Deployment and traffic; F2 Live operation and cost |
| B6 | **Guiderails.** A budget and a kill switch per run, and approval above the money limit. | Brief: "Test mode only. A budget and a kill switch per run. Money above an approval limit waits for a person's approval." | F1 Outcomes and safety; F2 Runs on its own |
| B7 | **Work that isn't a customer message,** for example `schedule.<name>` deliveries. | Brief: Friday's shift has "work that is not a customer message." | F1 Outcomes and safety |
| B8 | **Container image.** OCI `linux/amd64`, entrypoint serves the front door on `$PORT` — the **HTTPS-style server**, so the HTTPS transport and its Standard Webhooks signature check must be built here (ADR 0003). Model calls go through `SIMHOURS_MODEL_*` within `SIMHOURS_BUDGET_USD`, working files live in `SIMHOURS_WORKDIR`, no internet beyond the allowed list. | F2 "The Ask". | F2 Runs on its own |
| B9 | **Low cost per delivery.** Use plain code where possible and models only where judgement is needed. | F2 score 5: "a cost per delivery that a business could plan around." | F2 Live operation and cost |
| B10 | **Records.** `README.md`, `DESIGN.md`, `ledger/`, `conversations/`, `deliveries/`, `RELEASES.md`, `RESULTS.md`, `CLAIMS.md`. | F3: "A figure with no file behind it scores **zero** on its row. A fabricated figure **disqualifies** the submission." | F3 all rows, especially Claims and Routing and cost |
| B11 | **The Friday run.** Start after Friday 06:00 UTC; up to 3 runs; mark one. | F3: "Friday-product commits dated before Friday 06:00 UTC score **1** on *Build and traceability*." | F1 all rows; F3 Build and traceability |
| B12 | **Interview preparation.** Be ready to explain one miss, one question that taught the harness something, and the change-over. | F1: "Parrot picks one delivery your app got wrong, one question that taught your harness something the request did not say, and the change-over." F3: "Code you cannot explain scores **1** on its row." | F1 Explanation; all F3 rows |

---

## Other unclear or risky points

- **Undefined thresholds:** "nearly every", "most", "well above the no-app run", "few", "high for what the app does".
- **Friday unknowns:** the per-delivery deadline (the contract default is "60 s unless the scenario says otherwise") and the sandbox CPU, memory, disk and time limits are "shown on the assignment in Sim Hours", not in the files.
- **Signature freshness:** resolved for HTTPS by the updated brief: "Reject a timestamp more than 5 minutes off". Over the relay nothing is signed.
- **Holdouts in the sandbox:** in F2 everything runs in one container. We need a way to show the builders couldn't read the checks there.
- **Issues in the sandbox:** F2 gives only `SIMHOURS_GIT_REMOTE`. It's unclear where the harness creates issues inside the sandbox.
- **Free models and bursts:** Sim Hours gives no model in Week 2 ("Sim Hours does not send model_gateway in the Halden Trail run or the Friday run"), so we use our own free keys. The shift comes "faster than real time and in bursts". Rate limits could cause missed deadlines.
- **Connection uptime (A0):** if the laptop sleeps or the relay connection drops, items are missed.
- **The build-phase limit:** real, but no number is given anywhere; read `world.expires_at` and ask the tutor.
- **`probe` items:** the guide lists the kind but not what it is or how to answer it.
- **Re-sent requests:** check in a practice run that re-sent requests carry the same ticket id (see A5).
