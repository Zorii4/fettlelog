---
name: fettlelog-review
description: Independently review an explicitly assigned FettleLog change against its accepted task, requirements, and actual diff.
---

# FettleLog review

Use in a separate reviewer session requested by the owner. Read `AGENTS.md`, `docs/ai-workflow.md`, the assigned task in `docs/implementation-plan.md`, and the relevant sections of `docs/SPEC.md` and the applicable decisions. Inspect the actual diff and applicable tests; do not assume the developer's report proves the result.

Check task scope and acceptance criteria, regressions, data integrity, security and test coverage. Run appropriate safe checks, using synthetic data and test infrastructure. Do not change the implementation in an ordinary review session.

Report findings first, with severity, file and line, observable problem, consequence, and a verification or fix. State checks performed and their results, unverified items and residual risks; explicitly say when no findings are found. Follow the owner's permissions and the workflow for escalation and acceptance.
