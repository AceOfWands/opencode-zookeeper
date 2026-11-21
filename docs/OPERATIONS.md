# Operations and design notes

## Important image compatibility check

`docker/sandbox-templates:opencode` is documented by Docker in its Docker Sandboxes workflow. Do not assume it is a general-purpose Docker Engine/Podman workload image. Before using it, inspect:
- image entrypoint and default user;
- availability of `sh`, `opencode`, `git` and CA certificates;
- expected HOME and OpenCode data directories;
- whether `opencode serve` can be used as the container command;
- whether the image accepts the per-agent `OPENCODE_SERVER_PASSWORD` environment variable;
- whether it can attach to a normal user-defined bridge network.

If it is not compatible, build a dedicated agent image from an official OpenCode installation base and pin the OpenCode version. The orchestrator's `AGENT_IMAGE` is configurable.

Before creating an agent container, the orchestrator checks whether its configured image is available locally and pulls it if missing. The first agent creation therefore needs registry access when the image has not already been downloaded.

Before creating an agent container, the orchestrator also verifies the configured `CONTAINER_NETWORK`. If it is missing, it creates a bridge network and connects itself when running inside Docker. When the backend runs directly on the host, each agent's OpenCode port is published on an ephemeral `127.0.0.1` port instead. Networks requiring a non-bridge driver or custom options must be created ahead of time; the orchestrator must have permission to create/connect Docker networks.

Agent containers run as the image's native `agent` account, with `HOME=/home/agent` and `XDG_CACHE_HOME=/home/agent/.cache`. The workspace and OpenCode state bind mounts are writable by that account; on POSIX hosts their directories are group-writable. Do not override the container user with host UID/GID values or run OpenCode as root. `TINI_SUBREAPER=1` enables child reaping when the image's Tini entrypoint is not PID 1.

## Docker socket

The socket mount grants near-root control over the host. A read-only bind mount of the socket does not make the Docker API read-only. Restrict who can call the orchestrator's management API, keep it on a private network, and consider a narrowly scoped socket proxy if you need a stronger boundary.

## Podman

Set `CONTAINER_RUNTIME=podman` for diagnostics/documentation, but the implementation uses Dockerode against the Docker-compatible API socket. Podman compatibility is not a separate implementation. Validate all used API operations with your Podman version.

## Telegram topic provisioning

Enable private-chat topics in BotFather and start the bot from the configured owner's account before creating agents. The bot creates one topic for each new instance. Topic creation failures abort provisioning; deleting an instance deletes its topic and messages. The orchestrator uses long polling, so no webhook may be configured and only one process should use the bot token. Existing Slack instances retain their workspaces and sessions but do not receive Telegram topics or Slack messaging. Startup removes the old Slack channel ID column and index from existing databases; back up the database first if those IDs are needed. Existing question and permission records are preserved and may retain old channel identifiers.

## Agent startup and user data

An identity's optional `user_data` script runs synchronously inside the new
container before OpenCode starts. While it runs, the container can be active
without its OpenCode health endpoint being available. Agent creation waits up to
`AGENT_STARTUP_TIMEOUT_MS` for OpenCode to become healthy; the default is
600,000 ms (10 minutes). Increase this value if expected initialization takes
longer. If the limit is reached, inspect the agent container logs and confirm
whether the script is still running before retrying agent creation.

## Agent state

OpenCode's persistent data directory is mounted from `instances/<id>/opencode-state`. A small `instance-state.json` stores the OpenCode session ID and scheduler timestamp outside SQLite. This is operational linkage, not a transcript store. Conversation messages remain in OpenCode's own state.

## SSH

Runtime SSH mount is opt-in (`ssh.mount_runtime: true`). `key_ref` must be a basename within `SSH_SECRETS_DIR`. The private key is used by the provisioner for SSH repository clones. If runtime mounting is enabled, it is also mounted read-only. The agent can still read it; treat it as an exposed credential and scope it accordingly.


## Host bind-mount path translation

The orchestrator runs in a container but asks the host Docker/Podman daemon to create agent containers. Bind-mount source paths are interpreted by that daemon on the host. Therefore `HOST_INSTANCE_ROOT` and `HOST_SSH_SECRETS_DIR` must be absolute host paths corresponding to the directories mounted inside the orchestrator as `INSTANCE_ROOT` and `SSH_SECRETS_DIR`. The manager translates paths before creating agent containers.

When running the backend directly on Windows (for example with `npm run dev`),
`HOST_INSTANCE_ROOT` is also used as the local instance storage root so provisioned
files are visible to Docker. Existing instance data is not migrated automatically;
copy it to the configured host path or recreate the instance.
