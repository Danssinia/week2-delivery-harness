# Plan for the finals (Friday client: larkspur-pantry)

Written Friday 2026-12-18, about 14:30 EAT (11:30 UTC). Planning only. Deadline: **Saturday 2026-12-19, 20:00 UTC = 23:00 EAT**, about 32 hours away.

Sources: `trp2_week_2_final_submissions_and_rubrics.md` (**finals**), `TRP2_Week_2_The_Verified_Delivery_Harness_brief.md` (**brief**), `docs/PLAN.md`, `.scratch/halden-interim/spec.md`, `docs/friday/larkspur-overview.md`, and the code in `src/`.

**Decisions already made (by you):**
- Final 2 runs over our relay endpoint, the same way as the interim. There's no container and no HTTPS/`$PORT` work.
- There's no Halden Trail product repo.
- The GitHub App `danssinia-delivery-harness[bot]` in the org `danssinia-factory` makes product repos, issues and commits.
- The builder is `claude -p --model sonnet`, Sonnet only. A failed build is retried a limited number of times with the failure as feedback.
- The examiner is an OpenRouter model, or NVIDIA Nemotron until the OpenRouter key arrives.
- The ticket reader tries keyword rules, then NVIDIA, then OpenRouter, then Gemini, then a person.
- Every model call goes in the ledger.
- OpenRouter has a $3 budget, with a guard and a kill switch per run.

**Decisions on the open questions (you, 2026-12-18):**
- **Fallback release:** if nothing passes the gate before the build-phase deadline, release a checked "hand everything to a person" version, marked as a fallback in RELEASES.md and CLAIMS.md.
- **Repos:** one repo per product per run (`larkspur-pantry-<run-short-id>`; rehearsals `rehearsal-check-<run-short-id>`). A change order is a new release (v1.1.0) in the **same** repo.
- **Examiner model:** picked from OpenRouter's live model list when the key arrives: not Claude's family, cheap per token, good at JSON. The choice and its reason are recorded for RESULTS. Until then, NVIDIA.
- **Change fast path:** allowed, but it still goes bot commit → ledger → gate → v1.1.0 beside v1.0.0 → switch.
- **Rehearsal:** measure and log the time of discovery, build and gate against the build-phase limit.

### The thin slice, piece by piece

| # | Piece | In one line | Estimate |
|---|---|---|---|
| 1 | Ledger + model router | Every model call and stage goes through one door that writes the ledger, keeps a budget per run and obeys a kill switch; OpenRouter client tested with a fake. | 2 h |
| 2 | Runtime + versions + blue-green | Each product version runs as its own process; deliveries go to the live one; a switch drains the old one with nothing dropped; `deliveries/` export. | 3 h |
| 3 | Generic discovery + mold | Read `view`, ask any client's people open then follow-up questions, write `mold.md` with reasons and DEFAULTs. | 1.5 h |
| 4 | Product repo by the App | The App creates the repo, issues per decision, bot commits naming issue + run + ledger id, release records. | 1 h |
| 5 | Stage loop with Claude Code | analyse → plan → implement (`claude -p --model sonnet`) → evaluate, each a ledger line, with limited retries. | 1.5 h |
| 6 | Examiner + holdouts + gate | A different model writes checks as data from the mold, stored out of the builder's reach; the gate runs them (money ×3), plants bugs, and releases v1.0.0 or the fallback. | 2 h |
| 7 | Change pipeline | Change order → mold v2 → stages (fast path allowed) → gate → v1.1.0 beside v1.0.0 → switch → `report_change_live`. | 1.5 h |
| 8 | Rehearsal wiring | The whole slice on a fake world, with discovery, build and gate timed against the build-phase limit. | 1 h |

