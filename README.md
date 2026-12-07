<p align="center">
  <img src="logo.svg" alt="OpenCode Agent Orchestrator logo" width="180" style="border-radius: 16px">
</p>

# OpenCode Agent Orchestrator

[![CI](https://github.com/AceOfWands/opencode-zookeeper/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/AceOfWands/opencode-zookeeper/actions/workflows/ci.yml)
[![Coverage: Cobertura](https://img.shields.io/badge/coverage-Cobertura-blue)](https://github.com/AceOfWands/opencode-zookeeper/actions/workflows/ci.yml)

TypeScript/Node.js orchestrator for persistent OpenCode agents, each mapped to a dedicated topic in the owner's private Telegram bot chat. It supports an identity catalog, per-instance workspaces, optional SSH key mounts, repository bootstrap, OpenCode skills, SQLite metadata, Docker Engine API (including Podman's Docker-compatible API), and opt-in proactive scheduling.

## Architecture

- One Telegram bot and private owner chat shared by all agents.
- One private-chat topic per newly created agent instance.
- One container + OpenCode server + persistent workspace/state volume per instance.
- Each OpenCode server gets a unique cryptographically generated password, stored in the orchestrator's SQLite database.
- Identity profiles are versioned filesystem templates; running instances pin a snapshot.
- SQLite stores identity/instance/runtime/topic metadata and per-agent OpenCode authentication secrets. It does not store Telegram messages or conversation transcripts.
- Managed container lifecycle events update each agent's persisted status; the status is reconciled with the runtime when the event stream connects or reconnects. Deleting an agent also deletes its Telegram topic and all its messages.
- `AGENT_IDLE_TIMEOUT_SECONDS` stops idle containers after the configured inactivity period and lets user or scheduled interactions wake them again; `0` disables this behavior.
- OpenCode stores its own sessions under the persistent per-instance data directory.

## Requirements

- Node.js 22+ for local development, or Docker/Podman.
- Docker Engine socket or Podman socket exposed to the orchestrator container.
- Telegram bot with private-chat topics enabled via BotFather.
- OpenCode-compatible image. `docker/sandbox-templates:opencode` is the configured default, but validate that image's startup command, filesystem layout, OpenCode binary and runtime compatibility before using it in production.
- Git access and credentials for private repositories, if any.

## Quick start (Docker)

1. Create a bot with [BotFather](https://t.me/BotFather), enable topics in private chats for that bot, and send `/start` to the bot from the owner's Telegram account. Note the bot token and the owner's numeric Telegram user ID. Before starting the orchestrator, the ID is available as `message.from.id` in the bot's [getUpdates](https://core.telegram.org/bots/api#getupdates) response; keep the token and response private.
2. Ensure the bot has no webhook configured: the orchestrator receives updates using long polling and needs no public Telegram endpoint. Only one orchestrator may poll a given bot.
3. Copy `.env.example` to `.env`, fill in `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_USER_ID` and a random `ADMIN_PASSWORD` (at least 24 characters). To enable audio messages, also set `TRANSCRIPTION_API_KEY` and `TRANSCRIPTION_API_BASE_URL` to credentials and the base URL of an OpenAI-compatible transcription API; both settings are required together. `TRANSCRIPTION_MODEL` defaults to `whisper-1`. Alternatively, unset `ADMIN_PASSWORD`, set `ADMIN_SECRET_FILE=/run/admin-secrets/admin-password`, place the password in `secrets/admin/admin-password`, and configure `HOST_ADMIN_SECRETS_DIR` to its host directory. If both password settings are supplied, `ADMIN_PASSWORD` takes precedence.
4. Add an identity under `identity-catalog/identities/`.
5. Set `HOST_INSTANCE_ROOT` and `HOST_SSH_SECRETS_DIR` in `.env` to absolute paths on the Docker/Podman host. This is essential: bind mount source paths are resolved by the host daemon, not by the orchestrator container. The defaults in `.env.example` are placeholders.
6. Start:
   ```bash
   mkdir -p data instances secrets/ssh secrets/admin
   sudo chown -R 1000:1000 data instances
   docker compose build
   docker compose up -d
   ```
7. Create an agent:
   ```bash
   curl -X POST http://127.0.0.1:3000/api/agents \
     -H 'content-type: application/json' \
     -d '{"identityId":"software-architect","displayName":"Alex"}'
   ```
8. The orchestrator creates a topic in the owner's private bot chat, provisions the workspace, starts OpenCode and creates a session. Message the agent in that topic.

The configured Telegram owner can open the bot's command menu from the chat and use `/create` for a guided flow: choose an identity with inline buttons, enter the agent name, then confirm creation. `/identities` lists valid identity IDs. `/agent_create <identity-id> <agent name>` remains available as a fast alternative; for example, `/agent_create software-architect Alex`. Use `/cancel` to stop the guided flow. `/start` also opens an inline menu with Create Agent, List Identities and Provider OAuth. In an agent topic, use `/models` to list the models reported by OpenCode, `/models <search>` to filter them by provider, model ID or name, `/models set <provider>/<model-id>` to set the model, or `/model` to show the current selection. Listed models also include inline **Set** buttons, or `/agent_oauth providers` to list providers, `/agent_oauth authorize <provider-id>` to start OAuth, then `/agent_oauth callback <provider-id> [code]` after browser authorization. The bot accepts messages only from `TELEGRAM_OWNER_USER_ID` in that user's private chat. Protect the bot token, SQLite database and backups.

Use `/status` in an agent topic to see its persisted runtime status and whether an orchestrator interaction is in progress. This read-only command does not start a stopped or idle agent. The interaction indicator covers orchestrator-managed operations, not activity initiated directly through OpenCode.

If OpenCode reports a provider authentication error, the interaction ends and Telegram explains how to authorize the provider or select another model. A provider listed by OpenCode may still require valid credentials.

Use `/compact` in an agent topic to request compaction of its currently selected OpenCode session. On legacy OpenCode servers, a model must have been selected or used in the session. Newer servers queue compaction, so the confirmation means the request was accepted, not necessarily completed.

Existing Slack instances are retained without a Telegram topic or Slack messaging; their workspaces and OpenCode sessions are not migrated. At startup, the database migration permanently removes the `agent_instances.slack_channel_id` column and its index; back up the database first if those IDs are needed. Existing question and permission records are preserved and may still contain old channel identifiers. Create new instances to use Telegram. If Telegram is not configured, agent creation remains available through the management API but creates no messaging topic.

### Podman

Podman exposes a Docker-compatible API. Start its socket and mount it at the path configured by `DOCKER_SOCKET_PATH`. For rootless Podman, the socket commonly lives at `/run/user/<uid>/podman/podman.sock`; mount that socket into the orchestrator and set `CONTAINER_RUNTIME=podman`. The runtime adapter uses Dockerode over the configured socket. Ensure the container user can access the socket.

Example (host-side socket activation):
```bash
systemctl --user enable --now podman.socket
```
Then adapt `compose.yaml` socket mount to the actual host path. Rootless Podman is preferred where feasible.

## Identity catalog

Example:
```text
identity-catalog/
└── identities/
    └── software-architect/
        ├── identity.yaml
        ├── AGENTS.md
        ├── opencode.json
        ├── repositories.yaml
        └── skills/
            └── architecture-review/
                └── SKILL.md
```

`identity.yaml`:
```yaml
id: software-architect
name: Software Architect
description: Senior architect
version: 1.0.0
files:
  instructions: AGENTS.md
  opencode: opencode.json
ssh:
  key_ref: github-readonly
  mount_path: /home/agent/.ssh/id_ed25519
  read_only: true
repositories:
  - url: https://github.com/example/service.git
    branch: main
    destination: service
skills:
  - architecture-review
runtime:
  working_directory: /workspace
outputs:
  text: true
  files: false
  git:
    update: false
    push: false
    checkout: false
autonomy:
  enabled: false
  interval_seconds: 900
  initial_prompt: >
    Review the current context and decide whether there is a useful,
    non-disruptive update for the human. If not, do not send anything.
environment:
  CUSTOM_API_ENDPOINT: https://api.example.test
```

`runtime.working_directory` is the absolute directory inside the agent container from which the OpenCode server is launched. It defaults to `/workspace`.

`outputs.text` is always enabled. Set `outputs.files: true` to add the `zookeeper-send-file` MCP tool to newly provisioned agents. The tool uploads a file from the agent's `/workspace` to its own Telegram topic; files are limited to 50 MB. The optional `outputs.git` permissions add `zookeeper-git-update`, `zookeeper-git-push`, `zookeeper-git-checkout`, `zookeeper-git-create-branch`, and `zookeeper-git-list-branches` independently. These tools operate only on repositories configured for that identity and require the exact destination; update fetches the configured upstream and fast-forwards without a merge, push sends the current branch to its configured upstream, checkout switches to a local branch or fetches and creates a tracking branch from `origin` when the branch is absent locally, create-branch creates a new local branch from an existing local or remote base branch, and list-branches queries `origin` and returns its available branch names. Git operations run in a temporary isolated helper container over the orchestrator's workspace mount, so changes are immediately visible to the agent without exposing SSH credentials to its container. The helper disables Git hooks; update fetches with credentials and performs the local fast-forward separately without them. For SSH-based operations, the helper temporarily mounts the identity key read-only and obtains any key passphrase from the vault for the SSH process. SSH host keys must be present in `SSH_SECRETS_DIR/known_hosts` or in the orchestrator user's `~/.ssh/known_hosts`. In Docker Compose, agents and the orchestrator share `slack-agent-net`, and the MCP endpoint is available at `http://orchestrator:3000/mcp`. When running the orchestrator on the host with `npm run dev` on Windows/Docker Desktop, use `AGENT_MCP_URL=http://host.docker.internal:3000/mcp`. Set `CONTAINER_NETWORK` if the agents use a different Docker network. The agent ID is used as its bearer token and only resolves to that agent's topic.

`environment` is an optional map of variable names to string values. These values are injected into containers created from the identity. The editor's **Secret** checkbox stores a value in the encrypted vault and writes only a `secret://<id>` reference into this map. Existing agent instances keep their identity snapshot; changes apply to new instances. `HOME`, `XDG_CACHE_HOME`, `TINI_SUBREAPER` and `OPENCODE_SERVER_PASSWORD` are reserved by the runtime.

The identity editor also lets you mark variables as secrets. Secret values are stored as AES-256-GCM ciphertext in the separate `SECRETS_DATABASE_PATH` SQLite vault; SQLite metadata such as secret IDs is not itself encrypted. The encryption key is derived with scrypt from the effective orchestrator admin password (`ADMIN_PASSWORD` or `ADMIN_SECRET_FILE`). The identity manifest stores only a `secret://<id>` reference, and the editor never returns stored values. Existing plain values are not migrated automatically: mark them as secrets and save the identity, then delete and recreate existing agents to remove plaintext from their old snapshots. Agent containers still receive resolved values as environment variables, which Docker can expose through container inspection. Changing the admin password without re-encrypting the vault with the old and new passwords makes startup fail; no automatic password-rotation command is provided.

SSH keys are never stored in the identity catalog. `key_ref` resolves to a file under `SSH_SECRETS_DIR` (default `/run/secrets/ssh`). For SSH-style Git URLs, the provisioner uses the key for cloning, and the isolated Git helper uses it for enabled update/push operations. `ssh.mount_runtime: true` additionally mounts the key read-only into the agent container for direct agent-side SSH; it is not required by the Git tools. A read-only mount does not prevent reading or exfiltration: use a dedicated deploy key and strict egress controls. Host key checking is strict.

`repositories.yaml` is optional and overrides the manifest's repository list:
```yaml
repositories:
  - url: git@github.com:org/private-repo.git
    branch: main
    destination: private-repo
```

## OpenCode configuration

The default profile is intentionally restrictive. `bash` is denied, edits require approval and external directories are denied. Adjust permissions only for trusted identities. The example is validated as JSON by this app but must also be checked against the OpenCode schema for the pinned image version.

OpenCode HTTP API is accessed internally from the orchestrator using `opencode serve`. Each agent uses a unique `OPENCODE_SERVER_PASSWORD` with HTTP Basic authentication. When the orchestrator runs in Docker, no OpenCode port is published on the host; when it runs directly on the host, each agent gets an ephemeral port bound only to `127.0.0.1`.

The OpenCode API is version-sensitive. This implementation uses `/global/health`, `/session`, `/session/:id/message`, `/session/:id/prompt_async`, `/event`, `/question/:id/reply`, `/session/:id/permissions/:permissionID`, `/provider`, `/provider/auth`, and `/provider/:id/oauth/{authorize,callback}`. The official V1 server documentation lists the provider route as `/provider` (not `/api/provider`). Review `GET /doc` for the exact OpenAPI contract in the deployed image.

API detection checks `/api/info` for V2 first, then falls back to `/info` and V1.

On V1, model selections are stored per session by the orchestrator and sent with each prompt, since the V1 server has no session model-switch endpoint. `/model` reports this stored selection; without one, the session API may not expose the model in use.

## API

The web console at `/` shows agent runtime statuses and keeps them up to date over a server-sent events stream.

- `GET /api/health`
- `GET /api/identities`
- `GET /api/identities/:id`
- `POST /api/identities` and `PUT /api/identities/:id` to create or update identities
- `DELETE /api/identities/:id`
- `POST /api/identities/:id/validate`
- `POST /api/agents` body `{ "identityId": "...", "displayName": "Alex" }`
- `GET /api/agents`
- `GET /api/agents/events` (server-sent events)
- `GET /api/agents/:id`
- `POST /api/agents/:id/stop`
- `POST /api/agents/:id/start`
- `POST /api/agents/:id/restart`
- `DELETE /api/agents/:id`
- `POST /api/agents/:id/message` body `{ "text": "..." }`

## Telegram behavior

Incoming messages in the owner's mapped private-chat topics are routed to the corresponding OpenCode session. Bot messages and message edits are ignored. Outgoing responses are posted in the same topic. Each topic maps to one agent instance; agents do not communicate with one another. Documents, photos, videos, animations, stickers, voice and audio messages are downloaded to a unique directory under `/workspace/tmp` in the agent container, and their path is included in the prompt along with any caption. This directory is part of the persistent workspace: files survive container recreation and are not automatically deleted. Voice and audio files are also transcribed when the transcription API is configured. Telegram's hosted Bot API limits downloads to 20 MB. Replies to pending questions or permission requests accept text or transcribed audio, not file attachments.

Assistant replies support Telegram rich text by default. `TELEGRAM_MESSAGE_FORMAT_MODE=markdown` renders headings, bold, italics, strikethrough, inline/code blocks, links and lists. Set it to `raw` to send the original plain text without Telegram markup. Rendering failures fall back to plain text automatically.

Completed OpenCode edit, write and apply_patch calls are reported in the agent topic, with addition and deletion counts when available. `DIFF_SHARE_FILE=true` (default) attaches available diffs as UTF-8 text files; set it to `false` to send only summaries and counts, without diff or content attachments. For `write` calls without a diff, newly created files get a diff and counts based on the requested content; otherwise the requested content is attached only when file sharing is enabled, and counts are unavailable. OpenCode may format the resulting file, so the attachment and counts can differ from its final contents. `DIFF_FILE_MAX_KB` limits the attachment size in KiB (default 100, maximum 51200); unavailable or oversized attachments receive a text-only notice.

In an agent topic, `/delete_session` lists sessions with individual delete buttons. Add text, for example `/delete_session auth`, to filter by title. Deleting the selected session creates and selects a replacement first. Deletion is unavailable while an interaction is in progress or a question or permission is pending.


OpenCode `question.asked` events are posted to the agent's topic with inline choice buttons. Tap an option to submit it; for multiple selections use the buttons, then tap Done. If an identity allows a custom answer, use Enter custom answer and reply to the question message. For text replies, listed choices can still be sent by label or number. For multiple questions, send one answer per line, and separate multiple selections with semicolons. The orchestrator submits these answers to the pending OpenCode question rather than treating them as a new prompt.

OpenCode `permission.asked` events are posted with the requested action, resource patterns, request metadata and inline buttons for Allow once, Deny and, when available, Always allow. Text replies with `allow once`, `deny` or `always allow` remain supported. Long questions and permissions are split across messages; reply to the final message.

Each running agent uses one OpenCode event stream. Internal consumers and other subscribers can listen by event type through `AgentManager.subscribeOpenCodeEvent`; the returned function unsubscribes. Subscriptions persist across stream reconnections and session changes until explicitly removed. Events are delivered sequentially; subscriber errors are logged without interrupting the stream. Event properties are untrusted and must be validated by consumers.

Telegram updates are acknowledged when dispatched, so a process crash can interrupt an in-flight message. The bot does not automatically destroy agents when topics are deleted manually; delete the agent through the management API or UI before deleting its topic, so the orchestrator can clean up both.

## Autonomy

An identity can opt into a scheduler via `autonomy.enabled`. On each interval, the scheduler asks OpenCode to decide whether there is a useful proactive message. It sends a message only if OpenCode returns a `PROACTIVE:` line followed by non-empty text. This is a simple baseline, not a guaranteed reliable planning system. Tune intervals and budgets carefully; the scheduler can incur model costs.

The default `AGENT_IDLE_TIMEOUT_SECONDS=1800` stops an agent after 30 minutes without user or scheduled interaction. The idle monitor checks at most every 30 seconds, so stopping can happen shortly after the threshold. When an idle-stopped agent's next scheduled check becomes due, it is started before the check runs. User messages also wake idle-stopped agents. Manually stopped agents are not woken automatically. Set the value to `0` to keep containers running indefinitely.

## Security notes

- Docker socket access is effectively host administrative access. Anyone who compromises the orchestrator can control the host runtime. Protect the API, host and socket.
- The API enforces `ADMIN_PASSWORD` when configured. Set it in production. Add TLS, rate limiting and network restrictions before exposing it beyond localhost.
- Never expose OpenCode ports publicly.
- Use non-root agent containers, read-only secret mounts, resource limits and restricted networks.
- Container security options vary by runtime and image; test the chosen image under the target Docker/Podman version.
- Do not assume `docker/sandbox-templates:opencode` is a generic Docker Engine image. Docker documents it in the context of Docker Sandboxes; verify its entrypoint and compatibility with standard Docker/Podman before deployment.
- The scheduler and message handling are intentionally single-process. Run one orchestrator replica unless you add distributed leader election/locking.

## Development

```bash
cp .env.example .env
npm install
npm run dev
```

This starts the backend on port `3000` and the Vite frontend on port `5173`.
Open `http://localhost:5173/` during development; the production build is served
by the backend on port `3000`.

Validate the sample catalog:
```bash
npm run identity:validate
npm test
```

## Identity catalog UI

The orchestrator also serves a web UI at `http://localhost:3000/` for creating, editing, duplicating and deleting identity definitions. It does not control running agent instances; provisioned agents retain their snapshots. See [docs/IDENTITY-CATALOG-UI.md](docs/IDENTITY-CATALOG-UI.md).
