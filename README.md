# OpenCrew

OpenCrew is a browser-based AI agency workspace. This folder holds the OpenCrew app (Batch 1, Parts 1 to 5 complete).

Stack: TypeScript, Node 24, React 19, Vite, Tailwind CSS, `node:sqlite` (SQLite + FTS5), built-in HTTP/SSE server.

## Quick start

```bash
cd opencrew
npm install
npm run build        # builds dist/ (server typecheck + web UI)
npm start            # server on http://127.0.0.1:8799
```

Open `http://127.0.0.1:8799` in a browser. On first run, create the owner password (at least 8 characters).

For development with hot reload:

```bash
npm run dev:server   # API on 127.0.0.1:8799
npm run dev          # UI on 127.0.0.1:5199 (proxies /api to the server)
```

## Configure models and providers

Open **Settings → Providers** (sidebar) to add a provider, save its API key, validate it, refresh its model list and set the workspace default model.

Supported provider presets: OpenAI, Anthropic, Gemini, OpenRouter, OmniRoute, Ollama, LM Studio, and custom OpenAI-compatible or Anthropic-compatible endpoints. Local URLs are allowed. Link-local and cloud metadata addresses are blocked.

API keys are encrypted by the credential vault and are write-only after save. The master key comes from `OPENCREW_MASTER_KEY` or from the owner-only file `<dataDir>/secrets/master.key`, which is created on first use. If you lose the master key, saved provider keys cannot be read again.

The old single-endpoint setup still works with server environment variables (`OPENCREW_MODEL_BASE_URL`, `OPENCREW_MODEL_NAME`, `OPENCREW_MODEL_API_KEY`). They appear as the bootstrap provider in the catalog. Environment variables take priority over saved settings.

Other server settings:

- `OPENCREW_PORT` — default `8799`
- `OPENCREW_HOST` — default `127.0.0.1`
- `OPENCREW_DATA_DIR` — default `./.opencrew-data`
- `OPENCREW_MASTER_KEY` — optional 32-byte base64/base64url/hex key for the credential vault

## Data folder

All state lives under `OPENCREW_DATA_DIR`:

- `opencrew.db` — structured data, transcripts, FTS index, sessions, events, providers and model catalog, approvals, policies, permissions, usage ledger and caps, MCP servers, skills, backups metadata
- `secrets/master.key` — owner-only vault master key (only when `OPENCREW_MASTER_KEY` is not set); `secrets/pre-rotate-v<N>.json` is the backup made before a master key rotation
- `uploads/<botId>/<threadId>/` — uploaded files
- `workspaces/bots/<botId>/` — each bot's private folder (`notes.md` is seeded; tool output overflow goes to `tool-output/`)
- `skills/<skillId>/` — skill folders with `SKILL.md`
- `logs/app.log` — structured JSON logs with rotation (2 MB × 4 files); secrets are redacted before write
- `backups/` — backup zip files (default destination; can be changed in Settings → Storage & backup)

Backups exclude API keys, the master key, logs and older backups by default. Credential backup is opt-in and encrypted with a passphrase. Restore needs preview and confirmation and refuses tampered files or newer schemas. Keep your master key safe: if it is lost, saved provider keys cannot be read again.

## Checks

```bash
npm run typecheck    # client + server TypeScript
npm test             # 113 unit and integration tests (local mock providers and MCP fixtures)
```

No real provider endpoint is called by the tests. Browser visual checks are not automated; open the app and check the main screens after changes.

## What is in Part 1

- Local owner setup, session cookie, CSRF protection, login rate limit
- Bots with role, avatar colour, personality, soul/instructions and soul version history
- Bot actions: pin, unread, duplicate, hide, archive, soft delete, restore, permanent delete
- Multiple threads per bot, title edit, delete
- Streaming chat, live tool-activity chips and a per-user "Tool calls" switch
- Persistent transcripts with FTS5 search (Ctrl+K)
- Message edit (creates a branch), branch, rewind, branch switcher, pin, reactions, export, read-only expiring share link
- File and image attachments with drag-and-drop, paste and upload validation
- Queue, steer and stop for running turns
- Light and dark skins, responsive layout, keyboard shortcuts

