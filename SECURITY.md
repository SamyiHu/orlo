# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Orlo** (such as path traversal / workspace confinement bypass, L2 human gate bypass, Privacy Gate redaction leak, webhook secret bypass, or auth token exposure):

- Please **do not** open a public issue with exploit details.
- Report it privately via GitHub Security Advisories on this repository, or contact the maintainer directly.

## Security Boundaries by Design

- **Loopback & Token Auth**: In-process HTTP/SSE endpoints require Bearer token authentication and refuse non-loopback binds without an explicit token.
- **Hard L2 Human Gate**: `WAITING_HUMAN` checkpoints cannot be approved via MCP tools or non-human actors.
- **Workspace Confinement**: External project workflows operate read-only unless explicitly authorized on both graph and host configuration, and system-sensitive files (`runtime.db*`, `local.overrides.json`, `.env*`) are unconditionally denied.
- **Webhook Fail-Closed**: Bots with `webhook` triggers reject requests with `401 Unauthorized` unless a valid `webhook_secret` is configured and verified in constant time.
