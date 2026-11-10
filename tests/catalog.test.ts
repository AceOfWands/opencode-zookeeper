import { describe, it, expect } from "vitest";
import { IdentityCatalog } from "../src/identity/catalog.js";

describe("IdentityCatalog", () => {
  it("loads and validates the sample identity", async () => {
    const catalog = new IdentityCatalog("identity-catalog");
    const identity = await catalog.resolve("software-architect");
    expect(identity.manifest.name).toBe("Software Architect");
    expect(identity.skills.map(s => s.name)).toContain("architecture-review");
    expect(identity.fingerprint).toHaveLength(64);
  });
});
