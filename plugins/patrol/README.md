# @aisaaskit/plugin-patrol

**Autonomous L1–L4 Closed-Loop Patrol Runner & PR-Repair Daemon for [AISaaS Kit](https://aisaaskit.app).**

Run your own Coding Agent CLI (**Claude Code**, **OpenAI Codex CLI**, or **Antigravity CLI**) on your Mac, Linux VPS, or CI runner to pick up bug & QA tickets from AISaaS Console, isolate fixes in ephemeral git worktrees, verify deterministically, and open clean GitHub Pull Requests — **at `0` Console credits (MIT Open Core BYO Runner)**.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **Pricing & Optional Console Cloud**: [https://aisaaskit.app/pricing](https://aisaaskit.app/pricing)
- **GitHub**: [github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

---

## 5-Minute Quick Start (Zero → First Autonomous A2 PR)

### Prerequisites

- **Node.js `>= 20.0.0`** (CLI & commands; local Patrol daemon SQLite state store uses built-in `node:sqlite` on Node.js `>= 22.5.0`)
- **`git`**
- At least one authenticated Coding Agent CLI on `PATH`:
  - **Claude Code**: `npm install -g @anthropic-ai/claude-code && claude`
  - **OpenAI Codex CLI**: `npm install -g @openai/codex && codex`

### Step 1: Install CLI & Patrol Plugin

```bash
npm install -g aisaaskit
aisaaskit plugin install patrol
```

> Or install directly: `npm install -g @aisaaskit/cli @aisaaskit/plugin-patrol`

### Step 2: Authenticate with AISaaS Console

```bash
aisaaskit login
# Headless VPS / SSH:
aisaaskit login --no-browser
```

Connect your repository in **AISaaS Console → Project → GitHub** (install the AISaaS GitHub App) so Patrol can clone ephemerally and open PRs with short-lived installation tokens — **no local repo clone or `apps.json` required**.

### Step 3: Run the 2-Minute Setup Wizard (`patrol init`)

```bash
aisaaskit patrol init
```

Non-interactive (CI / VPS):

```bash
aisaaskit patrol init --yes --harness claude --autonomy A2 --json
```

`patrol init` automatically:
1. Probes `claude`, `codex`, `agy`, `git`, `node`, `pnpm`, and `gh` on your `PATH` (printing one-line install hints for anything missing).
2. Writes a clean, portable **`~/.config/aisaas/agents.yaml`** with safe **`A2` autonomy** (auto-fix + GitHub PR only; never auto-deploys to production).
3. Verifies your AISaaS Console connection & checks pending dispatchable tickets.
4. Prints copy-pasteable `daemon`, `systemd`, and `Docker` commands.

### Step 4: Run Your First Ticket (One-Shot Tick → Continuous Daemon)

Test a single poll-and-dispatch tick first:

```bash
aisaaskit patrol daemon \
  --env production \
  --once \
  --config ~/.config/aisaas/agents.yaml \
  --executor claude \
  --autonomy A2 \
  --delivery-mode pull_request \
  --json
```

Once verified, start the continuous pull daemon:

```bash
aisaaskit patrol daemon \
  --env production \
  --config ~/.config/aisaas/agents.yaml \
  --executor claude \
  --autonomy A2 \
  --delivery-mode pull_request \
  --interval 60
```

When a dispatchable bug/QA ticket arrives, Patrol claims it idempotently, acquires a cloud fencing lock, clones the repo into an isolated worktree, runs your Coding Agent CLI inside a credential-stripped sandbox, executes host verification tests, pushes a `aisaas/tk-<id>` branch, opens a GitHub PR, and posts a structured HandoffPacket back to Console.

---

## Pro vs. Studio Fleet Comparison

The `@aisaaskit/plugin-patrol` runner itself is **MIT open-source (`0 cr` BYO compute)** — you bring your own Claude Code / Codex CLI subscription or API key and run on your own hardware.

| Capability | **Pro Indie** (`$29/mo`, `0 cr` BYO Runner) | **Studio Fleet** (`$99/mo`, `0 cr` BYO Runner) |
| --- | --- | --- |
| **Runner Topology** | **1 BYO Runner** (Mac / VPS / Docker) | **Multi-node runner cluster** across hosts & regions |
| **Autonomy Ceiling** | **`A2`** — Autonomous bug repair & GitHub PR delivery (human reviews & merges) | **`A2` + `A3`** — Controlled deploy with Host-2PC signed approval & canary locks |
| **Model Failover & Cross-Family Verification** | Single coding harness (`claude` or `codex`) | Multi-model pool (e.g. Claude repairer + Codex independent verifier) with automatic quota cooldown failover |
| **Console Credits for Patrol Execution** | **`0 cr`** (BYO runner & LLM quota) | **`0 cr`** (BYO runner & LLM quota; `1,200 cr/mo` included for Console managed GEO/keyword/eval tasks) |
| **Multi-Site Concurrency** | Single project or workspace queue | Parallel cross-project execution with per-project & daily USD circuit breakers |

---

## Security & Isolation Model

Patrol is designed **fail-closed** so untrusted ticket text or repository files cannot exfiltrate host credentials or make unapproved production changes:

1. **Isolated Ephemeral `HOME` Per Subprocess**:
   - Every Coding Agent CLI invocation runs with a fresh temporary `HOME`, `XDG_CONFIG_HOME`, `AISAAS_CONFIG_DIR`, empty `GIT_CONFIG_GLOBAL`, and empty `NETRC`.
   - Only the minimal whitelisted login file for the active harness (`~/.claude/...` or `~/.codex/...`) is copied into the temp `HOME` (`0600`). Host `.ssh`, `.npmrc`, `.wrangler`, `.config/gh`, `.config/aisaas`, `.git-credentials`, and conversation histories are **never** mounted or copied.
2. **Host Credential Stripping**:
   - All cloud, payment, database, npm, GitHub, and AI API secret environment variables (`CLOUDFLARE_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `STRIPE_*`, `AWS_*`, `NPM_TOKEN`, `AISAAS_*_TOKEN`, etc.) are stripped before spawning the agent subprocess.
   - `AISAAS_BLOCK_CRED_EXEC=1` and `GIT_TERMINAL_PROMPT=0` are enforced unconditionally.
3. **GitHub App Fail-Closed Delivery (`403` Stop)**:
   - In `pull_request` mode, Patrol requests a short-lived, repo-scoped GitHub App installation token from AISaaS Console and passes it strictly via an ephemeral `0700` `GIT_ASKPASS` script (never written to `.git/config`, CLI args, or logs; all token patterns are scrubbed from logs and PR bodies).
   - If Console returns **`403`** (repo unauthorized / workspace mismatch), Patrol **fails closed immediately** and never falls back to host `gh` / SSH credentials. Host `gh` fallback is disabled by default and only reachable if explicitly opted in (`AISAAS_PATROL_ALLOW_HOST_GH_FALLBACK=1`) when Console reports `503 github_app_not_configured`.
4. **Prompt Injection & Protection-Zone Guardrails**:
   - External ticket titles, summaries, payloads, and Wiki excerpts are wrapped in `<untrusted_external_data>` tags with explicit passive-data framing.
   - In multi-tenant ephemeral clones, repository `CLAUDE.md` / `AGENTS.md` / `.aisaas/playbook.md` files are ignored as privileged instructions.
   - Sensitive paths (billing, auth middleware, DB migrations, secrets, CI workflows) and `A4` actions (pricing changes, destructive DB drops, DNS changes) are permanently gated for human review.

---

## Complete `agents.yaml` Example

Generated by `aisaaskit patrol init` at `~/.config/aisaas/agents.yaml`:

```yaml
# Single-node BYO Runner (Pro Indie — A2 PR-only, 0 cr)
runner_id: patrol-my-vps
host: my-vps
runtime: workspace-cli
worktree_root: /var/tmp
max_parallel: 2
default_autonomy: A2
default_executor: claude
delivery_mode: pull_request

defaults:
  executor: claude
  model: claude-sonnet-4-6
  effort: medium

model_profiles:
  claude-sonnet:
    provider: anthropic
    model_family: claude
    model_version: claude-sonnet-4-6
    reasoning_tier: strong
    modalities: [text]
    supports_tools: true
    price_per_1m_in: 0
    price_per_1m_out: 0

  # Studio Fleet: add a second vendor family for cross-model verification & failover
  # codex-default:
  #   provider: openai
  #   model_family: openai
  #   model_version: gpt-5-codex
  #   reasoning_tier: strong
  #   modalities: [text]
  #   supports_tools: true
  #   price_per_1m_in: 0
  #   price_per_1m_out: 0

quota_groups:
  qg-patrol-my-vps:
    max_parallel: 2
    budget_usd: 15

instances:
  - agent_id: claude-worker-1
    runtime: workspace-cli
    model_profile_id: claude-sonnet
    roles:
      - inspector
      - diagnostician
      - repairer
      - validator
    quota_group_id: qg-patrol-my-vps
    slots: 1
    credential_ref: env:CLAUDE_CLI_AUTH
    tags:
      - binary:claude
      - family:claude
      - autonomy:A2
    allowed_envs:
      - local
      - sandbox
      - production

  # Studio Fleet: uncomment to add an independent verifier instance
  # - agent_id: codex-verifier-1
  #   runtime: workspace-cli
  #   model_profile_id: codex-default
  #   roles:
  #     - validator
  #     - reviewer
  #   quota_group_id: qg-patrol-my-vps
  #   slots: 1
  #   credential_ref: env:CODEX_CLI_AUTH
  #   tags:
  #     - binary:codex
  #     - family:openai
  #   allowed_envs:
  #     - sandbox
  #     - production
```

---

## Background Hosting Templates

### 1. Linux `systemd` User Service (Recommended for VPS)

Save as `~/.config/systemd/user/aisaaskit-patrol.service`:

```ini
[Unit]
Description=AISaaS Kit Autonomous Patrol Runner
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/env aisaaskit patrol daemon --env production --config %h/.config/aisaas/agents.yaml --executor claude --autonomy A2 --delivery-mode pull_request --interval 60
Restart=on-failure
RestartSec=15
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
```

Enable and monitor:

```bash
systemctl --user daemon-reload
systemctl --user enable --now aisaaskit-patrol
journalctl --user -u aisaaskit-patrol -f
```

### 2. Docker Compose

Create `docker-compose.patrol.yml`:

```yaml
services:
  patrol-runner:
    image: node:22-bookworm-slim
    restart: unless-stopped
    environment:
      HOME: /home/runner
      AISAAS_CONSOLE_URL: ${AISAAS_CONSOLE_URL:-https://console.aisaaskit.app}
      AISAAS_CONSOLE_TOKEN: ${AISAAS_CONSOLE_TOKEN:?Set AISAAS_CONSOLE_TOKEN}
      AISAAS_WORKSPACE: ${AISAAS_WORKSPACE:-}
    volumes:
      - ${HOME}/.config/aisaas:/home/runner/.config/aisaas
      # Mount ONLY the coding CLI auth directory you use (read-only):
      - ${HOME}/.claude:/home/runner/.claude:ro
    command:
      - sh
      - -lc
      - |
        apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
        npm install -g aisaaskit @aisaaskit/plugin-patrol @anthropic-ai/claude-code
        aisaaskit patrol daemon --env production --config /home/runner/.config/aisaas/agents.yaml --executor claude --autonomy A2 --delivery-mode pull_request --interval 60
```

Run with:

```bash
AISAAS_CONSOLE_TOKEN="your-scoped-token" docker compose -f docker-compose.patrol.yml up -d
```

### 3. macOS / Foreground Testing

Run directly in a terminal or `tmux` session (graceful `Ctrl+C` drains in-flight locks before exiting):

```bash
aisaaskit patrol daemon --env sandbox --config ~/.config/aisaas/agents.yaml --executor auto --autonomy A2 --interval 60
```

---

## Key CLI Commands

All commands work under both `aisaaskit patrol ...` and `aisaaskit ops patrol ...`:

| Command | Purpose |
| --- | --- |
| `aisaaskit patrol init` | Interactive 2-minute setup wizard (supports `--yes`, `--harness`, `--autonomy`, `--config`, `--dry-run`, `--skip-ping`, `--json`) |
| `aisaaskit patrol daemon --env production --config ~/.config/aisaas/agents.yaml --executor auto --autonomy A2 --interval 60` | Run the continuous pull-and-repair daemon (add `--once` for a single tick) |
| `aisaaskit patrol status --env production --json` | Inspect active runs, DAG step outcomes, and locks |
| `aisaaskit patrol agent list --json` | View registered worker pool, model families, and live leases |
| `aisaaskit patrol agent probe --json` | Probe local worker binary/credential readiness |
| `aisaaskit patrol loops --summary --json` | Summarize recent LoopLogs and costs |

---

## Troubleshooting

| Symptom | Root Cause | Fix |
| --- | --- | --- |
| `Dashboard URL not configured` or `401 Unauthorized` | CLI is not logged in or token expired | Run `aisaaskit login` (or `aisaaskit login --no-browser` on SSH), then re-run `aisaaskit patrol init --yes` to verify connectivity. |
| `OPS_PLUGIN_NOT_INSTALLED` when running `aisaaskit patrol ...` | `@aisaaskit/plugin-patrol` not installed alongside CLI | Run `aisaaskit plugin install patrol` (or `npm install -g @aisaaskit/plugin-patrol`). |
| `No supported coding agent CLI found on PATH` | Neither `claude`, `codex`, nor `agy` is installed/executable | Install `npm i -g @anthropic-ai/claude-code` or `npm i -g @openai/codex`, sign in once, and verify with `which claude`. |
| `missing_local_repo` on a `scoped_repair` ticket | Project has neither a Console-linked GitHub repo nor a local clone | **Recommended**: connect the GitHub repo in Console (enables automatic GitHub App clone + PR). **Alternative**: clone locally and run `aisaaskit project link <project-id>` inside the repo directory. |
| GitHub App `403` during PR delivery | AISaaS GitHub App is not installed or lacks access to that repo | Open AISaaS Console → Project Settings → GitHub App and grant repository access (`contents: write`, `pull_requests: write`). Patrol intentionally fails closed on `403`. |
| Daemon exits with `HOST_CLI_VERSION_BLOCKED` | Installed `aisaaskit` CLI is below your workspace's minimum SDK policy version | Run `npm install -g aisaaskit@latest @aisaaskit/plugin-patrol@latest` and restart the daemon. |
| Worktree creation fails on small `/tmp` tmpfs (Linux) | `/tmp` is low on space | Patrol defaults to `/var/tmp` when writable (falling back to `os.tmpdir()`). Set `TMPDIR=/var/tmp` or update `worktree_root` in `agents.yaml`. |
| Need to pause an agent without killing the daemon | Planned maintenance or model quota hit | Run `aisaaskit patrol agent drain <agent-id>` and later `aisaaskit patrol agent enable <agent-id>`. |

---

## License

MIT
