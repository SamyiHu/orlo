# Contributor & AI Agent Guardrails

When modifying or extending **Orlo**, always preserve these architectural invariants:

1. **Generic Pure-Rust Engine Separation**
   - `crates/orlo-core/` must stay domain-agnostic and reusable. Never hardcode private business logic, credentials, or machine-specific paths inside `crates/`.
   - Keep declarative workflows in `workflows/*.graph.json` / `*.bot.json`, machine-local overrides in gitignored `registry/local.overrides.json`, and runtime artifacts/databases in gitignored `runs/`.
2. **Zero-LLM, Zero-Python Runnable Core & Static TS Studio**
   - Workspace crates: `crates/orlo-core`, `crates/orlo-server`, `crates/orlo-cli` (`orlo`), and `desktop-tauri/src-tauri` (`orlo` Tauri v2 host).
   - Keep Cargo dependencies minimal and avoid Docker or Python runtime requirements.
   - `web/` compiles into static assets under `desktop-tauri/dist/` so runtime requires zero Node.js.
   - Deterministic workflows (and graphs using `mock-acp`) must run cleanly via `orlo run <id>` without external LLM API keys.
3. **Hard L2 Human Gate & Privacy Gate**
   - Never add any MCP tool or parameter that bypasses `WAITING_HUMAN` (`L2`) approval.
   - Every payload returned to AI via `crates/orlo-core/src/mcp_stdio.rs` must pass through `RunEngine::build_ai_view()` / `PrivacyGate`.
4. **Regression Safety Net**
   - After code changes, run `cargo test --workspace` (and `npm run build` in `web/` when editing frontend files) and ensure all checks pass.
5. **Isolated Live Testing (`--test-mode`)**
   - Always pass `--test-mode` when launching `orlo serve` for automated UI/E2E tests so real `runs/runtime.db` and `registry/local.overrides.json` are never touched.
