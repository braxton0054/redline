# Redline

Self-hosted, single-user web UI for **OpenCode** and **Google Antigravity CLI (`agy`)** running inside an isolated Docker sandbox on your VPS.

## Architecture

- **redline-proxy** (`caddy:2-alpine`): automatic HTTPS via Let's Encrypt, SSE buffering disabled (`flush_interval -1`). The only container with public ports (`80`, `443`).
- **redline-app** (Node.js 22 + Express + React 19 + Vite + Tailwind v4): password login with rate limiting and a host-only `HttpOnly` session cookie, encrypted provider API keys (`AES-256-GCM`), saved chat history (scoped by project and agent), project management, and internal proxy to the sandbox.
- **redline-sandbox** (Node.js 22 + `opencode serve`, `agy`, `git`, `gh`, Python 3 PTY wrapper): non-root user (`1000:1000`), CPU/memory/PID limits, no public ports, no Docker socket. Internal API protected by `X-Sandbox-Secret`. `opencode serve` runs on `127.0.0.1:4096` protected by `OPENCODE_SERVER_PASSWORD`.

Persistent Docker volumes:
- `caddy_data`, `caddy_config`: TLS certificates and Caddy state
- `redline_app_data` (`/data`): password hash, sessions, encrypted provider API keys, default model, and chat history
- `redline_workspace` (`/workspace`): one folder per project
- `redline_opencode_config` (`/home/node/.config/opencode`): OpenCode configuration
- `redline_opencode_data` (`/home/node/.local/share/opencode`): OpenCode auth & state
- `redline_opencode_state` (`/home/node/.local/state/opencode`): OpenCode runtime state
- `redline_agy_config` (`/home/node/.gemini`): Antigravity CLI (`agy`) config, headless permissions (`settings.json`), and login credentials when stored on disk
- `redline_gh_config` (`/home/node/.config/gh`): GitHub CLI (`gh`) authentication state and git credential helper configuration

## Deploy on a Fresh VPS

### 1. DNS and Firewall
Point an `A` (and optional `AAAA`) record for your domain (e.g. `redline.yourdomain.com`) to your VPS public IP. Allow SSH, HTTP, and HTTPS only:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw enable
```

### 2. Install Docker Engine and Compose Plugin
On Ubuntu/Debian:

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
newgrp docker
docker compose version
```

### 3. Configure `.env`
Copy `.env.example` to `.env` and populate required values (never commit `.env`):

```bash
cp .env.example .env
chmod 600 .env
```

Generate three separate secrets:

```bash
openssl rand -hex 32   # -> SANDBOX_SECRET
openssl rand -hex 32   # -> OPENCODE_SERVER_PASSWORD
openssl rand -hex 32   # -> SETTINGS_ENCRYPTION_KEY
```

Set at minimum in `.env`:
- `REDLINE_DOMAIN=redline.yourdomain.com`
- `ACME_EMAIL=you@yourdomain.com`
- `SANDBOX_SECRET=<generated>`
- `OPENCODE_SERVER_PASSWORD=<generated>`
- `SETTINGS_ENCRYPTION_KEY=<generated>`

Optional Phase 2 & 4 settings in `.env`:
- `INSTALL_AGY=true` (set to `false` to skip installing `agy` during image build)
- `AGY_TIMEOUT_SECONDS=300` (timeout for each headless `agy -p` PTY run)
- `GH_TOKEN=` (optional fine-grained GitHub PAT scoped to **Only select repositories**; recommended by GitHub CLI docs over broad classic OAuth `repo` access)

### 4. Build and Start

```bash
docker compose build
docker compose up -d
docker compose ps
```

Check logs if needed:

```bash
docker compose logs -f redline-proxy redline-app redline-sandbox
```

## Phase 1 Verification Checklist

1. **HTTPS loads**: Visit `https://<REDLINE_DOMAIN>` and verify valid TLS. Run `docker compose ps` and confirm only `redline-proxy` publishes ports `80`/`443`.
2. **Wrong password fails & cookie is hardened**:
   - Create your admin password on first visit (10+ characters).
   - Sign out and try a wrong password — verify HTTP `401` and rate limiting after repeated failures.
   - Sign in and inspect the `Set-Cookie` header / browser DevTools cookie store for `redline_session`: `HttpOnly`, `Secure`, no `Domain` attribute (host-only).
