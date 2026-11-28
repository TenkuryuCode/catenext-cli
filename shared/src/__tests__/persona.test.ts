import { describe, expect, it } from "vitest";
import { getPersonaPermission, isReadVerifyPersona } from "../index.js";

describe("persona capability classification", () => {
  it.each([
    { alias: "rev", role: "reviewer" },
    { alias: "reviewer", role: "qa" },
    { alias: "scribe", role: "docs" },
    { alias: "doc-writer", role: "scribe" },
    { alias: "docs", role: "writer" },
    { alias: "arch", role: "architect" },
    { alias: "architect", role: "lead" },
    { alias: "ARCH", role: "Architect" },
  ])("classifies $alias ($role) as read/verify", (persona) => {
    expect(isReadVerifyPersona(persona)).toBe(true);
    expect(getPersonaPermission(persona)).toBe("read/verify");
  });

  it.each([
    { alias: "be", role: "backend" },
    { alias: "fe", role: "frontend" },
    { alias: "qa", role: "testing" },
    { alias: "devops", role: "infra" },
  ])("classifies $alias ($role) as write", (persona) => {
    expect(isReadVerifyPersona(persona)).toBe(false);
    expect(getPersonaPermission(persona)).toBe("write");
  });
});
