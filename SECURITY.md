# Security Policy

## Reporting a vulnerability

Please report security issues **privately** through GitHub's "Report a vulnerability" (Security Advisories) on this
repository. Do not open a public issue for security problems, and never include real API keys, tokens, or personal data
in a report — use placeholders. We aim to acknowledge reports within 7 days.

## Supported versions

Only the latest commit on the default branch is supported.

## Security boundaries

- **Local only, read only.** The server binds to `127.0.0.1`, answers GET only, and sends strict CSP / `nosniff` / `no-store` headers. Usage-history and live-meter APIs reject proxied or cross-site requests.
- **No secrets in state.** Raw CLI output is parsed in memory; only fixed messages and numbers reach the page, logs, or SQLite. E-mail addresses are redacted.
- **Secret files are never opened** when reading verdict lines (`.env*`, `auth.json`, `*credential*`, `*token*.txt`, `*.pem`, `*.key`, `.ssh`/`.gnupg`/`.aws` folders, plus your `denyNames`). Expected paths must stay inside the project root.
- **Discord webhook** comes from an environment variable or a file path you configure, is validated against `https://discord.com/api/webhooks/…`, and is never logged. Keep `board.json` out of git (it is in `.gitignore`).
- Exposing the board beyond localhost requires your own authenticated reverse proxy.

## Out of scope

- Secrets that you commit to your own fork or configuration.
- Behaviour of third-party CLIs and services this project calls (report those to their vendors).
