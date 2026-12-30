# multi-ai-board

A read-only, local-only progress board for **multi-agent AI work**. When an orchestrator hands `.md` directives to
several agents (Claude, Codex, Gemini, DeepSeek, local models …), the board shows on one screen (phone included)
**who has finished and who has stalled**, plus the remaining quota of each AI subscription and local GPU/RAM headroom.

Task state comes only from **documents and mark files** on disk; the server never writes to your projects.

| Light | Meaning |
|---|---|
| 🔴 waiting | directive sent, no result document yet (may carry a `working` mark) |
| 🟠 stalled? / blocked | no change for `stallMinutes` (default 90) / the agent marked `blocked` |
| 🟢 done | the expected report/review file appeared (its verdict line is shown) or a `done` mark |

When **every agent of a task is green**, a single Discord notification is sent (optional) — the user's turn to coordinate.

## Requirements

- Node.js 22.13+ (uses built-in `node:sqlite` without flags; on Node 22.5–22.12 pass `--experimental-sqlite`; tested on Node 24) — no npm dependencies
- Optional, for quota cards: `claude`, `codex`, `omp`, `agy` CLIs logged in; `nvidia-smi` for VRAM
- Optional: Python 3.10+ (+ `psutil`) for `model_console.py`; PowerShell for `Board-Mark.ps1`

## Run

```bash
cp board.example.json board.json      # then edit projects/agents
node server.mjs                       # http://127.0.0.1:8790/
node server.mjs --once                # print the current state once and exit (queries AI quotas)
node server.mjs --once --no-usage     # same, without calling any AI CLI
node server.mjs --config other.json --port 8791 --no-notify   # test instance on a free port
```

- Listens on `127.0.0.1` only. GET only (other methods → 405). Strict CSP, `nosniff`, `no-store`.
- Config lookup: `--config <file>` → `BOARD_CONFIG` → `board.json` next to `server.mjs`.
  Relative `projects[].root` and `stateDir` are resolved from the config file's folder.
- State (marks, notification log): `stateDir` (default `logs/board`) or `BOARD_STATE_DIR`.
  Usage history (SQLite): `BOARD_DATA_DIR` (default `./logs/ai-usage`).

## How tasks get on the board

1. **Automatic** (`autoScan`): `.md` files created in the last `autoScanDays` days under `<root>/<autoScan>/` named
   `<id>-<agent>.md` (agent from the `agents` list). Expected result = `<outDir>/<id>-<agent>.md` for each of `outDirs`,
   created after the directive. A shared directive `<id>-검수|시안|조사.md` lists agents in its header as
   ``**Codex** → `path/to/expected.md` ``.
2. **Manual** (`Board-Mark.ps1`), for projects without directive files:
   ```powershell
   pwsh -NoProfile -File Board-Mark.ps1 -Project example -Id T-2 -Open -Title 'Sample' -Expect 'Codex=handoff/reports/T-2-Codex.md;Gemini=handoff/reports/T-2-Gemini.md'
   ```
   - `-Expect` paths are relative to the project `root`; `..` and absolute paths are refused.
   - Secret-looking file names (`.env*`, `auth.json`, `*credential*`, `*token*.txt`, `*.pem`, `*.key`, …, plus `denyNames`) are never read.

### Marks from agents (optional)

```powershell
pwsh -NoProfile -File Board-Mark.ps1 -Project example -Id T-2 -Agent Codex -State working -Note 'half done'
pwsh -NoProfile -File Board-Mark.ps1 -Project example -Id T-2 -Agent Codex -State blocked -Note 'needs a decision'
pwsh -NoProfile -File Board-Mark.ps1 -Project example -Id T-2 -Agent Codex -State done
pwsh -NoProfile -File Board-Mark.ps1 -Project example -Id T-2 -Close
```

Marks are stored as `<stateDir>/tasks/<project>__<id>.json`. Notes are limited to 200 chars; secret-looking values are refused.

## AI usage cards

Queried at start and every `usageMinutes` (default 15). Values older than 30 minutes are flagged as stale.
Only fixed messages and numbers are kept — raw CLI output (and e-mail addresses in it) never reaches the page or logs.

