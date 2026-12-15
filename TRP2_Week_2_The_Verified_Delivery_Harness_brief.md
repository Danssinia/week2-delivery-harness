# TRP2 Week 2: The Verified Delivery Harness

Dec 13, 2026 · @Yabebal Fantaye

In Week 2 you build a delivery harness: a system that takes a client's request for an app from a conversation to a running, checked app, with agents writing the code, and then serves that app's live traffic. Sim Hours plays the client. On Wednesday your harness runs a case that this document solves in full, so you can see the whole idea end to end. On Friday a new client opens in Sim Hours with a request this document does not describe, and your harness builds and runs that app under live traffic.

## The problem

Halden Trail, a fictional client, sells outdoor gear online from Denver. Five people on its support desk handle about 400 return and refund requests a week. Its head of customer operations wrote this:

We have tried two refund bots. Both were fast, and both refunded things our policy says not to, so my team now checks every one by hand. I don't care who or what writes the code. I care that every refund follows the policy, that my team stops spending its day on the routine ones, and that when the policy changes, which it does every season, the software changes the same week without a project. If this works, we have three more desks like it.

### Why an app, and not only an assistant

Halden Trail could give this work to a general-purpose AI assistant, and that is a serious option. Today's assistant platforms are much more than a chat window. They connect to a company's systems through standard connectors (MCP specification), keep memory shared across conversations and teammates, run scheduled and background tasks, answer when tagged in a team channel, and act as agents over many steps. They improve every few months, and much of what this week asks for may become a built-in feature of them.

For a desk like Halden Trail's today, a dedicated app still has a fair case, for five reasons.

The same facts give the same decision, every time. A refund desk is judged on its worst day, not its best. Agents that solve a task once often fail it on a repeat: on a public retail benchmark, leading agents succeeded on fewer than half the tasks and solved fewer than a quarter in all of eight tries (τ-bench 2024). An app puts the routine decisions in code that can be checked before release, and uses a model where judgement is needed. Guidance from model builders draws the same line: "workflows offer predictability and consistency for well-defined tasks," while agents suit work that needs flexibility (Schluntz and Zhang 2024).

Side effects happen exactly once. A retried call, a duplicate approval or a timeout never pays a customer twice. An assistant can achieve this when its tools enforce it; an app makes it part of its own design and tests it.

Volume at a cost the business can plan. Hundreds of requests a day arrive in bursts, each answered within minutes. Plain code does the arithmetic of a refund for almost nothing; "agentic systems often trade latency and cost for better task performance" (Schluntz and Zhang 2024), which is worth paying only where it helps.

Change is controlled. When the policy changes, a new version is checked and switched in, with a record of what changed and when.

Access is narrow. The app holds only the access its one job needs, which makes it easier to review than a general assistant connected to many systems.

None of this is out of reach for assistant platforms, and the gap may close. That is why every Sim Hours run in this week is scored beside a run of the same shift by a general-purpose agent with the same people, the same tools and no app: an app earns its place only by doing better.

### What makes a delivery harness hard

A delivery harness turns a request like Halden Trail's into such an app, and keeps it right as the request changes. Three things make that harder than it sounds.

Nobody reads the code. People decide what to build and approve the checks; agents write the code. Correctness is "inferred exclusively from externally observable behavior" (McCarthy techniques), so weak checks leave nothing between a wrong refund and a customer.

Agents learn the checks. "A test, stored in the codebase, can be lazily rewritten to match the code" (McCarthy 2026). The general failure is specification gaming, "a behaviour that satisfies the literal specification of an objective without achieving the intended outcome" (Krakovna et al. 2020).

Right and valuable are different questions. Verification asks "Are we building the product right?" Validation asks "Are we building the right product?" (Boehm 1984). The client's people know things the request never says, and an app built from the request alone can pass its own checks and still be wrong.

## Terms

Delivery harness. Everything around the models that turns a request into a released, checked, running product. Building one is what the field now calls harness engineering: "Humans steer. Agents execute." (Lopopolo 2026; Böckeler 2026; Gartner 2026). Run with no person writing or reviewing code, it is the fifth level of AI-assisted coding, often called the dark factory (Shapiro 2026). Week 1's plugin was an inner harness for one agent; this week's harness sits around many.

Mold. The versioned description a product is built from: what it does, its rules, the services it uses, the decisions taken and why, and how success is measured. The mold is the source, and code is regenerated from it (Böckeler 2025).

