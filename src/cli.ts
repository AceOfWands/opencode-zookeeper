import { IdentityCatalog } from "./identity/catalog.js";
import { IdentityEnvironmentSecrets } from "./identity/environment-secrets.js";
import { SecretVault } from "./secrets/vault.js";
import { config } from "./config.js";

const catalog = new IdentityCatalog();
const command = process.argv[2] ?? "list";
if (command === "list") {
  console.log(JSON.stringify(await catalog.list(), null, 2));
} else if (command === "validate") {
  const id = process.argv[3];
  if (!id) throw new Error("Usage: npm run identity:validate -- <identity-id>");
  const identity = await catalog.resolve(id);
  const vault = config.ADMIN_PASSWORD
    ? new SecretVault(config.secretsDatabasePath, config.ADMIN_PASSWORD)
    : undefined;
  try {
    new IdentityEnvironmentSecrets(vault).resolve(identity.manifest.environment ?? {});
    console.log(JSON.stringify({ valid: true, id, version: identity.manifest.version, fingerprint: identity.fingerprint }, null, 2));
  } finally {
    vault?.close();
  }
} else {
  throw new Error(`Unknown command: ${command}`);
}
