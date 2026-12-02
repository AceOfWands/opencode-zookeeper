import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const originalAdminPassword = process.env.ADMIN_PASSWORD;
const originalAdminSecretFile = process.env.ADMIN_SECRET_FILE;
let tempRoot: string | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  if (originalAdminPassword === undefined) delete process.env.ADMIN_PASSWORD;
  else process.env.ADMIN_PASSWORD = originalAdminPassword;
  if (originalAdminSecretFile === undefined) delete process.env.ADMIN_SECRET_FILE;
  else process.env.ADMIN_SECRET_FILE = originalAdminSecretFile;
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

it("defaults to sharing diff files and validates the summary-only setting", async () => {
  vi.stubEnv("DIFF_SHARE_FILE", undefined);
  vi.resetModules();
  expect((await import("../src/config.js")).config.DIFF_SHARE_FILE).toBe(true);

  vi.stubEnv("DIFF_SHARE_FILE", "false");
  vi.resetModules();
  expect((await import("../src/config.js")).config.DIFF_SHARE_FILE).toBe(false);

  vi.stubEnv("DIFF_SHARE_FILE", "invalid");
  vi.resetModules();
  await expect(import("../src/config.js")).rejects.toThrow("Invalid environment");
});

it("loads the orchestrator password from ADMIN_SECRET_FILE", async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "admin-secret-"));
  const password = "a-long-password-from-a-secret-file";
  const file = path.join(tempRoot, "admin-password");
  await fs.writeFile(file, `${password}\n`, { mode: 0o600 });
  delete process.env.ADMIN_PASSWORD;
  process.env.ADMIN_SECRET_FILE = file;
  vi.resetModules();

  const { config } = await import("../src/config.js");
  expect(config.ADMIN_PASSWORD).toBe(password);
});

it("uses ADMIN_PASSWORD before ADMIN_SECRET_FILE when both are supplied", async () => {
  process.env.ADMIN_PASSWORD = "a-long-password-from-the-environment";
  process.env.ADMIN_SECRET_FILE = path.join(os.tmpdir(), "nonexistent-admin-password");
  vi.resetModules();

  const { config } = await import("../src/config.js");
  expect(config.ADMIN_PASSWORD).toBe(process.env.ADMIN_PASSWORD);
});