3. **Add model provider API key**: Open **Settings**, add your API key (e.g. `anthropic`, `openai`, or `google`), and optionally set a default model `providerID` and `modelID`. Verify only a masked hint (`••••xxxx`) is shown.
4. **Verify sandbox tools and `/doc` API spec**: Open **Sandbox** and confirm `opencode`, `agy`, `git`, `gh`, `node`, `python3` report `Installed`, `opencode serve` reports `Running`, and `/doc` shows `Reachable`.
5. **Create & open a project**: Open **Projects**, create a folder (e.g. `hello-redline`), and click **Open** (lands in **Chat** with that project selected).
6. **Stream a reply & create a file**: In **Chat**, select **OpenCode** and ask: `Create a file named hello.txt containing "hello from redline".` Verify the reply streams live, tool activity appears, **Stop** cancels an active run if clicked, and **Project files** shows `hello.txt`.
7. **Persistence across restart**:
   ```bash
   docker compose down
   docker compose up -d
   ```
   Sign back in and verify your saved **Chat** history, masked provider API key, and `hello-redline/hello.txt` still exist.

## Phase 2 Verification Checklist (Google Antigravity CLI)

1. **Inspect `agy` flags and PTY wrapper**: Open **Sandbox** and check the `Google Antigravity CLI (agy) checks` section, or run from the VPS:
   ```bash
   docker compose exec redline-sandbox python3 /opt/redline-sandbox/pty_run.py --timeout 60 -- agy --help
   docker compose exec redline-sandbox ls -la /home/node/.gemini
   ```
2. **Google sign-in works**: Open **Settings**, click **Connect Google**, open the displayed `https://` URL, sign in, paste the returned authorization code into the box, and click **Submit code**. Confirm status changes to **Signed in**.
3. **Permissions scoped to `/workspace`**: Still in **Settings**, verify **Headless permissions** is set to allow reads/writes in `/workspace/`. Shell commands are denied by default; check **Allow shell commands inside /workspace** and save only when you want `agy` to execute commands.
4. **Multi-turn memory**: In **Chat**, switch the agent picker to **Antigravity**, select a project, and send a message containing a fact (e.g. `Remember that the port number I want is 8089.`). Send a follow-up asking what port you chose. Verify the **Conversation ID** stays the same and the second reply remembers the first.
5. **Create and run a file**: With shell commands enabled for `/workspace`, ask Antigravity to create `check.py` printing a short message and run it with `python3 check.py`. Verify the streamed reply includes tool execution output and `check.py` appears in **Project files**.
6. **Still signed in after restart**:
   ```bash
   docker compose down
   docker compose up -d
   ```
   Open **Settings** and verify Antigravity remains **Signed in** (and check which credential files are listed under `/home/node/.gemini`). If `agy` reports signed out because no system keyring is available, see **Known Limits** below.
7. **Log out works**: In **Settings**, click **Log out**, confirm in the dialog, and verify status changes to **Not signed in**.

## Phase 3 Verification Checklist (Projects, Dev Servers & Isolated Preview)

1. **DNS and `.env`**: Point an `A` (and optional `AAAA`) record for `PREVIEW_DOMAIN` (e.g. `preview.yourdomain.com`) to your VPS IP, set `PREVIEW_DOMAIN=preview.yourdomain.com` in `.env`, and run `docker compose up -d`.
2. **No dev server port open on the VPS IP**: Start a Vite app from **Projects**, then run `docker compose ps` and `ss -tulpn` (or `nmap -p 5173 <VPS_IP>` from outside). Confirm only ports `80`/`443` on `redline-proxy` are public; dev servers bind to `0.0.0.0` inside `redline-sandbox` only.
3. **Vite app previews on Desktop and Phone**: Open **Preview**, verify the app loads inside the **Desktop** frame and toggles cleanly to the **Phone** (390px) viewport. Also test **Open tab** on your phone browser over HTTPS.
4. **Hot reload (WebSocket HMR) works**: Edit a visible string in the Vite project via **Chat** (or inside the sandbox) while **Preview** is open. Confirm the preview updates live via WebSocket without a manual refresh.
5. **Preview is blocked when logged out**: Open `https://<PREVIEW_DOMAIN>` in an incognito window (or after clicking **Lock preview** / signing out of Redline). Confirm HTTP `401` (`Preview locked`).
6. **Cookie & API isolation**: Inside the previewed app's browser console, check `document.cookie` (no `redline_session`) and try `fetch('https://<REDLINE_DOMAIN>/api/projects', { credentials: 'include' })` — confirm it is rejected (`403 FORBIDDEN_ORIGIN` / blocked by browser CORS with no `Access-Control-Allow-Origin` header).
7. **Logs, stop, and delete confirmation**: Open **Projects → Logs** to verify stdout/stderr streaming and custom command override, stop the server from **Running dev servers**, and confirm deleting a project requires typing its folder name and stops any running dev server first.

