# 1. The relay and the contract check

My laptop has no public address, so the harness calls **out** to Sim Hours' relay and asks "any work for me?" (up to 4 questions waiting at once).
Each piece of work is an **inbox item**: a `message_id`, a `kind` (here `health` or `call`), a `tool`, its `args`, and a `deadline_ms`.
The harness acknowledges the item and, without waiting for that (the relay takes 3–17 s per request), does the work and answers with `endpoint_reply` before the deadline.
`describe` says who we are; `submit_order` takes an order; `order_status` says how far it got; `deliver` answers live traffic.
Check contract sent a synthetic world (`mcp_url` "check-mcp_url"), so the harness made no world calls and marked that order live.
Sim Hours retries a call with a **new** `message_id` and the same arguments, and no webhook-id, so the `message_id` alone can't catch a repeat.
The harness catches repeats by `order_id` and `request_id`, kept in a local SQLite file, and sends back the first answer.
Check health and Check contract pass, 9 of 9 rules (the 2 signature rules don't apply over the relay); no `probe` or webhook item came yet, so those shapes are still unknown.

**At standup:**
The harness talks to Sim Hours through the relay and passes Check health and Check contract, 9 of 9 rules.
The logs showed that retries come with a new message id, so repeats are caught by order id and request id, and that works.
Next I build the world client so a real order can reach `mark_build_complete`.