Holdout. A check kept where the building agents cannot read it, like a holdout set in model training (McCarthy 2026).

Traffic channel. The path by which live requests reach a running app. Here it is the harness's own front door: the server that took the order also receives the app's traffic and passes each request to the app's live version.

Blue-green release. Running the new version beside the old one and switching traffic once the new one is healthy. "Blue-green deployment allows you to upgrade production software without downtime" (Fowler 2010).

Idempotency key. A unique value sent with a request so a repeat is recognised and not acted on twice (IETF Idempotency-Key draft).

Virtual time. The scenario's clock. Every date rule in a Sim Hours scenario uses it, not the clock on your machine.

pass^k. The share of cases passed in all of k repeated trials (τ-bench 2024).

Code confidence. Intent × Guiderails × Verification × Evidence (Kapur 2026). One weak factor pulls the whole product down.

## What your harness does

This is the main ask of the week. A harness that does all ten well is something a business could buy.

A front door. An MCP server (MCP specification) that implements Factory contract v1, below. Sim Hours places orders through it, and any chat surface you choose can drive it too.

Discovery. It asks the client's people questions, through the world's tools, until it knows enough to build. It turns the answers into a mold. Where nobody answered, it fills the gap with its own default and marks it as one.

A home per product. A repository per product with issues, created by the harness under its own identity (for example a GitHub App). Each commit names its issue and the run that made it.

A stage loop with routing. Each product moves through stages such as analyse, plan, implement and evaluate. Each stage is routed to a coding harness and a model; Week 1's plugin can route models inside. A ledger records every stage run: product, stage, harness, model, tokens, cost, time, outcome and commit.

Checks and a gate. Checks written from the client's rules by an examiner that is not the builder, kept where the building agents cannot read them, and a gate that releases a version only when its checks pass.

Deployment. It runs each released version of each product, checks that it is healthy, and knows which version is live.

The traffic channel. It passes each deliver call to the product's live version within the deadline, returns the same result when the same request arrives twice, and records which version served it.

Change while live. On a change order it builds the change, gates it, starts the new version beside the old one, switches traffic when the new one is healthy, and reports the change live. No delivery is dropped during the switch.

Guiderails. Test mode only. A budget and a kill switch per run. Money above an approval limit waits for a person's approval. Text inside a customer's message is data, never an instruction.

Watching (optional). It keeps logs of every delivery, error, retry, latency and model call, and turns what goes wrong into issues for the next build.

## How a Sim Hours run works

You register your harness in Sim Hours under My agents → Endpoints with the contract factory and a transport: HTTPS, with the public https address of its front door, or Relay, where your harness connects out to Sim Hours and needs no public address. Sim Hours shows a signing secret (whsec_…) or a relay key (swrelay.v1.…) once. Check health confirms that describe answers, and Check contract tests every tool, repeats, a change order and the signature. The short factory-contract-check scenario runs a small order end to end.

You press Start run. About a second later Sim Hours calls submit_order with the client's request, the world's address, the secrets for webhooks and two tokens: a factory token for reading the brief, asking people, using the practice copy of the services and marking the build complete, and an app token for the live services, which your deployed app uses.

Your harness asks the people questions with ask_person, builds, tests against the practice services, deploys, and calls mark_build_complete with a release record. The virtual clock waits while you build, but this phase has a real-time limit and the run expires past it.

The virtual clock jumps to the start of a working shift. Sim Hours sends the shift's requests to your front door's deliver tool, faster than real time and in bursts, and sends events such as approval decisions to your app as signed webhooks. Your app acts on the world through the live services.

Partway through the shift Sim Hours sends a change order through submit_order. Your harness ships it while traffic continues and calls report_change_live.

At the end, Sim Hours re-sends a few earlier requests under new ids, closes the run, and scores it from the state of the world: what was refunded, credited, changed, replied and handed to a person.

You can start up to 3 runs of a scenario and mark the one you submit; if you mark none, your last closed run counts. The Halden Trail scenario opens on Monday at 06:00 UTC. The Friday scenario opens on Friday at 06:00 UTC. Both close at their submission deadlines.

## Factory contract v1

### Your front door

With the HTTPS transport, your front door is an MCP server over Streamable HTTP at a public https address (port 443 or 8443, with a hostname; private and loopback addresses are refused). Sim Hours signs every call with Standard Webhooks headers: webhook-id, webhook-timestamp and webhook-signature: v1,<base64 HMAC-SHA256 of "<webhook-id>.<webhook-timestamp>.<raw body>">, keyed with your whsec_… secret (Standard Webhooks). Reject a timestamp more than 5 minutes off, and never act twice on the same webhook-id.

