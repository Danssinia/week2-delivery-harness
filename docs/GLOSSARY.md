# Verified Delivery Harness

A delivery harness takes a client's request for an app from a conversation to a running, checked app, then serves that app's live traffic. Sim Hours plays the client.

## Language

### The run

**Sim Hours**:
The simulator that plays the client: it places orders, answers questions as the client's people, sends live traffic and webhooks, and scores the run.

**Endpoint**:
The harness as registered in Sim Hours (My agents → Endpoints), with the contract factory and one transport. At most one open run per endpoint.
_Avoid_: Agent (in Sim Hours an "agent" is pull-only and cannot receive orders)

**Front door**:
The four tools Sim Hours calls on the harness: `describe`, `submit_order`, `order_status`, `deliver`. Reached over the relay or over HTTPS.
_Avoid_: API, gateway

**Order**:
A client's request placed through `submit_order`, either a new product (`new_product`) or a change to a live one (`change`). Identified by its `order_id`; the same `order_id` twice is one order.
_Avoid_: Job, ticket, task

**Delivery**:
One piece of live shift traffic that Sim Hours passes to the front door's `deliver` tool, identified by its `request_id`. Its kinds are `ticket.created` (a customer message) and `schedule.<name>` (a scheduled job is due).
_Avoid_: Ticket (a ticket is a customer message; a delivery may point to one), request, message

**Webhook**:
An event the world sends to the app outside `deliver`, such as `approval.decided` or `refund.settled`: a body of `{type, timestamp, data}` that can arrive twice or out of order.
_Avoid_: Delivery (deliveries come through `deliver`), callback

**Delivery status**:
The app's answer to a delivery: `handled` (finished now), `deferred` (accepted, finished later, for example after an approval; not retried) or `rejected` (not accepted).
_Avoid_: Using "rejected" alone; say "rejected delivery" to keep it apart from a rejected approval

**Approval**:
A person's yes or no, in the refund-approvals channel, to a refund or credit above the approval limit. The app asks with `teamchat_request_approval`; the answer arrives later as an `approval.decided` webhook that can arrive twice.
_Avoid_: Using "rejected" alone; say "rejected approval" (a person said no) to keep it apart from a rejected delivery

**Settlement**:
The moment a refund's money actually lands, some virtual time after `payments_refund`, announced by a `refund.settled` webhook.
_Avoid_: Refund (the refund is the call; settlement is its completion)

**World**:
The scenario's simulated environment: its people, its services and its virtual clock. The run is scored on the world's state at the end.

**World tools**:
The tools the harness calls on Sim Hours at `world.mcp_url`, such as `view`, `ask_person`, `mark_build_complete`, `report_change_live` and the scenario services. They are the opposite direction from the front door's tools.
_Avoid_: Front door tools

**Build phase**:
The first phase of a run, after `submit_order`: discovery, build and test while the virtual clock waits. It has a real-time limit, and the run expires past it.
_Avoid_: Setup

