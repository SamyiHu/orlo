# SerialKit Device Profiles

Place your local [`serialkit`](https://github.com/SamyiHu/serialkit) Orchestrator JSON profile files in this directory when enabling the optional `serialkit` plugin in `registry/local.overrides.json`.

## Recommended Setup

1. Copy `registry/local.overrides.example.json` to `registry/local.overrides.json` (gitignored).
2. Configure `tools.serialkit.uartd_bin` and set `"enabled": true`.
3. Point `UART_ORCHESTRATOR_PROFILES` to `${ORLO_ROOT}/knowledge/serialkit_profiles` so `uartd` can load your local board/device profiles without storing hardware secrets in public repositories.
