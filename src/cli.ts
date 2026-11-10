import { IdentityCatalog } from "./identity/catalog.js";

const catalog = new IdentityCatalog();
const command = process.argv[2] ?? "list";
if (command === "list") {
  console.log(JSON.stringify(await catalog.list(), null, 2));
} else if (command === "validate") {
  const id = process.argv[3];
  if (!id) throw new Error("Usage: npm run identity:validate -- <identity-id>");
  const identity = await catalog.resolve(id);
  console.log(JSON.stringify({ valid: true, id, version: identity.manifest.version, fingerprint: identity.fingerprint }, null, 2));
} else {
  throw new Error(`Unknown command: ${command}`);
}
