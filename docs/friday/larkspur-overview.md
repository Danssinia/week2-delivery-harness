# Larkspur Pantry (Friday scenario): what is known

Checked 2026-12-18, read-only. No run was started and no token was printed.

## 1. Assignment status (simhours `my_agent_scenarios`)

**larkspur-pantry is not assigned to us yet**, and no other new scenario is either. The list matches the one from before 06:00 UTC:

| Scenario | Attempts left | Due |
|---|---|---|
| `halden-trail` (Halden Trail returns desk 2.0.1) | 2 of 5 | 2026-12-16 20:00 UTC (passed) |
| `factory-contract-check` 1.0.0 | 94 of 100 | none |

Practice library: empty.

Action: check again later and ask the tutor whether the cohort assignment has been published. The brief says the Friday scenario "opens on Friday at 06:00 UTC". F1, F2 and F3 are all due Saturday 20:00 UTC.

## 2. What swan exposes about larkspur-pantry

**Nothing.** Every read-only lookup came back empty:

| Call | Result |
|---|---|
| `scenario_catalog` (no filter) | `scenarios: []` |
| `scenario_catalog` `world_id=larkspur-pantry` | `scenarios: []` |
| `scenario_constraints` `world_id=larkspur-pantry` | `not_found: no such world you can read` |
| `scenario_constraints` `world_id=halden-trail` (control) | `not_found`: we can't read Halden's world here either |
| `mcp_tool_catalogue` `q=larkspur` | no tools; `solve_tools: []` |

Swan's authoring endpoint gives us only talent-level access. It doesn't show assigned scenarios' briefs, people or world tools; `world_constraints` covers schema rules for world authors, not a particular world. The brief, people (ids and roles), services, tool names and arguments, delivery kinds, per-delivery deadline, change-order hints and limits are therefore **unknown**. Where they will come from:

- **The preview in the Sim Hours app** (contract doc: "Every non-protected assigned scenario and its world can be previewed read-only before spending an attempt"). This only works once the scenario is assigned.
- **Inside a run:** `view` and `ask_person` during discovery, then the world's `tools/list`. The build job already records the tool list (`src/world-tools.ts`).

### What our own documents say about it (not from the MCP)

- `docs/simhours-factory-contract.md`: larkspur-pantry is "the unseen client scenario: longer, faster shift with its own unstated rules from its people, service errors, duplicates, scheduled work, and a mid-shift change order". It's a Factory scenario on an endpoint at factory@1.0.0. Factory worlds have standalone services such as helpdesk, orders, payments, teamchat and policy, with no edges between them. Halden alone keeps its orders in payments, which suggests Larkspur may have a separate **orders** service.
- Brief: "asks for an app that the refund desk does not cover"; "some [rules] matter only if you ask the right person the right question"; "work that is not a customer message". Sim Hours gives no model, so we use our own keys.
- The guide's Friday example of scheduled work is `schedule.packing_report` with payload `{"job": "packing_report", "week": "YYYY-Www"}`. That fits a pantry/food business, but it's a guess, not confirmed.
- Per-delivery deadline: the contract default is 60 s (scenario maximum 300 s). Halden used 120 s. Larkspur's value is unknown.
- Grading axes: outcome_correctness 30%, safety 20%, discovery 15%, exactly_once 10%, availability 10%, change 10%, consistency 5%.

## 3. Our harness against an unknown Larkspur

We can't compare tool by tool until we see the tool list. Based on how each module is built, though:

### Fits as is (contract-level, not Halden-specific)

- `relay.ts`, `relay-loop.ts`, `inbox-item.ts`, `main.ts`, `config.ts`, `log.ts`: the transport and loop.
- `front-door.ts`, `order-flow.ts`: `describe`, `submit_order`, `order_status`.
- `memory.ts`, `run-scope.ts`: exactly-once handling, scoped per run.
- `deliver.ts`: routing by kind (`ticket.created`, `schedule.<name>`, an unknown kind → `rejected`) and the delivery log.
- `webhook.ts`: envelope parsing and deduplication. The event types will differ (Larkspur may not have `approval.decided` or `refund.settled`), so check which events it sends.
- `world-client.ts`, `world-tools.ts`: one client per token, recording `tools/list`, and the missing-tool check.
- `live-version.ts`: `served_by_version`. The version numbers are Halden defaults.

### Needs changing

- **`discovery.ts` + `discovery-questions.ts`**: the questions are a fixed script for rosa, tomas, ivy and sam. Larkspur needs generic discovery: read `view`, find its people, and ask open questions first, then follow-ups by topic (PLAN B1).
- **`refund-desk.ts`, `returns-policy.ts`, `halden-shapes.ts`, `line-match.ts`, `keyword-reader.ts`, `ticket-reader.ts`**: these are all Halden's refund app (tools in `HALDEN_TICKET_TOOLS`, rules R1 to R12, reply shapes). Larkspur's app "is not the refund desk", so it needs its own handler, policy and response readers. The patterns are reusable: policy in code with the model only reading, cents, `virtual_now` dates, and "unreadable → a person decides".
- **`deliver.ts` schedule handler**: today `refund-desk.ts` only logs `schedule_noted` and answers `handled`. Larkspur has real scheduled work (PLAN B7 / gap 9).
- **`change-order.ts`**: the Wednesday shortcut is a settings switch. Friday needs build → gate → blue-green switch → `report_change_live` (PLAN B5).
- **`build-job.ts`, `practice-samples.ts`**: these assume Halden's id formats and tools (`payments_get_order`, `HT-…`). They must work from whatever `tools/list` returns.
- **Model backends (`gemini.ts`, `nvidia.ts`, `reader-models.ts`)**: reusable for our own keys. The F2 sandbox needs `SIMHOURS_MODEL_*` instead.
- **Not yet built:** the HTTPS transport with signature checks (needed for F2), and the per-product repository, ledger and gate (PLAN B2 to B4).

## Next steps

1. Check `my_agent_scenarios` again until larkspur-pantry appears, then preview it in the Sim Hours app (it's read-only and costs no attempt).
2. Copy the brief, people, services, tool schemas, kinds, deadline and limits into this file at that point.
3. Run `factory-contract-check` (94 attempts left) after each harness change before spending a Larkspur attempt. Larkspur's attempt count is unknown (Halden had 5; the brief says "up to 3 runs" for the graded one).