## Phase 4 Verification Checklist (GitHub, Worktrees & Cross-Agent Review)

1. **Connect GitHub**: Open **Settings → GitHub CLI (`gh`)** and click **Connect GitHub** to start the device flow (`gh auth login --hostname github.com --git-protocol https --scopes repo`). Open `https://github.com/login/device`, enter the displayed one-time code, and confirm status updates to **Connected**. Alternatively, restrict access to selected repos by creating a fine-grained PAT (**Only select repositories**, `Contents: Read and write`, optional `Pull requests: Read and write`) and setting `GH_TOKEN` in `.env` (or pasting it into **Or connect with a fine-grained token**).
2. **Clone a private repo**: Open **Git**, click **Clone repo**, enter `owner/private-repo` (or full `https://` URL), and confirm it clones into `/workspace/<folder>` without prompting for a password.
3. **Both agents commit on separate branches**: Once the repo has at least one commit, send a task in **Chat** using **OpenCode** (automatically routed to `/workspace/.redline-worktrees/<project>/opencode` on branch `agent/opencode`) and a task using **Antigravity** (routed to `/workspace/.redline-worktrees/<project>/agy` on branch `agent/agy`). In **Git**, select each worktree and commit its changes on its own branch.
4. **Cross-agent review works**: In **Git → Worktrees**, click **Review (Antigravity)** on `agent/opencode` (or **Review (OpenCode)** on `agent/agy`). Confirm commentary streams without modifying files (`git status` stays clean).
5. **Push appears on GitHub**: Select the `main` or agent worktree in **Git** and click **Push**. Confirm the branch and commit appear on GitHub.
6. **Merge conflict & abort**: Create conflicting edits to the same line on `main` and an agent branch, commit both, click **Merge**, verify the conflict alert banner lists the conflicted file(s), then click **Abort merge** and confirm the working tree returns to clean state.
7. **Log out**: In **Settings**, click **Log out** under GitHub CLI (when not using `GH_TOKEN` from `.env`) and verify status returns to disconnected.

## Phase 5 Verification Checklist (Settings, Skills, Plugins & Config Validation)

Official separated agent directories (never mixed):
- **OpenCode**: `~/.config/opencode/opencode.json`, `AGENTS.md`, `skills/<id>/SKILL.md`, `plugins/`, `.redline-backups/`
- **Antigravity (`agy`)**: `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/GEMINI.md`, `~/.gemini/config/skills/<id>/SKILL.md`, `~/.gemini/config/plugins/<id>/plugin.json`, `~/.gemini/.redline-backups/`

Tests:
1. **Default agent & model per agent**: In **Settings**, switch **Default agent** to **Antigravity**, set separate model overrides for **OpenCode** and **Antigravity**, and confirm **Chat** opens with the saved default agent.
2. **Add a skill and the agent uses it**: Open **Skills**, pick either the **OpenCode** or **Antigravity** tab, click **Add skill**, save a `SKILL.md` with YAML `name` and `description` containing a distinct rule (e.g. ending replies with a specific marker). Start a chat with that agent and confirm it follows the skill.
3. **Remove the skill**: In **Skills**, click **Remove** on the skill, confirm deletion, verify it disappears from the list (a backup copy is kept in `.redline-backups/`), and confirm a new chat no longer applies it.
4. **Bad config is rejected**: In **Skills → Config file**, enter invalid JSON (or an invalid `permission` value / `mode`) and click **Validate & save config**. Confirm HTTP `400` validation error is shown and the existing file is unchanged.
5. **Valid edit creates a backup**: Make a valid edit (or change **OpenCode permissions** / **Global agent instructions**), save, and confirm a timestamped `.bak` entry appears under **Automatic backups** with a working **Restore** button.
6. **Plugin code-execution warning**: Click **Add plugin** and confirm **Install plugin** stays disabled until you acknowledge the code-execution warning checkbox.
7. **Resource usage**: Open **Settings → Resource usage** and confirm CPU cores/load, memory (container/limit), `/workspace` disk usage, and uptime load from `redline-sandbox`.
8. **Settings survive restart**: Run `docker compose down && docker compose up -d`, sign back in, and verify default agent, per-agent models, masked API keys, instructions, permissions, and skills persist.

