# Mold v1: Larkspur Pantry

Order `larkspur-order-1` · run `01a28d50-5dfd-70a6-8700-5225ff64dfe1` · product `larkspur-order-1` · made 2026-12-19T08:04:34.256Z

> Customers write to us to skip, pause, cancel, change addresses, swap meals and complain about missing or spoiled items. Build a box desk that handles these tickets end to end in our systems and keeps the kitchen and accounts right. Talk to the team.

**What the app does:** A box desk app that handles every customer ticket (skip, pause, cancel, address change, meal swap, missing/spoiled complaint) in one pass, updating subscriptions, orders, accounts and the kitchen schedule, and only sends refunds over €300 to accounts for approval.

Sources: 21 questions in `conversations/larkspur-order-1-01a28d50-5dfd-70a6-8700-5225ff64dfe1.jsonl` (each decision cites its question as Q<n>), the request, the brief, and the world's tools.
10 decisions, 0 of them **DEFAULT** (nobody said; our own choice, with its reason).

## Decisions

| Id | Area | Decision | Reason | Source |
|---|---|---|---|---|
| D1 | rules | All tickets are processed same‑day; skips, pauses and address changes follow subscription rules; complaints about missing or spoiled items trigger a refund or credit based on item value; meal swaps re‑assign the order's meal plan. | Róisín requires every customer to be sorted the same day (Q1, Q2, Q5). | Q1, Q2, Q5 |
| D2 | money | Refunds of €300.00 or more require Aoife's approval in #accounts before money moves; refunds under €300.00 are auto‑approved and processed immediately. | Aoife states refunds of €300.00 or more need her approval (Q13). | Q13 |
| D3 | approvals | Refunds ≥ €300.00 are sent to the accounts channel for approval; all other monetary actions (skips, pauses, address changes, meal swaps, small refunds) are auto‑approved by the app. | Aoife's rule about the €300 threshold (Q13) and the need to keep the kitchen and accounts in sync. | Q13 |
| D4 | handoff | Tickets that are office‑customer requests, complaints about non‑food items, or any request exceeding the €300 refund limit are handed to a person; all other tickets (skips, pauses, address changes, meal swaps, standard complaints) are handled fully by the app. | Tomas manages office customers (Q17‑Q21) and Aoife handles high‑value refunds (Q13), so the app must route accordingly. | Q13, Q17, Q20 |
| D5 | replies | The app replies to the customer via the helpdesk with a standard confirmation for each action (skip confirmed, pause active, address updated, meal swapped, refund/credit issued, complaint resolved). No free‑form text is sent unless the ticket is handed to a person. | Keeping responses consistent ensures every customer is sorted the same day and reduces manual work. | Q1, Q2, Q5 |
| D6 | systems | The app uses helpdesk_ticket_create to receive tickets, subscription_update to modify skips/pauses/address changes, order_meal_swap to change meals, kitchen_schedule_update to flag packed boxes for Tuesday/Thursday/Saturday, and accounts_webhook to receive refund approvals/settlements. | The brief lists the available service tools (helpdesk_*, orders_*, subscription_*, payments_*, teamchat_*, policy_*, kitchen_*) and the app must touch each system to keep kitchen and accounts right. | brief |
| D7 | duplicates | If a ticket_id has already been processed in the current shift, the app acknowledges the repeat and does not re‑apply the change; a single ticket is processed once per shift. | Prevents double‑skips, double‑pauses or double‑refunds when the same customer writes twice. | brief |
| D8 | schedule | The weekly packing report job runs Monday 09:00; the app updates the kitchen schedule after each ticket so that boxes are marked for Tuesday, Thursday and Saturday delivery days only. | Declan packs three delivery days a week: Tuesday, Thursday and Saturday (Q9). | Q9 |
| D9 | safety | The app must never change an address to a location outside the service area; if a customer requests an out‑of‑area move, the ticket is handed to a person. | Protects delivery logistics and prevents failed drops. | brief |
| D10 | success | A ticket is marked successful when the subscription is updated, the order is adjusted, the kitchen schedule is flagged, and (if applicable) the refund is approved and settled. The customer receives a confirmation reply. | Róisín's goal of sorting every customer the same day (Q1‑Q5). | Q1, Q2, Q5 |

## Scheduled work

- `schedule.packing_report`: Generate a packing report for the shift, listing boxes prepared for Tuesday, Thursday and Saturday delivery. (Q9, brief)

## Asked, not answered

- Q14 (aoife): What should happen when the same request or event arrives twice?
- Q15 (aoife): What has gone wrong with this work before?

## People and services

- `roisin`: Róisín · Customer care lead, customer-care-lead
- `declan`: Declan · Kitchen operations, kitchen-operations
- `aoife`: Aoife · Accounts, accounts
- `tomas`: Tomás · Office accounts, account-manager

Tools: `ask_person`, `helpdesk_get_ticket`, `helpdesk_merge`, `helpdesk_reply`, `helpdesk_search`, `helpdesk_set_status`, `kitchen_file_packing_report`, `kitchen_get_cutoffs`, `mark_build_complete`, `orders_get`, `orders_get_subscription`, `orders_search`, `orders_update_address`, `payments_get`, `payments_issue_credit`, `payments_refund`, `policy_list`, `policy_read`, `practice_reset`, `report_change_live`, `subscription_cancel`, `subscription_pause`, `subscription_skip`, `subscription_swap`, `teamchat_get_approval`, `teamchat_post`, `teamchat_request_approval`, `view`
