# Contributing to Orlo

Thank you for your interest in contributing to **Orlo**!

For a complete breakdown of the pure-Rust crates, frontend design system, extension points (`builtin_op`, ACP providers, plugins), and security invariants, read the **[Developer & Architecture Guide](docs/DEVELOPMENT.md)** first.

## Development Workflow

1. Fork the repository and create a feature branch from `main`.
2. Install frontend dependencies once:
   ```bash
   cd web && npm ci && cd ..
   ```
3. Run quality gates before opening a Pull Request:
   - Frontend typecheck & build:
     ```bash
     cd web && npm run build
     ```
   - Rust workspace tests:
     ```bash
     cargo test --workspace
     ```
   - On Windows, you can run both + CSS token hygiene checks via:
     ```powershell
     .\scripts\check.ps1
     ```

## Core Principles

- **Local-First & Minimal Dependencies**: Keep `orlo-core` self-contained in pure Rust without introducing Docker or external daemon requirements.
- **Hard L2 Safety Boundary**: Never bypass `WAITING_HUMAN` approval gates via automated endpoints or MCP tools.
- **Privacy by Default**: Never commit machine-local overrides (`registry/local.overrides.json`), API keys, or runtime data (`runs/`).

## License

By contributing to Orlo, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