## Phase 6 Verification Checklist (Group Discussions)

Tests:
1. **Stops at the turn limit**: Open **Chat**, switch the agent picker to **Group**, turn **Moderator mode** off, set **Turn limit** to `2` (default is `6`, server-enforced hard maximum is `20`), enter a topic, and click **Start discussion**. Confirm OpenCode replies on Turn 1, Antigravity replies on Turn 2 receiving Turn 1's message, and the discussion stops automatically with status **Completed** (`Turn 2 / 2`).
2. **Stop button works**: Start a discussion with a higher turn limit (e.g. `6`) and click **Stop** mid-turn. Confirm the active agent turn aborts, the discussion status changes to **Stopped**, and no further turns start automatically.
3. **Moderator pause works**: Start a discussion with **Moderator mode** checked and **Turn limit** `4` or `6`. After Turn 2 (one full round), confirm the discussion pauses with status **Paused for moderator**, enter a steering message, click **Send & continue**, and verify both agents receive your moderator message in subsequent turns.
4. **Logged-out agent gives a clear error**: Sign out of Antigravity in **Settings → Google Antigravity → Log out** (or remove your OpenCode provider key) and start a Group discussion. Confirm the run halts immediately on the failing agent's turn and displays a clear error explaining which agent failed and directing you to **Settings**.
5. **Read-only by default & isolated worktrees**: Leave **Allow file editing in separate worktrees** unchecked and verify no files change in `/workspace/<project>`. When checked on a non-git project (or repo without commits), verify the request is rejected with a clear message so agents never edit the same directory. On a git repo with at least one commit, verify OpenCode runs on `agent/opencode` and Antigravity runs on `agent/agy`.

## Phase 7 Verification Checklist (Gemini Live Voice Mode)

Requires `GEMINI_API_KEY` set in `.env` on the server (passed to `redline-app` in `docker-compose.yml`). A saved `google` or `gemini` provider key in **Settings** is also supported as a server-side fallback.

Tests:
1. **Works on phone and laptop**: Open **Chat** over HTTPS on both a laptop and a phone, select a project, click **Voice**, grant microphone permission, and confirm status switches from **Connecting...** to **Listening**. Mobile Safari/Chrome sample rates are automatically resampled to 16kHz PCM.
2. **Spoken task appears in chat and runs**: Say a coding instruction (e.g., "create a hello.txt file in this project"). Confirm the Live session calls `run_task`, the task appears immediately in the normal chat history using the selected project and agent, Live says it has started, and when the agent finishes it speaks a short plain-language summary without reading code aloud.
3. **Interrupting works**: While Live is speaking, either talk over it or tap **Interrupt**. Confirm playback stops immediately and status returns to **Listening**. Also confirm **Mute** and **End** work cleanly.
4. **Live model changeable in Settings**: In **Settings → Gemini Live voice model**, change the model ID (default `gemini-4-live`), click **Save Live model**, and confirm the next voice session uses the saved model.
5. **API key never appears in the browser**: Open browser DevTools → Network while clicking **Voice**. Confirm `POST /api/live/token` returns only a short-lived ephemeral token (`auth_tokens/...`) and `wsUrl` — never `GEMINI_API_KEY`.

## Checking `opencode serve` `/doc` Manually

From the VPS host (without exposing any port publicly):

```bash
docker compose exec redline-sandbox sh -c \
  'curl -sS -u "opencode:$OPENCODE_SERVER_PASSWORD" http://127.0.0.1:4096/doc | jq .info'
```

## Known Limits

