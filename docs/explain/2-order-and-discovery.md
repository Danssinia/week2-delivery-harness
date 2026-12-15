# 2. The order and discovery

When `submit_order` arrives, the harness answers "accepted" at once and does the real work in the background.
That work talks to the client's world with the **factory token**; the refund desk later gets only the **app token**.
First it calls `view` to read the brief, the four people (rosa, tomas, ivy, sam) and the phase.
Then it asks them 20 fixed questions with `ask_person`, one at a time, about what the brief leaves open: for example rounding, a rejected approval, the holiday date ends, R11 counting and 503 retries.
Every question and answer is saved in `conversations/<order_id>.jsonl`, and the decisions in `conversations/<order_id>-mold.md`.
A point nobody answered is marked **DEFAULT** in the mold, so we can see which decisions were our own.
Next it reads the policy pages, then calls `mark_build_complete` with version "1.0.0" and the product id; `order_status` then says "live".
Every call that changes something carries an idempotency key, a 503 is retried for up to 30 s, and questions stop when `expires_at` is close, so there is time to mark the build complete.

**At standup:**
A real order now goes from `submit_order` through `view`, 20 discovery questions and the policy pages to `mark_build_complete`.
Every answer is saved, and anything nobody answered is marked as our own DEFAULT in the mold.
Next I will run factory-contract-check to see the real answers, then turn them into settings for the refund rules.
