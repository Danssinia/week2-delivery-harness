# After Larkspur attempt 1 (composite 42, below the no-app baseline 46)

- Builds kept failing on checks that disagreed, and on one real fault: a repeated ticket made a second change under a new key.
- Now the harness keeps building until 50% of the time to expires_at, or 60 min (at most 6 builds), and gives each build the exact failed checks.
- If no build passes everything, the safest build with most checks passing goes live; the fallback is the last resort.
- The fallback uses the closest waiting status plus a team-chat post when there is no person status.
- World reads retry on expected_seq; relay waits are capped at 5 s during a run.
- Discovery reads the policy pages first and skips near-repeats across all people.
- Builder rules and an evaluate lint reject any key tied to repeats or request ids.

Interview: "A fallback that does nothing scores below no app, so we ship the best build that breaks no safety rule."
"We fixed the exactly-once fault at its root: a lint, not just a prompt."
"Every fix is generic: none names a product."