- **No D-Bus / system keyring in sandbox**: `redline-sandbox` intentionally runs headless without `dbus`/`gnome-keyring`/`libsecret`. Recent `agy` builds may fall back to storing credentials under `/home/node/.gemini` (persisted by the `redline_agy_config` volume). Confirm after your first login using **Settings → Stored files under ~/.gemini**; if your installed `agy` version requires a system keyring and does not persist credentials to disk, sign-in will need to be repeated after container restarts.
- **Unverified CLI output differences**: Exact `agy` token file names, `agy login --no-browser` prompt wording, and `stream-json` event field names vary across CLI releases and should be verified on your VPS after the container installs `agy`.
- **Single-user, no live terminal**: Phase 2 runs `agy -p` inside a Python PTY (`sandbox/pty_run.py`) with a configurable timeout; it is not an interactive shell session.
- **Single active preview project per browser**: Because dev servers expect root path `/`, each `redline_preview_session` cookie maps to one active project at a time on `PREVIEW_DOMAIN`. Switching projects in Redline mints a fresh one-time ticket to update the preview session.
- **Custom frameworks**: Vite (`__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`), Next.js, Astro, Nuxt, and static `index.html` (`python3 -m http.server`) are auto-detected. Other frameworks may need a custom start command in **Projects → Logs** that binds to `0.0.0.0` and honors `PORT`.
- **Ephemeral dev server state**: Running dev server processes stop when `redline-sandbox` restarts; restart them from **Projects** after `docker compose down && docker compose up -d`.
- **Classic OAuth device flow scope**: `gh auth login` device flow requests the classic `repo` scope covering all repositories your account can access. To restrict access to specific repos only, use a fine-grained PAT via `GH_TOKEN` in `.env` (some broad GitHub CLI account-level endpoints may return `403` with fine-grained tokens).
- **Worktrees require an initial commit**: Git cannot create separate worktrees until a repository has at least one commit; until then, both agents operate in `/workspace/<project>`.
- **OpenCode read-only review enforcement**: `agy` reviews run with `--mode plan` (read-only). OpenCode reviews rely on strict read-only instructions inside the temporary review prompt run against `mainDir` — verify `git status` if you want extra assurance.
- **Unverified live GitHub flows**: The real `gh auth login` device prompt output, private repo clone/push credentials, and live cross-agent reviews against `agy`/`opencode` should be verified on your VPS after deploying.
- **Skill discovery timing & unverified CLI nuances**: Depending on the installed `opencode` / `agy` release, newly added global skills may require starting a new chat session to be indexed. Verify exact config keys (`opencode.json` `permission`/`plugins` and `~/.gemini/antigravity-cli/settings.json` `mode`/`permissions`) against your installed CLI version on the VPS.
- **No automatic npm install for package plugins**: Adding an npm spec to `opencode.json` `plugins` registers it in the config file; it does not run arbitrary `npm install` commands from Redline.
- **Group turn mode & OpenCode read-only enforcement**: Group mode turns use OpenCode's synchronous `/session/:id/message` endpoint per turn for reliable completion/error detection and hard timeouts (so OpenCode replies appear once the turn completes rather than token-by-token, while Antigravity streams deltas). Read-only mode runs `agy` with `--mode plan` and instructs both agents strictly not to modify files; OpenCode read-only behavior is prompt-enforced (check `git status` if extra assurance is needed).
- **Group editing requires committed git history**: Enabling file editing in Group mode requires a git repository with at least one commit so each agent is strictly isolated to its own worktree (`agent/opencode` and `agent/agy`).
- **Group transcript window**: Very long group discussions trim earlier transcript text at 46,000 characters when building subsequent agent prompts so requests stay within sandbox limits.
- **Unverified live Group CLI runs**: Live alternating turns, `agy login --status` exit behavior when signed out, and timeout/abort behavior against real `opencode`/`agy` binaries must be verified on your VPS after deploying.
- **Unverified live Gemini Live ephemeral token & WebSocket behavior**: Confirm `authTokens.create` with `liveConnectConstraints` on `v1beta`, `BidiGenerateContentConstrained` setup frames, `inputTranscription` / `outputTranscription`, and `gemini-4-live` voice availability on your Google AI account/VPS after setting `GEMINI_API_KEY`.
- **Single-use ephemeral tokens**: Each click of **Voice** mints a fresh single-use token (1 minute to connect, 15 minute max lifetime) locked to the selected project, agent, system instruction, and `run_task` tool. Switching projects or agents requires ending and restarting the voice session.
- **Browser audio constraints**: Microphone capture requires HTTPS (except `localhost`). Older browsers rely on `ScriptProcessorNode` for 16kHz PCM capture, which is widely supported including mobile Safari and Chrome.

## Automated Deployment (GitHub Actions)

