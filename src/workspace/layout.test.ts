import { describe, expect, it } from "vitest";
import { ConfigError } from "../core/config.js";
import type { KnownPersona, ProjectRequirements } from "../init/answers.js";
import { buildLayoutSetup, parseLayoutChoice } from "../init/interview-setup.js";
import { buildRepoLayoutPlan, resolveTaskWorkdir } from "./layout.js";

const REAL_PERSONAS: KnownPersona[] = [
  { alias: "be", role: "backend" },
  { alias: "fe", role: "frontend" },
  { alias: "android", role: "android" },
  { alias: "reviewer", role: "reviewer" },
];

const STACK_AWARE_PERSONAS: KnownPersona[] = [
  { alias: "backend-dev", role: "backend" },
  { alias: "frontend-dev", role: "frontend" },
  { alias: "mobile-dev", role: "android" },
  { alias: "qa", role: "qa" },
];

describe("buildLayoutSetup & parseLayoutChoice", () => {
  it("explains explicit monorepo vs polyrepo trade-offs and recommends based on requirements", () => {
    const multiTargetReq: ProjectRequirements = {
      schema_version: 1,
      targets: ["web", "api"],
      experience: "intermediate",
      team_size: "small",
      needs: { seo: false, offline: false },
      deploy: "undecided",
      confirmed: true,
    };
    const multiSetup = buildLayoutSetup(multiTargetReq);
    expect(multiSetup.step).toBe("layout");
    expect(multiSetup.recommended_ids).toEqual(["monorepo"]);

    const mono = multiSetup.options.find((o) => o.id === "monorepo");
    const poly = multiSetup.options.find((o) => o.id === "polyrepo");
    expect(mono?.recommended).toBe(true);
    expect(mono?.tradeoff).toContain("packages/shared");
    expect(mono?.characteristics).toEqual(
      expect.arrayContaining([
        expect.stringContaining("workspace"),
        expect.stringContaining("packages/shared"),
        expect.stringContaining("CI per path"),
        expect.stringContaining("folder_map"),
      ]),
    );

    expect(poly?.recommended).toBe(false);
    expect(poly?.tradeoff).toContain("manage_roots");
    expect(poly?.characteristics).toEqual(
      expect.arrayContaining([
        expect.stringContaining("satu repo per target"),
        expect.stringContaining("manage_roots"),
        expect.stringContaining("OpenAPI/Resource"),
        expect.stringContaining("owner per repo"),
      ]),
    );

    const largeTeamSetup = buildLayoutSetup({ ...multiTargetReq, team_size: "large" });
    expect(largeTeamSetup.recommended_ids).toEqual(["polyrepo"]);
  });

  it("parses explicit layout choices and rejects invalid values", () => {
    expect(parseLayoutChoice("monorepo")).toBe("monorepo");
    expect(parseLayoutChoice(" POLYREPO ")).toBe("polyrepo");
    expect(parseLayoutChoice("recommended", "monorepo")).toBe("monorepo");
    expect(parseLayoutChoice("default", "polyrepo")).toBe("polyrepo");
    expect(() => parseLayoutChoice("hybrid")).toThrow(/Layout repositori tidak dikenal/);
  });
});

