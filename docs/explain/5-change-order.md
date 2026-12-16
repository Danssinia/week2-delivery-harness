# 5. The change order

Partway through the shift Sim Hours sends `submit_order` with `kind: "change"`: Rosa's holiday rules.
We accept it at once, and before answering we switch one setting: policy version 2 is live, as release "1.1.0".
Version 2 means 45 days for orders delivered Nov 15–Dec 31, +10% on late store credit, and approval above $150.
Then we call `report_change_live` with the change's order id and "1.1.0" straight away (retried if the build is not marked yet).
A ticket follows the version that was live when it was opened (the ticket's `created_at`), so older tickets keep version 1.
Every answer's `served_by_version` says which version decided it: "1.0.0" or "1.1.0".
Deliveries never stop during the switch, and approvals already asked for are paid as first decided.
This is the Wednesday shortcut; by Friday a change must be built, gated and switched blue-green (`docs/notes/change-order.md`).

**At standup:**
A change order now switches the live policy to version 2 within the 10 seconds and reports it live with version 1.1.0 right away.
Tickets opened after the change follow the new rules, older ones keep the old rules, and every answer says which version decided it.
Next I will run a clean contract check, then the Halden practice run.