Workflow: `.github/workflows/deploy.yml` runs on every push to `main` (and manually via **Actions → Deploy Redline → Run workflow**). It connects to your VPS over SSH, runs `git pull --ff-only`, runs `docker compose up -d --build --remove-orphans`, waits until `redline-sandbox`, `redline-app`, and `redline-proxy` all report `healthy`, and checks `https://<REDLINE_DOMAIN>/api/health`.

### Required GitHub Repository Secrets
Add these under **GitHub repo → Settings → Secrets and variables → Actions**:

| Secret name | Value |
| --- | --- |
| `VPS_HOST` | Public IP address or hostname of your VPS |
| `VPS_USER` | SSH user that can run `git pull` and `docker compose` (e.g., `deploy`) |
| `VPS_SSH_KEY` | Private SSH key matching `~/.ssh/authorized_keys` for `VPS_USER` (use a dedicated deploy key) |
| `VPS_APP_DIR` | Absolute path to the cloned Redline repository on the VPS (e.g., `/opt/redline`) |
| `REDLINE_DOMAIN` | Your public Redline domain (used to verify `https://<REDLINE_DOMAIN>/api/health`) |
| `VPS_PORT` | *(Optional)* SSH port if not `22` |

## Backup and Restore (All 9 Volumes)

Volumes archived: `caddy_data`, `caddy_config`, `redline_app_data`, `redline_workspace`, `redline_opencode_config`, `redline_opencode_data`, `redline_opencode_state`, `redline_agy_config`, `redline_gh_config`.

Always store `.env` (especially `SETTINGS_ENCRYPTION_KEY`, `SANDBOX_SECRET`, and `OPENCODE_SERVER_PASSWORD`) separately in a secure password manager or offline encrypted backup.

### Create a backup
```bash
./scripts/backup.sh
# Optional flags:
#   ./scripts/backup.sh /path/to/external-dir --keep 14
#   ./scripts/backup.sh --no-stop   # skip brief stop (less consistent for active writes)
```
Archives are saved under `./backups/redline-backup-<timestamp>/` (git-ignored and docker-ignored) with `chmod 600` and a `SHA256SUMS` file. Copy backups off your VPS to encrypted object storage or another host.

### Restore on an existing or fresh VPS
```bash
# On a fresh VPS: clone the repo, restore your .env file first, then run:
./scripts/restore.sh ./backups/redline-backup-<timestamp> --yes
```
`restore.sh` verifies `SHA256SUMS`, creates missing Docker volumes automatically, extracts all archives with original permissions/ownership preserved, starts the stack with `docker compose up -d --build`, and waits for all three containers to report `healthy`.

## Security Review Summary (Phase 8)

Reviewed and verified:
- **Login & sessions**: `scrypt` password hashing (`N=16384, r=8, p=1`), `crypto.timingSafeEqual` verification, host-only `HttpOnly` + `Secure` + `SameSite=None; Partitioned` cookie over HTTPS, 7-day expiry, explicit logout and revoke-all. **Fixed**: capped `authAttempts` rate-limit map size (`1000` entries) with active pruning to prevent memory growth under spoofed floods; confirmed rate limiting on both `/api/auth/login` and `/api/auth/setup`.
- **Origin & CSRF**: Mutating `/api/*` requests require `X-Requested-With: Redline` or same-origin `Origin`; requests from `PREVIEW_DOMAIN` are always rejected with `403`. **Fixed**: `isOriginAllowedForRequest` no longer trusts client-spoofable `X-Forwarded-Host` and enforces `https://<REDLINE_DOMAIN>` in production.
- **Preview proxy isolation**: Separate `PREVIEW_DOMAIN` origin, single-use ticket exchange, `redline_session` and `redline_preview_session` stripped before reaching project dev servers. **Fixed**: stripped upstream `access-control-allow-origin`, `access-control-allow-credentials`, and `strict-transport-security` overrides, filtered both string and array `set-cookie` headers, and added `Permissions-Policy: camera=(), microphone=(), geolocation=()` on preview responses (and `microphone=(self)` only on `REDLINE_DOMAIN` in `Caddyfile`).
- **Internal sandbox API**: Protected by `X-Sandbox-Secret` with constant-time comparison; only `/internal/ping` (returns `{ "ok": true }`) is open for Docker healthcheck. **Fixed**: `requireSandboxSecret` now explicitly fails closed with `503` if `SANDBOX_SECRET` is empty or shorter than 16 characters.
- **Container hardening & limits**: Only `redline-proxy` publishes ports `80`/`443`. No Docker socket mounted anywhere. Non-root `node` user (`1000:1000`) on `redline-app` and `redline-sandbox`. Added `cpus`, `mem_limit`, `pids_limit`, `stop_grace_period: 15s`, `no-new-privileges:true`, `cap_drop: [ALL]` (`NET_BIND_SERVICE` only on Caddy), `read_only: true` + `tmpfs` on `redline-app`, `tmpfs` on `redline-sandbox`, explicit health checks on all 3 services, and `json-file` log rotation (`10m` × `3`).
- **Secrets & build hygiene**: No secrets baked into images or committed to git; added `backups/` to `.gitignore` and `backups`, `.github`, `scripts` to `.dockerignore`. Real `GEMINI_API_KEY` stays strictly server-side; browser only receives short-lived ephemeral Live tokens.

