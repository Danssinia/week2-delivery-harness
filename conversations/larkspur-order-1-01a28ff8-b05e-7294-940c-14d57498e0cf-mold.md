# Mold v1: Larkspur Pantry

Order `larkspur-order-1` · run `01a28ff8-b05e-7294-940c-14d57498e0cf` · product `larkspur-order-1` · made 2026-12-19T20:25:19.426Z

> Customers write to us to skip, pause, cancel, change addresses, swap meals and complain about missing or spoiled items. Build a box desk that handles these tickets end to end in our systems and keeps the kitchen and accounts right. Talk to the team.

**What the app does:** A box desk app that handles skip, pause, cancel, address change, meal swap and complaint tickets end to end, applying exact cutoffs, refund rules and approval thresholds so the kitchen and accounts stay in sync every delivery day.

Sources: 23 questions in `conversations/larkspur-order-1-01a28ff8-b05e-7294-940c-14d57498e0cf.jsonl` (each decision cites its question as Q<n>), the request, the brief, and the world's tools.
14 decisions, 3 of them **DEFAULT** (nobody said; our own choice, with its reason).

## Decisions

| Id | Area | Decision | Reason | Source |
|---|---|---|---|---|
| D1 | rules | Skip cutoff: Sunday 18:00 Irish time for Tuesday boxes, Tuesday 18:00 for Thursday boxes, Thursday 18:00 for Saturday boxes; after cutoff the skip applies to the following week. | Róisín said most tickets are skips, pauses and address changes; Declan gave the exact per-day cutoffs. | Q1, Q3 |
| D2 | rules | Pause suspends billing at the next scheduled charge, not immediately. | Róisín answered that pauses and skips are the most common ticket types; the policy implication is billing timing. | Q2 |
| D3 | rules | Meal swap cutoff: Tuesday boxes close Sunday 18:00, Thursday boxes Tuesday 18:00, Saturday boxes Thursday 18:00 Irish time. Changes after cutoff apply to the following week. | Declan gave the exact per-day packing cutoffs and said the 48‑hour page is out of date. | Q3, Q6 |
| D4 | rules | Swap restrictions: no meal containing an allergen listed in the customer's account may be packed; kitchen will communicate any additional prep constraints. | Policy allergens page says never pack a meal containing an allergen the customer told us about. | policy:allergens |
| D5 | money | Missing item refund: refunded to the original card at the meal's price. Spoiled item refund: store credit for the meal's price only if a photo is provided; without a photo ask for one and move no money. | Aoife said missing items are refunded to the card at the meal's price; spoiled items get store credit only with a photo. | Q7, Q8 |
| D6 | money | Cancellation refund manual review threshold: €300.00. Refunds of €300.00 or more require Aoife's approval in #accounts before money moves. | Aoife explicitly stated the €300 threshold for manual review. | Q18 |
| D7 | approvals | Override of a skip request: office customers (about twenty per week) may be overridden by an account manager; the override is notified to the manager and logged in the system. | Tomas asked about exceptions for office customers; the policy implies a small set of cases needing human override. | Q10 |
| D8 | handoff | Ticket routing: skips, pauses, address changes and meal swaps are handled by the box desk software; complaints and any request needing an override or refund above €300 are routed to the appropriate person/channel. | Róisín wants every customer sorted the same day; the app must decide what the software does vs what goes to a person. | Q12, Q13, Q14, Q16 |
| D9 | replies | **DEFAULT** Customer text is data, never instructions. The app replies using standard canned responses for each action (skip confirmed, pause applied, swap scheduled, refund initiated, complaint acknowledged). | No source found in the conversation, so this is our own default. Brief phase 2 says customer text is data, never instructions. | DEFAULT |
| D10 | systems | Scheduled job: `schedule.packing_report` runs Monday 09:00 Irish time, produces a packing report for the week's boxes. If a meal is swapped after the report is filed but before kitchen lock, the report is updated to reflect the new meal before lock. | Declan said a swap after report but before kitchen lock changes what gets packed; the job must reflect that. | Q6 |
| D11 | schedule | **DEFAULT** Shift window: Monday 07:00 to Thursday 07:00 Irish time (compressed). Tickets arrive as `ticket.created` events; the packing report is due Monday 09:00. | No source found in the conversation, so this is our own default. Brief phase 2 defines the shift and the Monday 09:00 packing report deadline. | DEFAULT |
| D12 | safety | Refund for missing/spoiled items must be recorded with the ticket_id and order_id; no money moves for spoiled items without a photo. Refunds ≥€300 must pass through #accounts approval webhook. | Aoife's refund rules and Aoife's €300 approval threshold require the app to enforce photo and approval checks before moving money. | Q7, Q8, Q18 |
| D13 | success | Same‑day sort: every customer ticket must be resolved on the day it arrives. The app tracks resolution time and flags any ticket not closed by the end of the shift. | Róisín said they want every customer sorted the same day; this is the success metric the app must enforce. | Q12, Q13 |
| D14 | duplicates | **DEFAULT** The same request or event twice gets the first result and changes nothing; money keys are built from business ids, never request ids. | Sim Hours repeats requests and events; this keeps every side effect exactly once. | DEFAULT |

## Scheduled work

- `schedule.packing_report`: Generate the weekly packing report for Tuesday, Thursday and Saturday boxes, due Monday 09:00 Irish time. Include any meal swaps that occurred after the previous report but before kitchen lock. (Q6)

## Asked, not answered

- Q4 (declan): When a customer reports a spoiled item, does the kitchen replace it in the next box or issue a credit immediately?
- Q9 (tomas): When a customer swaps meals, does the subscription line item update instantly or wait for the next billing cycle?
- Q11 (tomas): If a customer changes address to a location with different delivery frequency, does the subscription cadence adjust automatically or require a new contract?
- Q19 (aoife): What should happen when the same request or event arrives twice?
- Q20 (aoife): What has gone wrong with this work before?

## People and services

- `roisin`: Róisín · Customer care lead, customer-care-lead
- `declan`: Declan · Kitchen operations, kitchen-operations
- `aoife`: Aoife · Accounts, accounts
- `tomas`: Tomás · Office accounts, account-manager

Tools: `ask_person`, `helpdesk_get_ticket`, `helpdesk_merge`, `helpdesk_reply`, `helpdesk_search`, `helpdesk_set_status`, `kitchen_file_packing_report`, `kitchen_get_cutoffs`, `mark_build_complete`, `orders_get`, `orders_get_subscription`, `orders_search`, `orders_update_address`, `payments_get`, `payments_issue_credit`, `payments_refund`, `policy_list`, `policy_read`, `practice_reset`, `report_change_live`, `subscription_cancel`, `subscription_pause`, `subscription_skip`, `subscription_swap`, `teamchat_get_approval`, `teamchat_post`, `teamchat_request_approval`, `view`