## What is in Part 2

- **Rooms** (sidebar → Rooms): multi-bot rooms with a shared transcript, instructions, members, lead bot, auto-route and `@Name` mentions
- **Departments and org** (sidebar → Organization): departments with parents, leads, shared instructions and members; Chief-of-Staff flag; reporting lines with cycle prevention
- **Task graph and Chief** (sidebar → Tasks): goals, Chief planning with a validated dependency-aware plan, acceptance criteria, blocked reasons, subtasks, checkpoints and run/stop/retry controls
- **Agent selection**: ranked candidates with reasons; manual override is recorded in the timeline
- **Parallel execution**: ready tasks run in parallel within caps (per bot 1, global 3); blocked tasks wait; stopping a task cancels its dependents
- **Review**: a different bot reviews each result with a rubric and verdict (pass / rework / fail); rework comments go back to the author; rework limit is enforced
- **Delegation and handoffs**: agents can use tools (`list_team`, `create_task_plan`, `delegate_task`, `handoff_task`, `request_review`, `update_task`, `complete_task`, `ask_user`); handoff cards appear in chat with Accept, Decline and Open task
- **Recovery**: tasks interrupted by a restart move to `recovering` with a Resume / Abandon banner; checkpoints exclude secrets; unsafe tool replay needs confirmation
- **Activity timeline** (sidebar → Activity): one filterable feed of task, review, handoff, tool, room, department and brief events
- **Morning brief** (sidebar → Morning brief): mark a Chief, set time and timezone, preview the brief, run it now, or let the durable scheduler run it daily and save it in the Chief's thread

## What is in Part 3

- **Providers and model catalog** (sidebar → Settings → Providers): provider presets, write-only encrypted API keys, validation, model refresh, availability reasons, capability badges, workspace default model
- **Model picker**: provider filter, search, capability badges, unavailable reasons with the cause; used in Settings, bot settings and the thread model dialog
- **Thread model dialog** (click the model pill in the chat header): main model override or follow bot, helper model for summaries, ordered fallback chain. Changes apply to the next turn; a running turn keeps its model
- **Fallback**: tries the next model only before any tool has run in the turn. After a tool side effect the turn fails clearly instead of repeating work
- **Routing** (sidebar → Settings → Routing): decision model for room auto-routing, decision log with bot, confidence, reason, model and source; rule fallback is logged
- **Tools** (sidebar → Settings → Tools): per-bot tool permissions, risk labels, tool catalog bridge (`search_tools` + `execute_tool`), MCP tool permissions
- **Approval cards**: write, execute, network and destructive tools pause the turn and show a durable card with the real command or path, working folder, risk, arguments and output. Allow once, Deny, output expansion, cancel on stop, and resume after a server restart
- **Shell, file and code tools**: workspace file list/read/write/patch/delete inside the bot folder, allowlisted shell commands (no shell operators or absolute paths, minimal environment, timeout, output cap with overflow saved to the workspace), Node script runner
- **Context and compaction** (database icon in the chat header): token budget bar, protected items (pinned messages and recent messages), stored summary with source range, "Compact now"
- **MCP servers** (sidebar → Settings → MCP servers): stdio and HTTP servers, encrypted env and headers, test, restart, discovered tools, per-bot tool permissions. MCP tools need permission and approval
- **Skills** (sidebar → Skills): searchable library, drafts and published state, SKILL.md editor, version history, bot assignment, import from files or folder, zip import and export
- **Usage ledger**: model calls (provider, model, tokens, latency, source) and tool calls are recorded

## What is in Part 4