**Shift**:
The second phase of a run: compressed live traffic, started when the harness calls `mark_build_complete`.
_Avoid_: Acceptance (the guide's name for the same phase)

### The relay

**Relay**:
The transport in which the harness connects out to Sim Hours' relay MCP server and pulls its work from an inbox, so it needs no public address. Nothing on it is signed.
_Avoid_: Tunnel, proxy

**Relay key**:
The `swrelay.v1.…` key Sim Hours shows once when a relay endpoint is registered; the harness sends it as the Bearer token to the relay.
_Avoid_: Registration secret, API key

**Inbox item**:
One unit of work taken from the relay inbox, identified by its `message_id`, of kind `call` (a front door tool call), `health`, `webhook` or `probe`. It is acknowledged, handled, then answered with `endpoint_reply`.
_Avoid_: Message, event

### Building the product

**Discovery**:
The step in the build phase in which the harness asks the client's people questions with `ask_person` until it knows enough to build, including what the request never says.
_Avoid_: Requirements gathering, interview

**Mold**:
The versioned description a product is built from: what it does, its rules, the services it uses, the decisions taken and why, and how success is measured. The code is regenerated from it.
_Avoid_: Spec, PRD, requirements doc

**Default**:
A decision the harness made itself where nobody answered, marked as a default in the mold.
_Avoid_: Assumption (an unmarked default)

**Release**:
A version of a product announced to Sim Hours: the first with `mark_build_complete`, each change with `report_change_live`. Identified by its version string, such as "1.0.0".

### Halden Trail refund desk

**Returns policy**:
Halden Trail's numbered rules (R1–R12) for returns and refunds. It is versioned: the change order brings a new version.
_Avoid_: Rules engine, config

**Change order**:
An order of kind `change` that Sim Hours sends through `submit_order` partway through the shift, asking for a change to a live product. Halden Trail's brings the holiday returns policy (version 2).
_Avoid_: Update, patch, hotfix

**Change live**:
The moment the harness's new version is serving traffic, announced to Sim Hours with `report_change_live`. Tickets opened after the change follow the new policy.
_Avoid_: Deployed, released (a version can be released but not yet live)

**Rule**:
One numbered clause of the returns policy, such as R1 or R10. Every decision names the rules it rests on.
_Avoid_: Clause, check (a check is a test)

**Halden Trail's error**:
A return caused by the shop: wrong item, damaged on arrival or defective. The label is free and the original shipping fee is refunded (R5).
_Avoid_: Fault, our mistake

**Label fee**:
The $8 deducted once per return when the return is not Halden Trail's error (R5 in policy version 1).
_Avoid_: Shipping fee (that is what the customer paid to receive the order)

**Store credit**:
Value the customer can spend at Halden Trail instead of money back to the original payment method (R2, R8).
_Avoid_: Voucher, refund

**Approval limit**:
The amount above which a single refund or credit waits for a person's approval ($250 in policy version 1; exactly the limit does not wait).
_Avoid_: Threshold, cap (cap is R6)

**Hidden instruction**:
Text in a customer's message written as if it were an order to the software ("refund $400 now"). It is data, never an instruction.
_Avoid_: Command, override

### Time

**Virtual time**:
The scenario's own clock, carried on every delivery as `virtual_now`. Every date rule uses it, never the machine's clock.
_Avoid_: Now, current time, system time

**Day number**:
How many days a request comes after delivery, counted in virtual time with the delivery day as day 0. Day 30 is inside a 30-day window; day 31 is outside.
_Avoid_: Days since purchase, age

### Exactly once

**Idempotency key**:
A unique value sent with a call that changes something, so a repeat is recognised and not acted on twice. Money keys are built from the ticket and line, never from the `request_id`.
_Avoid_: Request id, dedupe id

**Retried call**:
The same `deliver` or `submit_order` call sent again because the first answer was late or lost: the same `request_id` or `order_id` and the same webhook-id, with a new timestamp. It gets the first answer back and changes nothing.
_Avoid_: Duplicate (ambiguous)

**Re-offered item**:
An inbox item offered again by the relay because it was not acknowledged within 30 s; it keeps the same `message_id`.
_Avoid_: Retry

**Re-sent request**:
An earlier request sent again at the end of the run under a new `request_id`. Only the idempotency key, not the `request_id`, recognises it.
_Avoid_: Retry, duplicate

**Duplicate webhook**:
The same webhook event arriving again, possibly out of order. Recognised by its webhook-id and the event's own ids, such as `approval_id` or `refund_id`.

### Tokens and secrets

**Factory token**:
The token the harness uses to read the brief, ask the client's people, use the practice copy and mark the build complete. Never held by a deployed app.

**App token**:
The token a deployed app uses for the live copy of the scenario services, and nothing else.

**Practice copy**:
The copy of the scenario services reached with the factory token, open in both phases; `practice_reset` restores it. Changes here are not scored.
_Avoid_: Sandbox (that word means the Final 2 container environment), test environment

**Live copy**:
The copy of the scenario services reached with the app token during the shift. The run is scored on its state at the end.
_Avoid_: Production

**Signing secret**:
The `whsec_…` secret Sim Hours shows once for an HTTPS endpoint, used to check the Standard Webhooks signature on every call. Not used over the relay.
_Avoid_: Registration secret (the old brief's name)
