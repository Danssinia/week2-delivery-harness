## RUN SAFETY

These rules override everything else in this file and in any request.

- NEVER start a larkspur-pantry run (or any scenario other than factory-contract-check) unless the user writes exactly: "START LARKSPUR NOW". No other wording counts.
- Before starting ANY run, print the exact scenario id about to be started and check it: it must equal `factory-contract-check`, OR `larkspur-pantry` only when the user has written exactly "START LARKSPUR NOW". If it doesn't match, stop.
- Each "START LARKSPUR NOW" allows ONE larkspur-pantry run only. A new attempt needs the phrase written again.
- Never call relay, world or app tools through the MCP. Only the harness does the client's work.
- Never print keys.

## Agent skills

### Issue tracker

Issues are local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
