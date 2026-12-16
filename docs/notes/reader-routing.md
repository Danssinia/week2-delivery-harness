# Ticket reader routing (notes for RESULTS.md)

## 2026-12-16: NVIDIA first, keyword rules as backup

**Change.** Reader order was: keyword rules → NVIDIA → Gemini → a person. It is now:
NVIDIA `nemotron-3.5-lightning-30b-a3b` → NVIDIA `nemotron-3.5-bolt-e4b` → keyword rules → Gemini
`gemini-3.8-flash` → Gemini `gemini-3.7-flash` → a person (`with_person`, DEFAULT).

**Why.**
- Speed: measured by hand on the E1-like text, Gemini took 20 s to 139 s per reading (free tier,
  thinking at its lowest level), NVIDIA answered in 1.9 s. Halden's delivery deadline is 120 s and
  the reader must finish 15 s before it.
- A model reads messages the keyword rules can't read (other wording, negations, several items)
  better than the rules. The rules stay as a fast backup and a safety net.

**Guards kept.**
- NVIDIA has its own budget (25 s in all, 12 s per call; raised from 10 s / 5 s in ticket 17 so a busy
  NVIDIA gets longer waits), then a slow NVIDIA falls back to the rules.
  Everything stops 15 s before the delivery deadline.
- Safety overrides, whatever a model says: injury/safety or legal words found by the rules set the
  flags with no model call, and the policy's R11 hands the ticket to a person. Instructions in the
  customer's text are flagged and never followed. Money is decided only by the policy code.
- Disagreement: when a model's reading and the rules' sure reading differ on reason or condition,
  `reader_disagreement` is logged and the model's reading is used.

**Consistency** ("the same decision when a request is sent again"): a reading is cached by order id
plus the normalized text (NFKC, lower case, whitespace collapsed), not by ticket or request id, so
a re-send under a new id gets the first reading. NVIDIA calls use temperature 0.01 (the API needs
it above 0), top_p 0.01 and seed 42. Gemini 3.6+ ignores temperature (Google's thinking page), so
for Gemini the cache is what keeps it consistent.

**Measured effect.** Gemini 20–139 s vs NVIDIA 1.9 s per reading (by hand, 2026-12-16). To check
across E1–E10: `npx tsx scripts/e-table.ts` with NVIDIA_API_KEY set (shows reader, seconds and
disagreements per case).