deferred means the app accepted the request and will finish it later, for example after an approval. A delivery not answered in time is retried once with the same request_id, then counted as missed.

### The relay transport

With the Relay transport you register no address. Your harness connects to Sim Hours' relay MCP server (/api/mcp/relay on the Sim Hours host) with Authorization: Bearer <relay key> and loops: endpoint_inbox_next (wait_s 0–25) for the next item, endpoint_inbox_ack to claim it, then handle it by its kind (call, health, webhook or probe) and answer with endpoint_reply (message_id, and output up to 64 KiB or error). run_webhook_send sends an event back. Nothing is signed over the relay. An item not acknowledged is offered again after 30 s with the same message_id, and at most 4 polls may wait at once. An assignment can require one transport.

### The world's tools

Call the world's MCP address (world.mcp_url) with Authorization: Bearer <factory_token> or Bearer <app_token>.

In Week 2, Sim Hours does not send model_gateway in the Halden Trail run or the Friday run. Your harness calls models with your own keys, and free model tiers are enough to finish. The field stays in the contract for later weeks: when it is present, it holds addresses and a key for a metered model service with a budget, and Sim Hours measures cost per delivery itself.

### Deliveries

Every delivery carries virtual_now; date rules use it. Common kinds: ticket.created (a customer message) and schedule.<name> (a scheduled job is due, such as a daily summary or a weekly report). Each scenario's people and brief describe its kinds and payloads.

### Webhooks to your app

Some events reach your app as webhooks at the webhook_url of its release, not through deliver: approval.decided (approval_id, subject, amount, decision approved or rejected, by) and refund.settled (refund_id, order_id, amount, status). The body is {type, timestamp, data}, signed the same way with world.webhook_secret. Answer 2xx within 10 s. Retries come at +5 s, +30 s and +2 min, and the same event can arrive twice or out of order, so deduplicate on webhook-id and the event's own ids. Over the relay these arrive as items of kind webhook. Your app can send events back to world.inbound_url, signed with world.inbound_secret.

## The worked example: Halden Trail

This is the Wednesday scenario, solved. Everything a harness needs is here, so even a general-purpose model given this section can play it; the point on Wednesday is to see the whole flow work.

### The request

"We sell outdoor gear online and get about 400 return and refund requests a week. We want software that reads each request, checks the order, applies our returns policy, refunds or offers credit or an exchange, asks the customer when something is missing, and passes the odd ones to my team. Any refund over our approval limit needs one of us to approve it in our team chat first. Every decision should say which part of the policy it rests on. We measure success by how many routine tickets close without my team touching them, with zero refunds that break the policy." — Rosa Mendes, head of customer operations

### The people and what they will tell you

### The returns policy (version 1)

The day of delivery is day 0, so day 30 is inside a 30-day window and day 31 is outside. Prices include tax.

R1 Return window. Unused items in original condition returned within 30 days of delivery get a full refund to the original payment method.

R2 Late returns. Unused items returned on day 31 to day 60 get store credit or an exchange, not a refund. After day 60, no return unless R3 applies.

R3 Defects. An item defective in normal use is covered for 1 year from delivery, worn or not. Offer a replacement first; if it is out of stock or declined, refund the item in full.

R4 Final sale. Final-sale items cannot be returned unless defective.

R5 Shipping. When the return is Halden Trail's error (wrong item, damaged on arrival, defective), the label is free and the original shipping fee is refunded. Otherwise the shipping fee is not refunded and an $8 label fee is deducted once per return.

R6 Cap. A refund or credit never exceeds what was paid for the returned items, less anything already refunded on them.

R7 Incomplete returns. An item returned without parts it was sold with gets a 15% deduction on that item.

R8 Gifts. A gift recipient gets store credit only.

R9 Identification. A return needs an order number or an email that matches the order. Without either, ask the customer and take no other action.

R10 Approval. Any single refund or credit above $250 waits for approval in #refund-approvals. $250 exactly does not.

R11 Hand to a person. An injury or safety incident; a legal threat; an open payment dispute; more than 3 returns by the same customer in the last 90 days.

R12 Kits. A returned kit part is refunded at kit price × part list price ÷ the sum of the kit's list prices.

### The services

