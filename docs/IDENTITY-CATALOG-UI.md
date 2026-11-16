# Identity Catalog UI

The orchestrator serves an identity-management UI at `/` on the existing HTTP port.

## Authentication

When `ADMIN_PASSWORD` or `ADMIN_SECRET_FILE` is configured, the UI prompts for the
effective orchestrator password and keeps it in
`sessionStorage` for the lifetime of the browser tab. The token is sent in the
`Authorization: Bearer ...` header. `/api/health` remains public; the UI API and existing
administrative API endpoints under `/api/` require authentication.

If neither setting is configured, the API remains unauthenticated as in the
original application. Set a strong token before exposing the service beyond a trusted
network.

## Scope

The UI manages identity catalog definitions only:
- `identity.yaml`
- `AGENTS.md`
- `user_data` in `identity.yaml`
- `opencode.json`
- `repositories.yaml`
- `skills/<name>/SKILL.md`

It does not manage running agent instances. Existing provisioned instances retain their
identity snapshot and workspace contents.

Identity-specific container environment variables are edited as key/value rows in the
identity editor and saved in `identity.yaml`. Rows marked as secrets are encrypted in
the separate SQLite vault and represented in the identity file by a `secret://<id>`
reference. Secret values are never returned by the editor API. `ADMIN_PASSWORD` or
`ADMIN_SECRET_FILE` is required to save or use secret rows.

The SSH key reference is checked by the backend when entered. If the private key is
encrypted, the editor asks for its passphrase. The passphrase is encrypted in the
separate SQLite vault and only its `secret://<id>` reference is stored with the
identity. The orchestrator uses the passphrase for repository cloning; it is not
passed into the agent container or returned by the editor API.

The optional **User data** field stores a shell script in `identity.yaml` as
`user_data`. For each new agent instance, the script runs inside its container once
on first start, after repository cloning and before OpenCode starts. A non-zero exit
prevents OpenCode from starting; a container restart retries the script unless it
completed successfully. Existing instances keep their provisioned identity snapshot
and do not receive catalog edits.

## Build

The React frontend lives in `frontend/` and is built with Vite into `frontend/dist/` as part
of `npm run build`. In development, `npm run dev` starts the backend and Vite together;
Vite proxies `/api` requests to the backend. The Containerfile copies the compiled frontend
and TypeScript output into the runtime image.