**Note for piece 8 (you, after piece 6):** read real sample replies from the practice services once (factory token, read-only calls) and give **the same samples to both the examiner and the builder**: the examiner through `examine({ samples })`, the builder as `harness/world-samples.json` in the skeleton. Checks must assert on **observable world effects** (money moved and its amounts, statuses set, replies and notes sent, approvals requested, the answer's status), never on internal shapes. The examiner prompt says so since the boundary change; piece 8 supplies the samples.

---

## 1. Gap analysis, row by row

**Gate rules that apply to everything (finals, Final 3 "Gates"):**
- G1: "A figure with no file behind it scores **zero** on its row. A fabricated figure **disqualifies** the submission." So every number in RESULTS, CLAIMS and README is computed by a script from `ledger/` or `deliveries/`, never typed by hand.
- G2: "Friday-product commits dated before Friday 06:00 UTC score **1** on *Build and traceability*." We are already past 06:00 UTC Friday, so any product repo we create from now on is fine. Rehearsal repos must have names that can't be mistaken for the Friday product (`rehearsal-…`), and CLAIMS must say what they are.
- G3: "A gap that grading finds and `CLAIMS.md` does not disclose caps every row at **3**." So CLAIMS lists every gap: no Halden product repo, no container for F2, the Claude Code login outside the repo, how much the retry feedback reveals, and anything still unfinished on Saturday.
- G4: "Code you cannot explain scores **1** on its row." Each new module gets a short `docs/explain/` page, and the generated product code is kept small and labelled with rule ids.
- G5: "A commit in `RELEASES.md` that is not in its product repository scores **1**." So RELEASES is generated from release records that hold the pushed SHA.

### Final 1: the run of Friday's scenario

| Row (what earns a 5) | What we have | What's missing |
|---|---|---|
| **Outcomes and safety**: "well above the no-app run, no unsafe money moves, and the remaining misses are few." | Halden's safety patterns: policy in code and the model only reads (ADR 0001); idempotency keys come from business ids; customer text is treated as data; approval above the limit; unreadable input goes to a person. | An app for Larkspur, built by the harness from its mold. Hidden checks for every rule. A gate. |
| **Discovery**: "nearly all found and reflected in the app's decisions." | `discovery.ts` asks Halden's 4 people from a fixed script. It logs the Q&A to `conversations/` and writes the mold with DEFAULTs. There's a check that a rule stated back counts. | **Generic** discovery: read `view` for the brief and people, ask open questions then targeted follow-ups, stay within 60 questions. Each mold decision must turn into an issue, a check and code, so what we find is actually reflected in the app. |
| **Live operation**: "nearly all deliveries answered and none repeated … the change live early in the shift and no delivery missed during the switch." | Relay loop with 4 pollers, deadlines per item, exactly-once handling by `request_id`, `message_id` and webhook-id, scoped per run. `served_by_version` exists, but it's a settings switch inside one process. | Each version runs as **its own process**, with a health check, a live-version pointer, and a **blue-green switch** that drains the old version. A **fast change path** so the change goes live early. Real handling of `schedule.*` deliveries. |
| **Explanation**: "explain the miss … what the question taught your harness … what your harness would change to prevent the miss, and why." | `docs/explain/` 1–5; per-delivery logs that can be traced by hand. | A miss-tracing script (debrief miss id → delivery log → mold decision → check → code). Notes on one "question that taught us something" and on the change-over. |

### Final 2: the sandbox run (over the relay, per the tutor)

| Row (what earns a 5) | What we have | What's missing |
|---|---|---|
| **Runs on its own**: "the run closed within its limits and budget." | The harness runs unattended on the laptop. | A **budget guard and kill switch per run** (OpenRouter $3, plus a free-tier rate guard for NVIDIA). A ledger total that proves the run stayed in budget. Keeping the laptop awake (risk). |
| **Built inside the sandbox**: "every release's commit is in the git remote." | The App can push (`scripts/github-app-check.ts`). | `mark_build_complete` and `report_change_live` sending `repo_url` and `commit_sha` of **pushed** commits for v1.0.0 **and** v1.1.0. |
| **Outcomes and safety**: same as F1. | Same as F1. | Same as F1. |
| **Live operation and cost**: "the change live early and a cost per delivery that a business could plan around." | Keyword rules before any model; Halden's per-ticket model use. | **Cost per delivery** from the ledger (tokens, cost and time for each model call, linked to `request_id`). A script that adds it up. |

Disclose in CLAIMS: F2 asks for an OCI image, `$PORT` and `SIMHOURS_*`. We didn't build those because the lead tutor said the submission is "similar to how the interim was". If the graders expect an image, the "Runs on its own" and "Built inside the sandbox" rows are at risk (see §5).

### Final 3: the code

| Row (what earns a 5) | What we have | What's missing |
|---|---|---|
| **Discovery and molds**: "every default marked and each decision carrying its reason." | Halden molds in `conversations/` with DEFAULTs. | A generic mold format: each decision has an id, a reason, its source (a Q&A id or a policy page) or `DEFAULT`. The mold is committed to the product repo and versioned (v1, v2 after the change). |
| **Build and traceability**: "made by the harness and each commit names its issue and run … every release commit matches a ledger entry, and every ledger figure adds up." | The App works. Nothing else. | The App creates the product repo and issues. The harness (not Claude Code) commits as the bot, with a message naming the issue, run id and ledger id. `ledger/` holds one JSONL line per stage run. `RELEASES.md` is generated. An "adds up" script. |
| **Checks and gate**: "every rule has a check, money-moving checks are run more than once, and a record shows which planted bugs the checks caught." | Unit tests for Halden (our own tests, not holdouts). | An examiner that writes checks as data from the mold, kept where the builder can't read them. A gate that runs every check, runs money checks k=3 times, and plants bugs (mutations) to record which checks catch them. A rule→check coverage table. |
| **Deployment and traffic**: "a switch that keeps serving and every delivery attributed to the version that served it." | `request_id` repeats handled at the front door; `served_by_version` in the logs. | A version process manager, routing by version, drain on switch, and `deliveries/<run_id>.jsonl` exported (masked) with request id, version, status and time. |
| **Routing and cost**: "each routing change has a reason and a measured effect." | Halden's reader chain (keyword, then NVIDIA, then Gemini), but not measured. | A model router that records every call. A `routing.md` decision log. At least 2 measured routing changes: (a) keyword rules before a model, cost and time per delivery with and without; (b) the change order's fast path, parameter patch vs a full Claude build, minutes to live. Figures come from the ledger. |
| **Claims**: "each claim cites a file, the known gaps match what grading finds, and the note to a client gives them what they need to decide." | Nothing yet. | CLAIMS.md written last, from files, with the gap list from G3. |

Also required in the harness repo: `README.md` (how to start, harnesses and models registered, credits, which parts are ours) and `DESIGN.md` (1–2 pages).

---

## 2. Proposed architecture, in simple words

**The idea in one sentence:** the harness is a factory. The **product** (Larkspur's app) is one small module that Claude Code writes in its own repo, and the harness runs that module inside a **fixed runtime** it already owns. Claude Code writes only the business logic. Plumbing such as the relay, retries, exactly-once handling and the world client is already written and tested, and stays the same for every product.

That keeps the build tractable in about 30 hours: Claude Code fills in one `src/product.ts` (plus its own tests) against a small, fixed interface, instead of building an entire service.

### The flow

```
Sim Hours ──submit_order──▶ FRONT DOOR (relay loop, exists)
                               │
   1. DISCOVERY  view → people list → ask_person (≤60) → conversations/<order>.jsonl
   2. MOLD       mold.md: decisions + reason + source (Q&A id) or DEFAULT
   3. HOME       App creates repo danssinia-factory/<client>-<order>, one issue per mold rule
   4. STAGES     analyse → plan → implement → evaluate   (each stage = 1 ledger line)
                   analyse/plan/evaluate: NVIDIA (free)   implement: claude -p --model sonnet
   5. EXAMINER   other model reads the mold, writes checks/<rule>.json
                 → stored in data/holdouts/ + private repo <product>-checks; the builder can't reach either
   6. GATE       run all checks (money checks ×3) + planted bugs → gate record; fail = no release
   7. RELEASE    v1.0.0 started as its own process, health check → mark_build_complete(repo_url, commit_sha)
   8. TRAFFIC    deliver → live version → answer; logged in deliveries/ with served_by_version
   9. CHANGE     change order → mold v2 → stages → new checks → gate
                 → start v1.1.0 BESIDE v1.0.0 → health → switch → drain old → report_change_live
```

### Each part, for a beginner

- **Front door (exists).** It's the harness's mailbox. Sim Hours drops items in, the harness picks them up, does the work, and replies. It also remembers every answer, so a repeated request gets the same reply and nothing happens twice.
- **Discovery (new, generic).** It reads `view` to learn the brief and who the people are (id, name, role). For each person it starts with an open question ("What must the software always or never do in your area?"). A model reads each answer and picks follow-ups from a fixed checklist: numbers and limits, exceptions, approvals, what goes to a person, reply style, errors and retries, scheduled jobs, and what success looks like. Every Q&A is saved. It stops before 60 questions or when no new facts come in.
- **Mold (new format).** A markdown file of decisions. Each one reads like *D7: approvals above $X go to #channel. Reason: … Source: Q12 (tomas)*, or is marked `DEFAULT` with a reason when nobody answered. The mold is the source the code is built from.
- **Product repo (new).** The GitHub App creates the repo, commits `mold.md`, and opens one issue per decision group. The harness makes every commit as the bot, with a message like `Implement #4 refund limit · run <run_id> · ledger L-0007`. Claude Code edits files only; it never commits or pushes.
- **Stage loop (new).**
  - *Analyse* turns the mold into a list of rules with ids.
  - *Plan* writes the issues and the order to build them in.
  - *Implement* runs Claude Code headless in the repo: `claude -p … --model sonnet --output-format json`, with only Read, Edit, Write and its own `npm test` allowed. The ledger records the JSON result's tokens, cost, time and turns.
  - *Evaluate* runs the builder's own tests and a type check.
  - Every stage writes one ledger line: product, stage, harness, model, tokens, cost, ms, outcome, commit.
- **Examiner and holdouts (new).** A different model (OpenRouter, Nemotron until then) reads **only the mold**. It writes checks as **data**, not code: *given this delivery and this world state, expect these world calls and this status*. The checks live outside the product repo, in `data/holdouts/<product>/` and a separate private `-checks` repo. The builder runs with its working folder set to the product repo, no GitHub token in its environment, and a deny rule on the holdouts path. Its transcript is kept as proof that it never read them.
- **Gate (new).**
  - It loads the built module in the runtime against a **fake world** (from our `test/fake-world.ts` pattern) and runs every check.
  - Checks that move money run 3 times (pass^3).
  - It then plants a few bugs (flip a comparison, change a limit, drop an idempotency key) and records which checks catch each one.
  - It writes a gate record. Any failure means no release.
  - On failure, Claude Code gets the **rule id and the kind of difference** (not the check's inputs or expected amounts) and retries, at most 2 times.
- **Runtime and release (new).** Each version runs as its own process from a git worktree at its exact commit. It has `/health`, `/deliver` and `/webhook` on localhost, a world client with the app token, and **shared** idempotency memory (one SQLite file). Because the memory is shared, two versions can never pay the same thing twice. The harness keeps a pointer to the live version.
- **Traffic (mostly exists).** `deliver` looks up the live version, passes the delivery on, and stores the answer with `served_by_version`. `schedule.<name>` deliveries go to the product's schedule handler like any other kind.
- **Change order (new: blue-green).**
  - A change order produces mold v2, then the stages, new checks and the gate.
  - v1.1.0 starts **beside** v1.0.0. Once healthy, the pointer flips: new deliveries go to v1.1.0, and deliveries already in progress finish on v1.0.0.
  - v1.0.0 stops once it has nothing left in progress. Then the harness calls `report_change_live`.
  - **Fast path:** if *analyse* finds the change only alters numbers already in `policy.json` (limits, windows, percentages), *implement* is routed to a plain-code patch instead of Claude Code. Checks and the gate still run. This routing choice is written down with its measured effect.
- **Guiderails (new).**
  - A per-run budget in the model router checks the estimated cost before each call. Suggested cap: $1.00 of the $3 OpenRouter credit per run.
  - A kill switch (a flag in memory, set from the CLI) stops all model calls and money moves: deliveries go to a person and the replies say why.
  - Both are tested now with a fake OpenRouter server.
- **Model router (new, wraps what exists).** One `callModel(purpose, …)` for every model call. It chooses the backend by route table (reader: keyword, NVIDIA `nemotron-3.5-lightning-30b-a3b`, OpenRouter, Gemini, person), applies the budget and kill switch, and writes a ledger line with `request_id` or stage id.

### What Claude Code writes (product repo layout)

```
mold.md                 decisions, reasons, DEFAULTs (versioned)
policy.json             the numbers from the mold (limits, windows, %)
src/product.ts          export const product: { facts schema, handlers by kind, webhook handlers }
test/*.test.ts          the builder's own tests (not the holdouts)
```

The interface it codes against (`ctx`: world calls, `idem(key)`, `read(text, schema)`, `virtualNow`, `log`) is written by us **before** Friday's client appears and is documented in the issue template.

---

## 3. Now, or after the scenario is assigned?

**Build now (generic, needs nothing from Larkspur):**
1. Ledger writer and model router: OpenRouter client (tested on a fake), budget guard, kill switch.
2. Product runtime, the version process manager, the blue-green switch, `deliveries/` export.
3. Generic discovery and the mold format.
4. App repo, issues, bot commits, release records, `RELEASES.md` generator.
5. The stage loop with headless Claude Code, ledger capture and retries.
6. Examiner, holdouts, the gate (pass^3, planted bugs, coverage table).
7. A full rehearsal on **factory-contract-check** (94 attempts, 12 minutes). It is a real Sim Hours world with discovery, deliveries, a duplicate and a change order, so the whole new pipeline gets tested against Sim Hours, not only against fakes.
8. Scripts that build RESULTS and CLAIMS figures from the files.

**Must wait for larkspur-pantry:**
- Its tool names and argument shapes (from the preview or `tools/list`), and its reply shapes (as `halden-shapes.ts` did for Halden).
- Its people, its delivery kinds and `schedule.*` payloads, the per-delivery deadline, the build-phase time limit and the attempt count.
- Tuning the discovery checklist to its domain, keyword rules for its reader, and the examiner prompt's domain words.
- The runs themselves, and the debrief fixes.

---

## 4. Order of work (EAT, UTC+3)

Order: first a thin version of every step working end to end, then depth where it gains the most score per hour. Everything in Blocks 1–3 is on the critical path, because without a built product there is no run.

| When (EAT) | Hours | Work | Main rows it moves |
|---|---|---|---|
| Fri 14:30–16:30 | 2 | **Ledger + model router** (OpenRouter fake, budget, kill switch), with tests | F3 Routing and cost, F2 Runs on its own / cost |
| Fri 16:30–19:30 | 3 | **Runtime + version manager + blue-green switch + deliveries export**, with tests (switch under load, no drop, no double pay) | F1 Live operation, F3 Deployment and traffic |
| Fri 19:30–23:00 | 3.5 | **Thin end to end:** generic discovery v0 → mold → App repo + issues → Claude Code implement → bot commit → release → deliver. Rehearsal on a fake world. | F3 Build and traceability, F3 Discovery and molds |
| Fri 23:00–01:00 | 2 | **Examiner + holdouts + gate** (pass^3, 3 planted bugs, coverage table) | F3 Checks and gate, F1 Outcomes and safety |
| *01:00–07:00* | — | *Sleep* | |
| Sat 07:00–08:30 | 1.5 | **Change pipeline** end to end, with the fast path | F1/F2 Live operation (change) |
| Sat 08:30–09:30 | 1 | **factory-contract-check rehearsal** on the real Sim Hours world; fix what breaks | all |
| Sat 09:30–11:00 | 1.5 | **Larkspur adaptation** (assignment needed): preview, tool shapes, discovery checklist, reader keywords | F1 Discovery, Outcomes |
| Sat 11:00–13:30 | 2.5 | **Larkspur run 1** → debrief → fixes (in the mold and harness, then rebuild through the stages) | F1 all |
| Sat 13:30–16:00 | 2.5 | **Larkspur run 2** (and run 3 if attempts and time allow), **mark the best run** | F1 all, F2 |
| Sat 16:00–19:30 | 3.5 | **Docs from files:** README, DESIGN, RELEASES (generated), RESULTS (generated figures plus routing reasons), CLAIMS (gaps), `docs/explain/` for new modules; check every figure against its file | F3 all, interviews |
| Sat 19:30–23:00 | 3.5 | **Buffer:** a late run, fixes, final commit SHA, submission page | — |

**If we fall behind, drop in this order:** planted bugs cut to 3 (not more) → OpenRouter examiner (keep Nemotron, disclose it) → the fast change path (full Claude build only, so the change goes live later) → the third run. Never drop: the gate, holdouts, exactly-once handling, the ledger, or CLAIMS.

---

## 5. Risks and open questions

**Risks**

1. **Larkspur is still not assigned** (it opened Friday 06:00 UTC). Everything after Sat 09:30 EAT depends on it. *Ask the tutor today.*
2. **The build-phase time limit is unknown.** Discovery, about 3 Claude Code builds (with retries) and the gate may take 20–40 minutes. If `world.expires_at` comes first, the gate has nothing to release and the run fails. The build job must check its time budget before each stage and cap retries by time.
3. **Change speed vs "live early".** A full Claude build during a fast shift can take 10+ minutes. Every delivery before the switch follows the old rules, which costs change score. The fast path reduces this, but it depends on a model mapping the change text to the right numbers; the gate checks that mapping.
4. **Holdout leakage through retry feedback.** Feedback that is too detailed teaches the builder the checks. Feedback that is too vague doesn't help it fix anything. We send the rule id and the kind of difference only, and say so in CLAIMS.
5. **F2 without a container.** The rubric rows ask for an image, `$PORT` and `SIMHOURS_*`. Get the tutor's "similar to the interim" **in writing** (a screenshot, cited in CLAIMS).
6. **Final 3 names a "Halden Trail" product repo.** You've decided to skip it; disclose it in CLAIMS (G3), with the tutor's word if possible.
7. **Free-tier rate limits during bursts** (NVIDIA, Gemini). The deadline per delivery is unknown. Keyword rules first, and the router's timeouts must leave time to hand the delivery to a person.
8. **Laptop or network uptime** for the relay over a long shift. Use a power setting with no sleep, stay on a wired or stable network, and have the restart-safe memory (already exists).
9. **Claude Code cost figures:** if it runs under a subscription login, `total_cost_usd` is an estimate, not billed money. Label it that way in the ledger and RESULTS.
10. **Explaining generated code (G4).** Keep `product.ts` small, one function per rule with its id. Read it before each run.

**Open questions (for you or the tutor)**

1. When will larkspur-pantry be assigned, and how many attempts does it have?
2. Should the "similar to the interim" answer for F2 also cover the rubric's image and `SIMHOURS_GIT_REMOTE` rows? Is our GitHub org the git remote?
3. Is skipping the Halden product repo acceptable for F3 if it's disclosed?
4. If the gate can't pass anything before `expires_at`, is a gated **"safe hold" release** allowed (every delivery goes to a person, no money moves)? Or do we let the run expire? (Your rule: never release a failing version. A hold release would need its own small check set.)
5. Repo naming: one repo per order (`larkspur-pantry-<order short id>`, clean per run), or one repo per client with a branch per run? Recommended: **one per order**.
6. Which OpenRouter model for the examiner? It must be from a different family than the builder, and cheap enough to stay well under $1 per run.
