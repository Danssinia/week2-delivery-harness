# Piece 3: generic discovery and the mold

**Who is asked:** only the people `view` lists, by their ids. **What is asked, in order** (`src/generic-discovery.ts`):
1. the scenario's own suggested questions;
2. a checklist by role: everyone gets "never do", "what went wrong before" and "what the request does not say". Finance gets amounts and approvals, support gets rules, exceptions and replies, IT gets systems, errors and scheduled jobs, operations gets hand-offs and success. If nobody has the role, the owner gets the question;
3. questions a model plans about this client's own business;
4. up to 2 rounds of follow-ups, where a model reads the answers and asks for missing numbers, limits and who decides.

It stops at 52 questions, after 8 minutes, or with less than 10 minutes left before the build deadline. Each question and answer is written to `conversations/<order>-<run>.jsonl` the moment it happens. Background lines ("At 09:00: …") and "don't know" don't count as answers.

**The mold** (`src/mold.ts`): a model turns the conversation into decisions, then plain code checks them. A decision must cite a question that really exists (Q7), the request, the brief or a policy page; otherwise it becomes a **DEFAULT**, and its reason says so. Every required area (money, approvals, hand-off, replies, systems, duplicates, schedule, safety, success) gets our own safe DEFAULT where nobody spoke to it. Files: `-mold.md` for people, `-mold.json` for the next stages. Discovery writes one ledger stage line with its time and the cost of its model calls.

**What I can say in the interview:**
Discovery asks every person the open questions, sends each checklist topic to the person whose role covers it, and then lets a model ask follow-ups about missing numbers and exceptions, with every question logged as it is asked. A model writes the mold, but code checks it: a decision that cites no real question becomes a marked DEFAULT with its reason, and every required area always has a decision. Discovery has its own time cap and leaves time for the build, and its duration and model cost are written to the ledger.