describe("buildRepoLayoutPlan", () => {
  it("builds monorepo plan with workspace tool, packages/shared, per-path CI, and folder_map", () => {
    const plan = buildRepoLayoutPlan({
      layout: "monorepo",
      targets: ["web", "api", "apk"],
      knownPersonas: REAL_PERSONAS,
      workspaceTool: "turbo",
    });

    expect(plan).toEqual({
      layout: "monorepo",
      workspaceTool: "turbo",
      sharedPackage: {
        path: "packages/shared",
        ownerPersona: "be",
        purpose: expect.stringContaining("Kontrak tipe"),
      },
      ciStrategy: "per-path",
      folder_map: [
        { glob: "apps/web/**", persona: "fe" },
        { glob: "apps/api/**", persona: "be" },
        { glob: "apps/mobile/**", persona: "android" },
        { glob: "packages/shared/**", persona: "be" },
      ],
      roots: [],
    });
  });

  it("builds polyrepo plan with one repo per target, separate API contracts, and per-repo owners", () => {
    const plan = buildRepoLayoutPlan({
      layout: "polyrepo",
      targets: ["web", "api"],
      knownPersonas: REAL_PERSONAS,
      repoPaths: {
        web: "/tmp/repos/my-web",
        api: "/tmp/repos/my-api",
      },
      repoLabels: {
        web: "my-web",
        api: "my-api",
      },
    });

    expect(plan).toEqual({
      layout: "polyrepo",
      apiContractStrategy: "separate-openapi-resource",
      folder_map: [],
      roots: [
        {
          target: "web",
          label: "my-web",
          path: "/tmp/repos/my-web",
          ownerPersona: "fe",
          apiContract: expect.stringContaining("OpenAPI/Resource"),
        },
        {
          target: "api",
          label: "my-api",
          path: "/tmp/repos/my-api",
          ownerPersona: "be",
          apiContract: expect.stringContaining("OpenAPI/Resource"),
        },
      ],
    });
  });

  it("rejects unknown personas in monorepo folder_map and sharedOwner", () => {
    expect(() =>
      buildRepoLayoutPlan({
        layout: "monorepo",
        targets: ["web", "api"],
        knownPersonas: REAL_PERSONAS,
        folderMap: [
          { glob: "apps/web/**", persona: "fe" },
          { glob: "apps/api/**", persona: "ghost" },
        ],
      }),
    ).toThrow(ConfigError);

    expect(() =>
      buildRepoLayoutPlan({
        layout: "monorepo",
        targets: ["web", "api"],
        knownPersonas: [{ alias: "fe", role: "frontend" }],
      }),
    ).toThrow(/folder_map merujuk persona tak dikenal: be/);
  });

  it("rejects unknown personas in polyrepo repoOwners and missing repo paths", () => {
    expect(() =>
      buildRepoLayoutPlan({
        layout: "polyrepo",
        targets: ["web", "api"],
        knownPersonas: REAL_PERSONAS,
        repoPaths: { web: "/tmp/repos/web", api: "/tmp/repos/api" },
        repoOwners: { api: "unknown-be" },
      }),
    ).toThrow(/repo_owners merujuk persona tak dikenal: unknown-be/);

    expect(() =>
      buildRepoLayoutPlan({
        layout: "polyrepo",
        targets: ["web", "api"],
        knownPersonas: REAL_PERSONAS,
        repoPaths: { web: "/tmp/repos/web" },
      }),
    ).toThrow(/Path repo untuk target "api" wajib diisi/);
  });

  it("aligns monorepo owners with stack-aware personas (frontend-dev, backend-dev, mobile-dev, qa)", () => {
    const plan = buildRepoLayoutPlan({
      layout: "monorepo",
      targets: ["web", "api", "extension", "apk"],
      knownPersonas: STACK_AWARE_PERSONAS,
    });

    expect(plan.layout).toBe("monorepo");
    if (plan.layout !== "monorepo") return;
    expect(plan.sharedPackage.ownerPersona).toBe("backend-dev");
    expect(plan.folder_map).toEqual([
      { glob: "apps/web/**", persona: "frontend-dev" },
      { glob: "apps/api/**", persona: "backend-dev" },
      { glob: "apps/extension/**", persona: "frontend-dev" },
      { glob: "apps/mobile/**", persona: "mobile-dev" },
      { glob: "packages/shared/**", persona: "backend-dev" },
    ]);

    const qaSharedPlan = buildRepoLayoutPlan({
      layout: "monorepo",
      targets: ["web", "api"],
      knownPersonas: STACK_AWARE_PERSONAS,
      sharedOwner: "qa",
    });
    expect(qaSharedPlan.layout).toBe("monorepo");
    if (qaSharedPlan.layout !== "monorepo") return;
    expect(qaSharedPlan.sharedPackage.ownerPersona).toBe("qa");
    expect(qaSharedPlan.folder_map).toContainEqual({
      glob: "packages/shared/**",
      persona: "qa",
    });
  });

  it("aligns polyrepo owners with stack-aware personas and prefers stack-aware over legacy aliases", () => {
    const plan = buildRepoLayoutPlan({
      layout: "polyrepo",
      targets: ["web", "api", "apk"],
      knownPersonas: STACK_AWARE_PERSONAS,
      repoPaths: {
        web: "/tmp/repos/web",
        api: "/tmp/repos/api",
        apk: "/tmp/repos/mobile",
      },
      repoOwners: {
        apk: "mobile-dev",
      },
    });

    expect(plan.layout).toBe("polyrepo");
    if (plan.layout !== "polyrepo") return;
    expect(plan.roots.map((r) => ({ target: r.target, ownerPersona: r.ownerPersona }))).toEqual([
      { target: "web", ownerPersona: "frontend-dev" },
      { target: "api", ownerPersona: "backend-dev" },
      { target: "apk", ownerPersona: "mobile-dev" },
    ]);

    const mixedPlan = buildRepoLayoutPlan({
      layout: "monorepo",
      targets: ["web", "api", "apk"],
      knownPersonas: [...REAL_PERSONAS, ...STACK_AWARE_PERSONAS],
    });
    expect(mixedPlan.folder_map).toEqual([
      { glob: "apps/web/**", persona: "frontend-dev" },
      { glob: "apps/api/**", persona: "backend-dev" },
      { glob: "apps/mobile/**", persona: "mobile-dev" },
      { glob: "packages/shared/**", persona: "backend-dev" },
    ]);

    const customMobilePlan = buildRepoLayoutPlan({
      layout: "polyrepo",
      targets: ["apk"],
      knownPersonas: [{ alias: "rn-dev", role: "mobile" }],
      repoPaths: { apk: "/tmp/repos/mobile" },
    });
    expect(customMobilePlan.roots[0]?.ownerPersona).toBe("rn-dev");
  });
});

describe("resolveTaskWorkdir", () => {
  it("resolves a relative root path against the orchestrator root, not process.cwd", () => {
    const roots = [{ path: "../api", label: "api" }];
    expect(resolveTaskWorkdir("/work/hub", "api", roots)).toBe("../api");
    expect(resolveTaskWorkdir("/work/hub", "api", [{ path: "svc/api", label: "api" }])).toBe(
      "svc/api",
    );
  });
});