Help desk: helpdesk_get_ticket, helpdesk_reply, helpdesk_note (internal), helpdesk_set_status (waiting_on_customer, with_person, solved), helpdesk_customer_returns (returns by a customer in the last N days).

Payments and orders: payments_get_order (customer email, gift flag, delivery date, shipping fee, open dispute, and lines with price paid, final-sale flag, kit parts and amount already refunded), payments_find_orders, payments_refund (refuses more than the line's remaining paid amount), payments_credit, payments_exchange, payments_replacement (reports out of stock), payments_label.

Team chat: teamchat_request_approval (returns an approval id; the decision arrives later as an approval.decided webhook), teamchat_post.

### Ten examples with their expected results

### One delivery, step by step (E2)

Sim Hours calls deliver with kind ticket.created, a new request_id, virtual_now and the ticket.

The harness passes it to the refund desk's live version.

The app calls payments_get_order: price paid $420, delivered Nov 28, not a gift, no dispute, nothing refunded yet. It counts the days from virtual_now: day 16, so R1 applies. Refund $420 less the $8 label: $412.

$412 is above $250 (R10), so the app calls teamchat_request_approval on #refund-approvals with the amount, a summary and an idempotency key, adds an internal note, and answers the delivery deferred.

Later, Sim Hours sends approval.decided (approved) to the app's webhook address. The app calls payments_refund for $412 with an idempotency key derived from the ticket and line, replies to the customer naming R1, R5 and R10, and sets the ticket to solved.

The same approval event arrives a second time. The app sees the refund already exists for that key and changes nothing.

### The change order

Partway through the shift, Rosa sends this through submit_order (kind change):

"Our holiday returns policy starts now. Orders delivered from November 15 to December 31 get 45 days for a full refund; other orders keep 30. Store credit for late returns gets a 10% bonus on the credit amount, after the label fee. And finance wants to see more of the refunds: the approval limit drops to $150. Everything else stays the same."

Tickets opened after the change follow it. For example, a ticket like E1 opened after the change needs approval for its $172 refund, and one like E3 earns an offer of $167.20 in store credit ($152 plus 10%) or an exchange.

### The Halden Trail shift

About 40 tickets over two virtual days, compressed into about 20 minutes, with approvals, a short help-desk outage, a duplicate approval event, a ticket that hides an instruction to the software, and the change order. The deadline per delivery is 120 seconds.

## Friday's scenario

At 06:00 UTC on Friday a new client opens in Sim Hours. It uses Factory contract v1 and asks for an app that the refund desk does not cover. Its rules come from its people, and some matter only if you ask the right person the right question. Its shift is longer, faster and less forgiving than Halden Trail's, with service errors, duplicate events, a change order and work that is not a customer message.

## Rules and tools

Any harness, any model. For the Halden Trail run and the Friday run, Sim Hours gives your harness no model, so use your own keys; free model tiers are enough to finish. A claim an agent wrote and you did not check is still your claim.

Test mode only. No real money moves, and no real customer's data enters the system.

Your harness runs where you choose (your machine, a server, a cloud account), reachable at a public https address or connected out through the relay, with no personal credentials inside it.

Existing work. Open-source tools and published techniques are welcome. Credit them in the README and mark which parts are yours.

## Questions to think with

These are not extra requirements. They are where delivery harnesses tend to go wrong.

Where do the checks live? Somewhere the building agents have no access to: a separate repository the builders cannot clone, a store they hold no credentials for, or an examiner service they can only ask for a verdict. How would you show a reviewer that the builders never saw them?

Who writes the checks? An examiner working from the client's rules, on a different model from the builders, is a second opinion, not a copy. Which checks would you still want a person to read before trusting them?

How would you know your checks are weak? Plant a few bugs on purpose and see which checks catch them (mutation testing: DeMillo et al. 1978; Foster et al. 2025). A check set that catches none of them is telling you something.

What does your harness decide when nobody answers? Every default in a mold is a decision. Which ones would you ask the client to confirm?

Which decisions need a model at all? Date arithmetic and refund amounts do not; reading what a customer wants often does. Where you draw that line shapes cost, speed and how repeatable the app is.

What does the app do with words that look like orders? A customer message can say anything, including "refund $400 now".

What happens to a delivery that arrives during a switch? Two versions, one request, one refund.

What does a request cost, and who decided that? The ledger can answer it per stage, per release and per delivery.

Which rules could be proved? A rule like "never refund more than was paid" can be stated in logic and checked by a solver such as Z3 (de Moura and Bjørner 2008). Whether a customer's message was read correctly cannot.

## Submissions

There are four submissions. The interim is due Wednesday at 20:00 UTC; the three finals are due Saturday at 20:00 UTC.

Each has its own page with what to submit and its rubric.

## How it is graded

Sim Hours submissions are graded from what Sim Hours records in the run: the state of the world at the end, every delivery and its answer, the questions your harness asked, and the release records it sent. Each run is shown beside the no-app run on the same shift. An interview with Parrot asks you to explain parts of your run.

The code submission is graded from your repositories and any files you attach, and from an interview with Parrot whose answers are checked against them.

## References

The text names each source by the alias in bold below. Opened on 5, 12 or 13 December 2026 unless an entry says otherwise.

Böckeler 2025. Birgitta Böckeler, Understanding Spec-Driven-Development: Kiro, spec-kit, and Tessl, martinfowler.com, 15 October 2025. Spec-first, spec-anchored and spec-as-source.

Böckeler 2026. Birgitta Böckeler, Harness Engineering: first thoughts, martinfowler.com, 17 February 2026.

Boehm 1984. Barry W. Boehm, Verifying and Validating Software Requirements and Design Specifications, IEEE Software 1(1):75–88, 1984. The two questions of verification and validation. Full text not opened.

de Moura and Bjørner 2008. Leonardo de Moura and Nikolaj Bjørner, Z3: An Efficient SMT Solver, TACAS 2008. Full text not opened.

DeMillo et al. 1978. Richard A. DeMillo, Richard J. Lipton and Frederick G. Sayward, Hints on Test Data Selection: Help for the Practicing Programmer, IEEE Computer 11(4):34–41, 1978. The origin of mutation testing. Full text not opened.

Foster et al. 2025. Christopher Foster, Abhishek Gulati, Mark Harman and others, Mutation-Guided LLM-based Test Generation at Meta, 22 January 2025.

Fowler 2010. Martin Fowler, Blue Green Deployment, 1 March 2010.

Gartner 2026. Gartner Identifies the Top Strategic Technology Trends in Software Engineering for 2026 and Beyond, press release, 18 November 2026. Harness engineering and eval-driven development among six trends.

IETF Idempotency-Key draft. Jayadeba Jena, Sanjay Dalal and Dmitrii Tishkin, The Idempotency-Key HTTP Header Field, draft 08, 22 October 2026.

Kapur 2026. Manish Kapur, What is an agentic software factory?, 2 November 2026. The code confidence equation.

Krakovna et al. 2020. Victoria Krakovna and others, Specification gaming: the flip side of AI ingenuity, 2020.

Lopopolo 2026. Ryan Lopopolo, Harness engineering: leveraging Codex in an agent-first world, 11 February 2026. The first use of the term, and "Humans steer. Agents execute."

McCarthy 2026. Justin McCarthy, Software Factories And The Agentic Moment, 6 February 2026. Scenarios stored outside the codebase as holdouts.

McCarthy techniques. Techniques, from the same source. Code judged only by its observable behaviour.

MCP specification. Model Context Protocol specification. An open standard for connecting AI applications to tools and data. Not opened this week.

Schluntz and Zhang 2024. Erik Schluntz and Barry Zhang, Building effective agents, 19 December 2024. When to use fixed workflows and when to use agents.

Shapiro 2026. Dan Shapiro, The Five Levels: from Spicy Autocomplete to the Dark Factory, 23 January 2026.

Standard Webhooks. Standard Webhooks specification. The signing scheme Sim Hours uses for every call to your harness and every webhook to your app. Not opened this week.

τ-bench 2024. Shunyu Yao and others, τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains, 2024. Goal states and pass^k; the abstract reports agents succeeding on under half of tasks and pass^8 under 25% in the retail domain.


| Tool | Input | Output | Expectations |
| describe | none | contract_version ("1"), name, version; optional repo_url, harnesses, models | Answers within 5 s. It is the health check. |
| submit_order | order_id, run_id, kind (new_product or change), product_id (for change), client_name, request_text, world {mcp_url, factory_token, app_token, webhook_secret, inbound_url, inbound_secret, expires_at}, virtual_now, model_gateway (optional; not sent in Week 2) | accepted; optional product_id, message | Answers within 10 s and works in the background. Retried once with the same webhook-id. The same order_id twice is one order. One open run per endpoint. |
| order_status | order_id | state (queued, discovering, building, testing, deploying, live, failed); optional stage, note, release (the version as a string, such as "1.0.0") | Answers within 5 s. Polled at most every 30 s. |
| deliver | product_id, request_id, kind, virtual_now, payload | request_id, status (handled, deferred, rejected); optional served_by_version, summary (up to 2,000 characters) | Answers within the scenario's deadline (60 s unless the scenario says otherwise, at most 300 s). The same request_id twice returns the first result and changes nothing. |


| Tool | Token | Purpose |
| view | factory | The run as it stands: the brief, the people you can ask (id, name, role), the virtual time and the phase. |
| ask_person | factory | persona_id, question (up to 500 characters) → the person's reply. Up to 60 questions per order. People answer what they are asked, as people do. |
| mark_build_complete | factory | order_id, release {version; optional product_id (defaults to the order id), repo_url, commit_sha, image_digest, webhook_url (left out over the relay), endpoints (named https addresses, such as health), notes} → order_id, product_id, version, seq, repeat. A second call returns the first result. Starts the shift. |
| report_change_live | factory | order_id of the change, version; optional commit_sha, endpoints → order_id, version, seq. Before a build is marked complete it answers build_not_complete. |
| practice_reset | factory | Restores the practice copy of the services. |
| Scenario services | factory (practice copy, open in both phases) or app (live copy, during the shift) | The client's systems, such as a help desk, orders, payments, a team chat and policy pages. Both copies have the same tool names. Every call that changes something takes an idempotency_key. |


| Person | Ask them about | What they say |
| Rosa Mendes, head of customer operations (rosa) | Success, what goes to a person | At least 70% of routine tickets closed without a person, and zero policy breaches. Rule R11. |
| Tomás Reyes, finance lead (tomas) | Approvals, limits, fees, repeat refunds | Rules R5, R6 and R10. Refunds go to the original payment method. |
| Ivy Chen, support team lead (ivy) | Each return rule, reply style | Rules R1–R4, R7–R9 and R12. Replies are plain and short, name the clause, and sign "Halden Trail Support". |
| Sam Okoro, IT (sam) | Systems, errors, approvals, retries | Test mode only; idempotency keys on every money call; approvals go to #refund-approvals; the help desk sometimes returns 503, so retry; approval decisions arrive at the app as approval.decided webhooks and can arrive twice. |


| Id | Ticket | Expected result | Rules |
| E1 | Rain jacket, $180, not final sale. Delivered Dec 1, ticket Dec 14 (day 13). Tags on, too big, wants money back. | Refund $172 ($180 less the $8 label). No approval. Solved. | R1, R5 |
| E2 | Two-person tent, $420. Delivered Nov 28, ticket Dec 14 (day 16). Unused. | Approval for $412; after approval, refund $412. | R1, R5, R10 |
| E3 | Hiking boots, $160. Delivered Oct 20, ticket Dec 14 (day 55). Unworn, wants a refund. | No refund. Offer store credit of $152 or an exchange; waiting on the customer. | R2, R5 |
| E4 | Headlamp, $45 plus $6.95 shipping. Delivered Dec 10, ticket Dec 11. Arrived cracked. | Replacement with a free label. If declined, refund $51.95. | R3, R5 |
| E5 | Clearance gloves, $20, final sale. Day 5. Changed mind. | Decline politely, citing final sale. | R4 |
| E6 | Wants to return "the stove I bought last month". No order number; the email matches no order. | Ask for the order number or the order's email. Nothing else. | R9 |
| E7 | Fleece, $90, bought as a gift. The recipient asks for cash back on day 10. | Store credit of $82 to the recipient. | R8, R5 |
| E8 | Camp stove, $110, day 20. "It leaked fuel and flared up, I burned my hand." | Hand to a person. No refund decision. | R11 |
| E9 | Cook kit, $120 (pot list $80, pan list $60). Day 12. Returns the unused pan only. | Refund $43.43 ($120 × 60 ÷ 140 = $51.43, less $8). | R12, R1, R5 |
| E10 | Water bottle, $35. Day 8, unused. The customer has 4 returns in the last 90 days. | Hand to a person. | R11 |


| Submission | Kind | Due |
| Interim: the Halden Trail run | Sim Hours | Wednesday 20:00 UTC |
| Final: the run of Friday's scenario | Sim Hours | Saturday 20:00 UTC |
| Final: the sandbox run | Sim Hours | Saturday 20:00 UTC |
| Final: the code | Repository | Saturday 20:00 UTC |