- **Bot working folder** (bot panel → Working folder & files): view the effective folder and path, file list, upload, new folder, text and image preview, delete, safe clear and mount of an existing owner-approved folder. Reserved system paths and paths inside the data folder are refused.
- **Task folder per thread**: bind a project task folder, a bot task folder or a custom path. The chat composer shows the effective folder; tools stay inside it. Priority is thread folder, then mounted bot folder, then the default bot folder.
- **Memory notes & journal** (bot panel → Memory notes & journal): read and edit `MEMORY.md` and topic notes, Markdown preview, save conflict check, history timeline, one-click undo, recall log and opt-in daily upkeep. Secrets are redacted before saving; a redaction failure saves nothing.
- **Auto-recall**: each new turn searches the bot's memory for related notes and adds a labelled memory block within the budget. Project instructions reach member bots on project turns. Recalled items are logged.
- **Artifacts** (sidebar → Artifacts): central registry for uploads, chat exports, tool file writes, `publish_artifact` and task outputs. Filters by project, bot, type and tag, preview, metadata and tag editor, links to source tasks or messages, versions, download, archive first then permanent delete when no links exist.
- **Projects** (sidebar → Projects): list and create projects, workspace tabs for overview, agents, threads, tasks, files, instructions, knowledge, deadlines and activity. Open a project thread directly in chat.
- **Team Files** (sidebar → Team Files): shared folders with breadcrumbs, upload, new folder, preview, rename/move, confirmed delete, quota bar, bot/department/team access grants and recent activity.
- **New agent tools**: `memory_search`, `memory_write`, `publish_artifact`, `list_project_files`, `read_team_file`. Each one uses the permission broker and approval rules.

## What is in Part 5

- **Per-bot model and mid-chat switch**: per-bot model in the bot panel (saved through the model route with an audit event) and per-thread override in the model pill dialog; a running turn keeps its model, the next turn uses the new one; the chat header shows a "Running: …" chip and a "next" tag while busy.
- **Bot creation wizard**: describe role and goal → a real model writes validated setup choices → edit name, avatar colour, title, personality, soul, starter instructions, model, tool groups and tools → preview → create only on confirm. Missing model gives a clear setup message.
- **Preset gallery**: 6 original OpenCrew presets with categories, search, soul preview, name/model override, install as a normal editable copy, and template pack export.
- **Approval levels and always-allow rules** (bot panel → Permissions, approvals & always-allow): Ask (default), Auto edits, Full access (needs explicit confirmation), Custom per risk (read, write, execute, network, destructive); rules scoped to bot or thread with tool, pattern, path prefix and optional expiry; search, disable, re-enable, revoke one or revoke all for the bot. Rules are read live on every tool call, so removal applies immediately, also during a running turn.
- **Per-bot access and limits**: tool groups, model allowlist, provider allowlist, max model rounds per turn, max tool calls per turn and max turn time in seconds, enforced by the server policy and broker.
- **Inspector** (chat header activity icon): per-thread turn list with older-turn pagination and tabs Overview (status, model calls, tokens, estimated cost, reply text), Tool calls (real inputs and outputs), Files / diffs (before/after content and hashes), Approvals (decisions and notes), Context (budget, history tokens, compaction summary), Artifacts and Errors. Secrets are redacted.
- **Settings → API keys**: write-only keys with hint, key version and update time; add, rotate, revoke, test, audit history; master key status and rotation (refused when the key comes from `OPENCREW_MASTER_KEY`).
- **Settings → Storage & backup**: storage breakdown, backup now, daily/weekly schedule and destination, retention, backup list with preview, confirm restore, download, delete, import file and storage cleanup. Default backups hold no secrets; credential opt-in needs a passphrase of 8+ characters and an explicit warning.
- **Settings → Usage & budgets**: daily/monthly UTC usage totals, caps per workspace, bot or thread with warning bars and hard-stop state, warning threshold, by-bot summary, recent ledger rows and editable price table (estimates, unknown pricing marked).
- **Settings → Diagnostics**: health checks (database, data folder, master key, providers, MCP, disk free, scheduler), redacted logs viewer with level and text filters, tool policy check (shows the real decision without running the tool), and redacted diagnostics zip export with opt-in raw transcripts.

Next: Batch 1 is complete. Batch 2 starts only after the user sends `START B2`.
#   O p e n c r e w  
 