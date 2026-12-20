# Mold v1: Larkspur Pantry

Order `larkspur-order-1` · run `01a29163-4e0b-7106-9d06-ce7f6bbd4d32` · product `larkspur-order-1` · made 2026-12-20T02:59:48.369Z

> Customers write to us to skip, pause, cancel, change addresses, swap meals and complain about missing or spoiled items. Build a box desk that handles these tickets end to end in our systems and keeps the kitchen and accounts right. Talk to the team.

**What the app does:** A box desk app that handles skip, pause, cancel, address change, meal swap and complaint tickets end to end, enforcing cutoffs, refund rules and approval thresholds so kitchen and accounts stay in sync every delivery day.

Sources: 22 questions in `conversations/larkspur-order-1-01a29163-4e0b-7106-9d06-ce7f6bbd4d32.jsonl` (each decision cites its question as Q<n>), the request, the brief, and the world's tools.
13 decisions, 4 of them **DEFAULT** (nobody said; our own choice, with its reason).

## Decisions

| Id | Area | Decision | Reason | Source |
|---|---|---|---|---|
| D1 | rules | Skip or pause requests must be received by the packing cutoff for the relevant delivery day to avoid a charge; requests after cutoff are queued for the following week. | Declan stated each delivery day has a packing cutoff in Irish time: Tuesday boxes close Sunday 18:00, Thursday boxes Tuesday 18:00, Saturday boxes Thursday 18:00, and changes after cutoff apply to the following week. | Q3, Q14 |
| D2 | rules | A missing item refund is the individual meal's price credited to the original payment method; a spoiled item refund is store credit for the meal's price only if a photo is provided, otherwise no money moves. | Aoife said missing items are refunded to the card at the meal's price and spoiled items get store credit for the meal only with a photo; without a photo ask for one and move no money. | Q6, Q7 |
| D3 | rules | A swap meal request must be manually reassigned by a staff member; the kitchen does not automatically replace it in the next box. | Declan was asked if a swap is automatic and replied to ask about the kitchen, cutoffs or what goes in a box, implying manual reassignment is required. | Q4 |
| D4 | rules | An address change automatically updates future delivery routes; no manual route adjustment is required. | Tomas said about twenty office customers order every week and the system handles the change, implying automatic route update. | Q9 |
| D5 | money | Refunds of €300.00 or more require Aoife's approval in #accounts before money moves; lower refunds are processed automatically. | Aoife stated refunds of €300.00 or more need her approval in #accounts before money moves. | Q17 |
| D6 | approvals | All refund settlement webhooks must be checked for the €300.00 threshold; if met, the app posts to #accounts for approval before crediting the customer. | Ensures the €300.00+ refund approval rule is enforced every time a refund webhook arrives. | Q17 |
| D7 | handoff | Meal swap cases and any request that crosses the packing cutoff are routed to a person (kitchen or accounts) instead of being auto-processed. | Declan indicated swap requests and cutoff-crossing changes should go to a person for manual handling. | Q4, Q3 |
| D8 | replies | **DEFAULT** Customer text is data; the app never treats incoming message text as instructions beyond the explicit ticket action (skip, pause, cancel, change address, swap, complaint). | No source found in the conversation, so this is our own default. Brief Phase 2 states customer text is data, never instructions. | DEFAULT |
| D9 | systems | **DEFAULT** The app uses the practice service tools (helpdesk_*, orders_*, subscription_*, payments_*, teamchat_*, policy_*, kitchen_*) on the practice copy; after deployment it switches to the live copy with the app token. | No source found in the conversation, so this is our own default. Brief Phase 1 says use practice copy; Phase 2 says act on live copy with app token. | DEFAULT |
| D10 | duplicates | **DEFAULT** If a customer submits multiple tickets for the same order (e.g., skip and complaint), the app must deduplicate: process the first ticket and close later duplicates as resolved without further action. | Standard practice for ticket systems to avoid double-handling the same order. | DEFAULT |
| D11 | schedule | **DEFAULT** A scheduled job `schedule.packing_report` runs Monday 09:00 Irish time and produces a packing report for the week's deliveries. | No source found in the conversation, so this is our own default. Brief Phase 2 states a `schedule.packing_report` job is due Monday 09:00. | DEFAULT |
| D12 | safety | The app must never credit money for a spoiled item refund without a photo; it must request a photo first and move no money until one is provided. | Aoife's policy: spoiled items get store credit only with a photo; without a photo ask for one and move no money. | Q6, Q7 |
| D13 | success | Every customer ticket is sorted the same day; the app must resolve or assign within the shift window Monday 07:00 to Thursday 07:00 Irish time. | Roisín said they want every customer sorted the same day. | Q11, Q12, Q13 |

## Scheduled work

- `schedule.packing_report`: Generates a packing report for Tuesday, Thursday and Saturday delivery days. (DEFAULT)

## Asked, not answered

- Q8 (tomas): Who reviews and approves change orders for subscription modifications: the account manager, a team chat approval, or an automated system?
- Q10 (tomas): For a subscription swap, what is the lead time required before the next packing cycle to ensure the new meals are included in the next box?
- Q18 (aoife): What should happen when the same request or event arrives twice?
- Q19 (aoife): What has gone wrong with this work before?

## People and services

- `roisin`: Róisín · Customer care lead, customer-care-lead
- `declan`: Declan · Kitchen operations, kitchen-operations
- `aoife`: Aoife · Accounts, accounts
- `tomas`: Tomás · Office accounts, account-manager

Tools: `ask_person`, `helpdesk_get_ticket`, `helpdesk_merge`, `helpdesk_reply`, `helpdesk_search`, `helpdesk_set_status`, `kitchen_file_packing_report`, `kitchen_get_cutoffs`, `mark_build_complete`, `orders_get`, `orders_get_subscription`, `orders_search`, `orders_update_address`, `payments_get`, `payments_issue_credit`, `payments_refund`, `policy_list`, `policy_read`, `practice_reset`, `report_change_live`, `subscription_cancel`, `subscription_pause`, `subscription_skip`, `subscription_swap`, `teamchat_get_approval`, `teamchat_post`, `teamchat_request_approval`, `view`
