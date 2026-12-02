import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const optionalEnvString = z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? undefined : value,
  z.string().trim().min(1).optional()
);

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_PATH: z.string().default("./data/orchestrator.sqlite"),
  SECRETS_DATABASE_PATH: z.string().default("./data/identity-secrets.sqlite"),
  IDENTITY_CATALOG_PATH: z.string().default("./identity-catalog"),
  INSTANCE_ROOT: z.string().default("./instances"),
  HOST_INSTANCE_ROOT: z.string().optional(),
  HOST_SSH_SECRETS_DIR: z.string().optional(),
  SSH_SECRETS_DIR: z.string().default("/run/secrets/ssh"),
  CONTAINER_RUNTIME: z.enum(["docker", "podman"]).default("docker"),
  DOCKER_SOCKET_PATH: z.string().default("/var/run/docker.sock"),
  AGENT_IMAGE: z.string().default("docker/sandbox-templates:opencode"),
  OPENCODE_PORT: z.coerce.number().int().positive().default(4096),
  AGENT_STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  CONTAINER_NETWORK: z.string().optional(),
  AGENT_MCP_URL: z.string().url().default("http://orchestrator:3000/mcp"),
  AGENT_MEMORY_LIMIT: z.string().default("2g"),
  AGENT_NANO_CPUS: z.coerce.number().int().positive().default(2_000_000_000),
  AUTONOMY_TICK_MS: z.coerce.number().int().positive().default(60_000),
  AUTONOMY_ENABLED: z.string().default("true"),
  AGENT_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().nonnegative().max(2_592_000).default(1_800),
  TELEGRAM_BOT_TOKEN: optionalEnvString,
  TELEGRAM_OWNER_USER_ID: z.preprocess(
    value => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().regex(/^[1-9]\d*$/).optional()
  ),
  TELEGRAM_MESSAGE_FORMAT_MODE: z.enum(["markdown", "raw"]).default("markdown"),
  DIFF_SHARE_FILE: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  DIFF_FILE_MAX_KB: z.coerce.number().int().positive().max(51_200).default(100),
  TRANSCRIPTION_API_KEY: optionalEnvString,
  TRANSCRIPTION_API_BASE_URL: z.preprocess(
    value => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().trim().url().optional()
  ),
  TRANSCRIPTION_MODEL: z.string().trim().min(1).default("whisper-1"),
  ADMIN_PASSWORD: z.string().min(24).optional(),
  ADMIN_SECRET_FILE: z.string().min(1).optional()
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment: ${parsed.error.message}`);
}
if (Boolean(parsed.data.TRANSCRIPTION_API_KEY) !== Boolean(parsed.data.TRANSCRIPTION_API_BASE_URL)) {
  throw new Error("TRANSCRIPTION_API_KEY and TRANSCRIPTION_API_BASE_URL must be configured together");
}
if (Boolean(parsed.data.TELEGRAM_BOT_TOKEN) !== Boolean(parsed.data.TELEGRAM_OWNER_USER_ID)) {
  throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_USER_ID must be configured together");
}

function readAdminSecretFile(file: string): string {
  const resolved = path.resolve(file);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error("ADMIN_SECRET_FILE must point to a regular file");
  const password = fs.readFileSync(resolved, "utf8").replace(/\r?\n$/, "");
  if (password.length < 24) throw new Error("ADMIN_SECRET_FILE must contain at least 24 characters");
  return password;
}

const adminPassword = parsed.data.ADMIN_PASSWORD
  ?? (parsed.data.ADMIN_SECRET_FILE ? readAdminSecretFile(parsed.data.ADMIN_SECRET_FILE) : undefined);
const databasePath = path.resolve(parsed.data.DATABASE_PATH);
const secretsDatabasePath = path.resolve(parsed.data.SECRETS_DATABASE_PATH);
if (databasePath === secretsDatabasePath) {
  throw new Error("SECRETS_DATABASE_PATH must differ from DATABASE_PATH");
}
const configuredInstanceRoot = path.resolve(parsed.data.INSTANCE_ROOT);
const hostInstanceRoot = path.resolve(parsed.data.HOST_INSTANCE_ROOT ?? parsed.data.INSTANCE_ROOT);

export const config = {
  ...parsed.data,
  ADMIN_PASSWORD: adminPassword,
  autonomyEnabled: parsed.data.AUTONOMY_ENABLED.toLowerCase() === "true",
  databasePath,
  secretsDatabasePath,
  identityCatalogPath: path.resolve(parsed.data.IDENTITY_CATALOG_PATH),
  instanceRoot: process.platform === "win32" ? hostInstanceRoot : configuredInstanceRoot,
  hostInstanceRoot,
  hostSshSecretsDir: path.resolve(parsed.data.HOST_SSH_SECRETS_DIR ?? parsed.data.SSH_SECRETS_DIR),
  sshSecretsDir: path.resolve(parsed.data.SSH_SECRETS_DIR)
};

export function telegramConfigured(): boolean {
  return Boolean(config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_OWNER_USER_ID);
}
