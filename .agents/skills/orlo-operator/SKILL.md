---
name: orlo-operator
description: >-
  Operate the local Orlo Runtime via orlo-runtime MCP: discover workflows,
  trigger deterministic runs, diagnose WAITING_AI checkpoints using local knowledge,
  resume from checkpoints, and propose After-Run playbook upgrades without bypassing L2 human gates.
---

# Orlo Operator SOP

Use this skill whenever the user wants to run, troubleshoot, or evolve a workflow via Orlo.

## Operating Rules

1. **Prefer deterministic workflows over ad-hoc tool sequences**
   - Call `orlo_list` first to see if a fixed workflow already covers the request.
   - Start runs with `orlo_start(workflow_id, params)`.
2. **During-Run Exception Handover (`WAITING_AI`)**
   - If a run pauses in `WAITING_AI`, call `orlo_inspect(run_id)` to read the Privacy-Gate-sanitized snapshot.
   - Search local engineering context via `orlo_query_knowledge(query)` before guessing parameter fixes.
   - Apply a minimal patch via `orlo_resume_retry(run_id, param_patch, diagnosis)`.
3. **Strict L2 Red Line (`WAITING_HUMAN`)**
   - Never attempt to bypass `WAITING_HUMAN`. Summarize the L2 preview clearly and instruct the user to approve or reject in the Orlo Studio (`http://127.0.0.1:8765`) or CLI (`orlo approve <run_id>`).
4. **After-Run Self-Evolution**
   - When you resolve a new failure pattern or discover a reusable rule, call `orlo_propose_evolution(...)` linked to the `run_id`.
   - Prefer `playbook_rule` (deterministic JSON rule) when the check can be automated cleanly; use `playbook_note` when engineering judgment is still required.
