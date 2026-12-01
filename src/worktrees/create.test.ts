import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { CONFIG_PATH, ConfigError, findProjectRoot } from "../core/config.js";
import { createClaimWorktree, ensureEpicWorktree, readManagedCheckout } from "./index.js";
import { createWorktreeTestHarness, git } from "./test-helpers.js";

const harness = createWorktreeTestHarness();
beforeAll(() => harness.setupAll());
afterEach(() => harness.teardownEach());
afterAll(() => harness.teardownAll());

async function fixture() {
  const { dir, root } = await harness.initGitRepo();
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    repo_name: "fixture",
    layout: "monorepo",
  });
  await mkdir(join(root, ".catenext"));
  await writeFile(join(root, CONFIG_PATH), JSON.stringify(config));
  return { dir, root, config };
}

const managed = { managedWorktree: true };

it("inherits primary config from an epic checkout on integration, task and detached HEADs", async () => {
  const { dir, root, config } = await fixture();
  const path = join(dir, "epic");
  const { integrationBranch, marker } = await ensureEpicWorktree(root, {
    config,
    epicId: randomUUID(),
    baseBranch: "main",
    path,
  });
  expect(git(path, "branch", "--show-current")).toBe(integrationBranch);
  expect(marker).toMatchObject({
    kind: "epic",
    project_id: config.project_id,
    repo: config.repo_name,
  });
  await expect(readManagedCheckout(path)).resolves.toEqual({ primary: root, marker });
  await expect(findProjectRoot(path, managed)).resolves.toBe(root);

  git(path, "switch", "-c", "feat/task");
  await expect(findProjectRoot(path, managed)).resolves.toBe(root);

  git(path, "switch", "--detach", integrationBranch);
  await expect(findProjectRoot(path, managed)).resolves.toBe(root);
});

it("inherits primary config from a task checkout only on its marker branch", async () => {
  const { dir, root, config } = await fixture();
  const path = join(dir, "task");
  const { mark, marker } = await createClaimWorktree(
    root,
    root,
    config,
    randomUUID(),
    randomUUID(),
    {
      path,
      branch: "feat/task",
      base: "main",
    },
  );
  await mark();
  await expect(readManagedCheckout(path)).resolves.toEqual({ primary: root, marker });
  await expect(findProjectRoot(path, managed)).resolves.toBe(root);

  git(path, "switch", "-c", "feat/other");
  await expect(readManagedCheckout(path)).resolves.toBeNull();
  await expect(findProjectRoot(path, managed)).resolves.toBeNull();
});

it.each(["project_id", "repo_name"] as const)(
  "rejects epic config inheritance with mismatched %s",
  async (field) => {
    const { dir, root, config } = await fixture();
    const path = join(dir, "epic");
    await ensureEpicWorktree(root, { config, epicId: randomUUID(), baseBranch: "main", path });
    await writeFile(join(root, CONFIG_PATH), JSON.stringify({ ...config, [field]: randomUUID() }));
    await expect(findProjectRoot(path, managed)).rejects.toThrow(ConfigError);
  },
);