| Card | How |
|---|---|
| Claude | `claude -p /usage` with hooks disabled; accepted only if it reports 0 turns and 0 cost |
| ChatGPT (Codex) | Codex CLI `app-server` → `account/rateLimits/read` |
| OpenCode Go | `omp usage --provider opencode-go --json --redact --no-extensions` |
| Local model | `GET /health` on the ports in `BOARD_LOCAL_MODELS`, plus free VRAM (`nvidia-smi`) / RAM vs `BOARD_LOCAL_VRAM_GB` (12) / `BOARD_LOCAL_RAM_GB` (40) |
| Gemini (Antigravity) | `agy usage --json` (0 turns / 0 tokens required) |

`handoffPct` (default 90): when a service's highest window reaches it, a banner suggests the next service in the order
Claude → Codex → DeepSeek → Gemini → local model. `usageAlertPct` (default `null` = off) sends one Discord alert per window.

### Local model registry

`BOARD_LOCAL_MODELS` defines the local OpenAI-compatible servers shown in the live meter and history, e.g.
`8080=my-model:My model,8081=other-model` or JSON `[{"port":8080,"id":"my-model","label":"My model"}]`
(default: `local-model-a` on 8080, `local-model-b` on 8081). The live meter reads `GET /board/live` from each port;
`model_console.py` is an optional Python handler mixin that a local model server can use to expose that endpoint
(numbers only) and guard its own loopback console.

### Usage history (`/usage`)

Pipe an agent CLI's JSON output through `meter.mjs` to record token counts only (the output passes through unchanged):

```bash
claude -p "task" --output-format json | node meter.mjs claude
codex exec --json "task" | node meter.mjs codex
omp -p --mode json "task" | node meter.mjs omp
agy -p "task" --output-format json | node meter.mjs agy
```

## Discord notifications

The webhook URL is a **secret** — keep it out of files and chats. Set it as an environment variable
(`BOARD_WEBHOOK_URL` or `DISCORD_WEBHOOK_URL`, see `webhookEnv`), or point `webhookFile` at a file path.
Only `https://discord.com/api/webhooks/…` URLs are used, and the URL is never logged. Test: `node server.mjs --test-notify`.

## Viewing from a phone

Put the board behind an authenticated reverse proxy (it serves relative URLs, so a `/board/` prefix works), e.g. Caddy:

```
handle_path /board* {
	reverse_proxy 127.0.0.1:8790
}
```

Place it **inside** your authentication block and verify an unauthenticated request returns 401. The usage history
and live meter APIs refuse proxied requests by design.

## Tests

```bash
node --test usage.test.mjs live.test.mjs history.test.mjs
python -m pytest test_model_console.py
node server.mjs --once --no-usage --config board.example.json
```

## Limits

- It only sees whether result documents exist, not what an agent is doing (hence `working` / `blocked` marks).
- Deleting and recreating a directive resets its start time (file creation time).
- Day boundaries in the history view use UTC+9.

## 한국어 요약

여러 AI 에이전트에게 .md 지시서를 보낸 뒤 **누가 끝났고 누가 멈췄는지**를 한 화면에서 보는 읽기 전용 로컬 진행판입니다. 결과 문서가 생기면 초록불, 오래 변화가 없으면 주황불이 켜지고, 모두 끝나면 디스코드로 한 번 알립니다(선택). Claude·Codex·OpenCode Go·Antigravity 사용 한도와 로컬 모델 VRAM·RAM 여유도 같이 보여 줍니다. `board.example.json` 을 `board.json` 으로 복사해 시작하세요.

## Acknowledgements

Per the source comments in `usage.mjs`, the Claude usage-line / reset-time format and the Codex app-server
rate-limit request order were modelled on Bloom (MIT License) `ClaudeUsage.cs` / `CodexUsage.cs`.

## License

MIT — see [LICENSE](LICENSE). Product names (Claude, Codex, Gemini, Antigravity, DeepSeek, OpenCode, Discord) belong to their owners; this project is not affiliated with them.
