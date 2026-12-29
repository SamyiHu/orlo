<div align="center">

# Orlo

**Let multiple local AI engines work in parallel — while keeping your hands on the wheel.**

A local-first AI engineering workbench built in pure Rust + Tauri v2 — zero Docker, zero cloud relay, and your data never leaves your machine.

[![CI](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml/badge.svg)](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/SamyiHu/orlo?include_prereleases&label=Release)](https://github.com/SamyiHu/orlo/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

</div>

<p align="center">
  <img src="docs/images/en/hero-workbench.png" alt="Orlo Main Workbench" width="100%" />
</p>

---

## Why Orlo

Chat threads get scattered, ad-hoc scripts are brittle, and fully autonomous agents are hard to trust on real repositories. **Orlo** (**Or**chestrate + **Lo**cal) brings multi-engine parallel collaboration, visual DAG workflows, and hard human-in-the-loop checkpoints into one lightweight native desktop app.

- **Multi-engine orchestration, always steerable**: Connect multiple local AI CLIs and engines over the open ACP protocol. From single-thread `/swarm` fan-out and multi-repo programs to 24/7 background sentinels, every run stays observable, steerable mid-flight, and reversible.
- **Automate boldly with hard guardrails**: High-risk actions pause unconditionally at a non-bypassable **L2 Human Gate**, backed by deterministic Hooks, `orlo eval` golden-trajectory regressions, lightweight OS sandboxing, and a local Privacy Gate redaction layer.
- **Pure Rust, single-binary craft**: Powered natively by Rust, Axum, SQLite FTS5, and Tauri v2 — zero Docker, Python, or Node.js required at runtime. Ships with a zero-LLM simulator (`mock-acp`) and 4 starter examples so you can run the full loop without an API key.

---

## Orchestration & Scheduling

One unified local kernel spans four layers of engineering collaboration — from quick in-thread delegation to multi-repo coordination and event-driven sentinels:

<p align="center">
  <img src="docs/images/en/orlo-orchestration-demo.gif" alt="Orlo Multi-Engine Orchestration & Collaborative Control Demo" width="100%" />
</p>

- **In-Thread Multi-Engine Concurrency (`/swarm` & `@role`)**: Hot-plug local ACP v1 engines and dispatch parallel specialist sub-agents in a single prompt. Includes warm process pooling, mid-generation queuing or live steering (`steer`), a header sub-agent overview for instant drill-down, and a background task console for long-running commands.
- **Hybrid Parallel DAGs & `Foreach` Fan-Out**: Combine deterministic Rust audit operators, local scripts, and AI nodes inside one visual DAG. High-risk stages halt at an **L2 Human Gate** where you can preview artifacts inline, edit fields to loop back upstream, or sign off to proceed.
- **Git Worktree Isolation & Multi-Repo Programs**: Isolate write-heavy tasks in dedicated branches or Git worktrees and review changes line-by-line in a virtualized Diff pane. Coordinate multiple independent Git repositories inside a shared Program board with cross-repo review gates.
- **Event-Driven Sentinel Bots**: Trigger background runs from Cron schedules, file watchers, Git changes, or signed webhooks. A zero-token keyword prefilter runs locally first, waking read-only worktree inspections and desktop approval alerts only when matched.

---

## Interface Tour

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/en/workbench-swarm-dark.png" alt="Dark mode /swarm multi-engine collaboration and sub-agent overview" />
      <p align="center"><sub><b>Multi-Engine Swarm (Dark)</b> · <code>/swarm</code> fan-out, synthesis &amp; sub-agent overview</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/en/workbench-computer-use.png" alt="Windows native UIA Computer Use split-pane alongside Mermaid and KaTeX rendering" />
      <p align="center"><sub><b>Desktop Computer Use &amp; Engineering Reading</b> · Native UIA tree (<code>@uN</code>), safety guardrails &amp; Mermaid / KaTeX</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/en/studio-dag-canvas.png" alt="Visual parallel DAG workflow canvas with L2 rework loop" />
      <p align="center"><sub><b>Visual Parallel DAGs</b> · Deterministic audits, independent AI review &amp; L2 rework loops</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/en/governance-hooks-eval.png" alt="Deterministic Hooks guardrails and Golden Trajectory regression evaluation" />
      <p align="center"><sub><b>Hooks &amp; Golden Eval</b> · Pre-tool regex guardrails &amp; reproducible regression suites</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/en/workbench-diff-dark.png" alt="Sidebar Git diff review and worktree isolation panel" />
      <p align="center"><sub><b>Diff Review &amp; Worktrees</b> · Live repository changes, branch tracking &amp; isolated worktrees</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/en/appearance-home-layouts.png" alt="4 visual design languages and 4 home layouts" />
      <p align="center"><sub><b>4 Design Systems × 4 Home Layouts</b> · Apple HIG / Google M3 / Warm Soft / Graphite</sub></p>
    </td>
  </tr>
</table>

<details>
<summary>View Local-First System Architecture</summary>
<p align="center">
  <img src="docs/images/en/architecture.svg" alt="Orlo System Architecture" width="100%" />
</p>
</details>

---

## Feature Highlights

| Area | Capabilities | Key Highlights |
| :--- | :--- | :--- |
| **Engineering Workbench** | Mermaid diagrams · KaTeX math · `@` drag-and-drop refs · Live telemetry | Per-thread durable composer drafts, native `/compact` context compaction, calibrated decode speed (`t/s`) & Prompt Cache telemetry, virtualized Diff reviewer, and built-in ConPTY terminal |
| **Desktop & Browser Control** | Windows Computer Use (`orlo_desktop_*`) · Dual-engine Collaborative Browser (`orlo_browser_*`) | Native Win32 UIA semantic tree (`@uN` zero-screenshot targeting), zero-OCR text/log reads, single-window ROI capture & high-risk guardrails; embedded WebView2 multi-tab browser with element picking & console capture |
| **Governance & Evolution** | Hard L2 Human Gate · Deterministic Hooks · `orlo eval` · Harness² `/evolve` | `PreToolUse / PostTurn / PreMerge` policy checks, lightweight OS sandbox, Privacy Gate redaction, monotonic tool-pack narrowing, and trace-backed harness evolution proposals |
| **Shared Memory & Theming** | SQLite FTS5 bi-temporal memory · 4 design systems × Light/Dark + Wallpapers | Cross-thread, cross-engine shared engineering memory (one-click distill, active consolidation & scheduled silent extraction), `/theme` natural-language theming, Top-Layer dialogs, and live `en-US / zh-CN` i18n |
| **Open Protocols & Plugins** | **41 `orlo_*` Stdio MCP tools** · Native multi-surface plugin host | Workflows, memory, swarm board, background tasks, controlled `orlo_code_exec`, browser & desktop automation; supports split-pane, dock, floating, and full workbench surfaces (e.g. [serialkit](https://github.com/SamyiHu/serialkit), [dsh-visio](https://github.com/SamyiHu/dsh-visio)) |

---

## Quick Start (3 Minutes)

### Option 1: Download Desktop Installer (Recommended)

Grab the Windows installer (`.exe` / `.msi`) or standalone `orlo.exe` CLI from [**Releases**](https://github.com/SamyiHu/orlo/releases). It comes preloaded with **3 sample workflows, 1 sentinel bot, and `mock-acp`** — no Docker, Python, Node.js, or API keys required to try the full experience.

### Option 2: Run from Source

Requires [Rust](https://rustup.rs/) (stable) and [Node.js](https://nodejs.org/) 20+. On Windows, compiling bundled SQLite also requires [Visual Studio C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (or `stable-x86_64-pc-windows-gnu` + MinGW):

```powershell
git clone https://github.com/SamyiHu/orlo.git && cd orlo
cd web && npm ci && npm run build && cd ..
cargo run -p orlo-cli -- serve            # Launch local workbench at http://127.0.0.1:8765
```

Common CLI commands:

```powershell
orlo run pr_code_audit           # Run the zero-LLM parallel audit demo up to the L2 Human Gate
orlo eval run                    # Execute the golden-trajectory regression suite
orlo workspace use <project-dir> # Bind an external local workspace
orlo mcp                         # Start the 41-tool Stdio MCP server
```

---

## Acknowledgments & License

Orlo's architecture draws inspiration from the following open-source projects and standards, independently implemented in pure Rust for local-first engineering workflows:

- **Recursive Evolution & Memory**: [google-research/harness2](https://github.com/google-research/harness2) (Apache-2.0, [arXiv:2610.14224](https://arxiv.org/abs/2610.14224)), [Mem0](https://github.com/mem0ai/mem0), and [Graphiti](https://github.com/getzep/graphiti).
- **Protocols & Foundations**: [ACP](https://agentclientprotocol.com/), [MCP](https://modelcontextprotocol.io/), [Rust](https://www.rust-lang.org/), [Tauri](https://tauri.app/), [Axum](https://github.com/tokio-rs/axum), [SQLite](https://www.sqlite.org/), [React](https://react.dev/), and [React Flow](https://reactflow.dev/).

Licensed under the [**Apache License 2.0**](LICENSE) · [Developer Guide](docs/DEVELOPMENT.md) · [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)
