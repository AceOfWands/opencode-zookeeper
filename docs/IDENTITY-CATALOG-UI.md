# Identity Catalog UI

The orchestrator serves an identity-management UI at `/` on the existing HTTP port.

## Authentication

When `ADMIN_PASSWORD` is configured, the UI prompts for that token and keeps it in
`sessionStorage` for the lifetime of the browser tab. The token is sent in the
`Authorization: Bearer ...` header. `/health` remains public; the UI API and existing
administrative API endpoints require authentication.

If `ADMIN_PASSWORD` is not configured, the API remains unauthenticated as in the
original application. Set a strong token before exposing the service beyond a trusted
network.

## Scope

The UI manages identity catalog definitions only:
- `identity.yaml`
- `AGENTS.md`
- `opencode.json`
- `repositories.yaml`
- `skills/<name>/SKILL.md`

It does not manage running agent instances. Existing provisioned instances retain their
identity snapshot and workspace contents.

Identity-specific container environment variables are edited as key/value rows in the
identity editor and saved in `identity.yaml`. They are injected when future instances
start. Values are stored in plaintext
in the catalog and instance snapshots; protect access accordingly.

## Build

The React frontend lives in `frontend/` and is built with Vite into `frontend/dist/` as part
of `npm run build`. In development, `npm run dev` starts the backend and Vite together;
Vite proxies `/api` requests to the backend. The Containerfile copies the compiled frontend
and TypeScript output into the runtime image.