## Phase 8 Verification Checklist

Tests:
1. **Push deploys**: Add the GitHub repo secrets above, push a small commit to `main`, watch **Actions → Deploy Redline** complete green, and verify `https://<REDLINE_DOMAIN>/api/health` returns `{"status":"ok",...}`.
2. **Services recover after reboot**: Run `sudo reboot` on the VPS, reconnect after ~1 minute, run `docker compose ps`, and confirm `redline-proxy`, `redline-app`, and `redline-sandbox` all come back automatically (`restart: unless-stopped`) and report `healthy`.
3. **Restore works on a fresh setup**: Create a backup with `./scripts/backup.sh`. Test restoring into a fresh clone/VPS (with the same `.env`), run `./scripts/restore.sh <backup-dir> --yes`, sign in with your password, and confirm projects, chat history, provider keys, skills, and git config are all restored.
4. **Log rotation active**: Run `docker inspect --format '{{json .HostConfig.LogConfig}}' redline-app` and confirm `max-size: 10m` and `max-file: 3`.

## Troubleshooting

- **HTTPS certificate fails / site won't load**: Confirm DNS `A` records for both `REDLINE_DOMAIN` and `PREVIEW_DOMAIN` point to your VPS IP, ports `80` and `443` are open in both your VPS firewall (`ufw`) and cloud provider security group, and check `docker compose logs --tail=100 redline-proxy`.
- **Login returns 403 (`CSRF_REJECTED` or `FORBIDDEN_ORIGIN`)**: Verify you are visiting `https://<REDLINE_DOMAIN>` (matching `REDLINE_DOMAIN` in `.env` exactly, no trailing slash or mismatched port).
- **Preview says "Preview locked" or HMR doesn't reconnect**: Reopen the **Preview** tab from Redline to mint a fresh one-time ticket, verify `PREVIEW_DOMAIN` is on a different hostname than `REDLINE_DOMAIN`, and confirm the project's dev server is running on **Projects**.
- **Sandbox unreachable / 502 / 503**: Run `docker compose ps` and `docker compose logs --tail=100 redline-sandbox`. Verify `SANDBOX_SECRET` is identical (16+ chars) in both `redline-app` and `redline-sandbox`, and check memory limits if a heavy build was OOM-killed (`docker inspect redline-sandbox --format '{{.State.OOMKilled}}'`).
- **OpenCode or `agy` returns empty/auth errors**: Open **Settings** and confirm provider API keys (for OpenCode) or **Connect Google** (for `agy`) are configured. Check **Sandbox** to verify `opencode serve` is running and `/doc` is reachable.
- **GitHub push/clone fails**: Verify `GH_TOKEN` (if set in `.env`) has permission for the target repository, or re-run **Settings → GitHub CLI → Connect GitHub**.
- **Gemini Live voice fails to connect**: Confirm `GEMINI_API_KEY` is set in `.env` (or saved under **Settings → Provider API keys** as `google`), you are accessing Redline over **HTTPS**, browser microphone permission is granted, and **Settings → Gemini Live voice model** is set to a supported Live model (`gemini-4-live`).
- **Disk filling up**: Check `docker system df`, prune unused build cache with `docker builder prune`, and check old folders in `./backups/`. Log rotation automatically caps container logs at 30 MB per service.
- **Reporting a failure**: Collect logs with `docker compose logs --tail=100` (check carefully for any sensitive tokens before sharing publicly).

## Updating Manually

```bash
git pull --ff-only
docker compose up -d --build --remove-orphans
docker compose ps
```

