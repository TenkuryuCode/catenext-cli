import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  graphNeighbors,
  indexProjectGraph,
  loadGoModule,
  parseImports,
  resolveImport,
  symbolSearch,
} from "../db/graph-index.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("PHP PSR-4, Python relative imports, SFC graph & standalone WAL cleanup", () => {
  it("parses PHP use statements and resolves composer.json PSR-4 within realRoot boundaries", async () => {
    const outside = await mkdtemp(join(tmpdir(), "catenext-php-outside-"));
    try {
      await mkdir(join(ctx.root, "app/Http/Controllers"), { recursive: true });
      await mkdir(join(ctx.root, "app/Models"), { recursive: true });
      await mkdir(join(ctx.root, "app/Services"), { recursive: true });
      await mkdir(join(ctx.root, "tests/Unit"), { recursive: true });
      await writeFile(join(outside, "Secret.php"), "<?php\nnamespace Outside;\nclass Secret {}\n");

      await writeFile(
        join(ctx.root, "composer.json"),
        JSON.stringify({
          autoload: {
            "psr-4": {
              "App\\": "app/",
              "Escape\\": "../outside/",
            },
          },
          "autoload-dev": {
            "psr-4": {
              "Tests\\": ["tests/"],
            },
          },
        }),
      );

      const controllerPhp = [
        "<?php",
        "namespace App\\Http\\Controllers;",
        "use App\\Models\\User;",
        "use App\\Services\\{BillingService, AuditLogger as Logger};",
        "use function App\\Helpers\\formatCurrency;",
        "use Symfony\\Component\\HttpFoundation\\Request;",
        "use Escape\\Secret;",
        "class UserController {",
        "  public function index() {",
        "    $fn = function () use ($a) { return $a; };",
        "  }",
        "}",
      ].join("\n");

      expect(parseImports(controllerPhp, ".php")).toEqual([
        "App\\Services\\BillingService",
        "App\\Services\\AuditLogger",
        "App\\Models\\User",
        "Symfony\\Component\\HttpFoundation\\Request",
        "Escape\\Secret",
      ]);

      await writeFile(join(ctx.root, "app/Http/Controllers/UserController.php"), controllerPhp);
      await writeFile(
        join(ctx.root, "app/Models/User.php"),
        "<?php\nnamespace App\\Models;\nclass User {}\n",
      );
      await writeFile(
        join(ctx.root, "app/Services/BillingService.php"),
        "<?php\nnamespace App\\Services;\nclass BillingService {}\n",
      );
      await writeFile(
        join(ctx.root, "app/Services/AuditLogger.php"),
        "<?php\nnamespace App\\Services;\nclass AuditLogger {}\n",
      );
      await writeFile(
        join(ctx.root, "tests/Unit/UserTest.php"),
        "<?php\nnamespace Tests\\Unit;\nuse App\\Models\\User;\nclass UserTest {}\n",
      );

      // Symlinked PHP class inside app/Models pointing outside ctx.root must be rejected
      try {
        await symlink(join(outside, "Secret.php"), join(ctx.root, "app/Models/Leaked.php"));
      } catch (error) {
        if (
          !(
            process.platform === "win32" &&
            error instanceof Error &&
            "code" in error &&
            error.code === "EPERM"
          )
        ) {
          throw error;
        }
      }
      expect(
        resolveImport(
          join(ctx.root, "app/Http/Controllers/UserController.php"),
          "App\\Models\\Leaked",
          ctx.root,
        ),
      ).toBeNull();
      expect(
        resolveImport(
          join(ctx.root, "app/Http/Controllers/UserController.php"),
          "Escape\\Secret",
          ctx.root,
        ),
      ).toBeNull();

      const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
      expect(res.files).toBe(5);
      expect(res.edges).toBe(4);

      expect(
        graphNeighbors(ctx.dbPath, ctx.projectId, "app/Http/Controllers/UserController.php", 10, 1),
      ).toEqual([
        {
          kind: "imports",
          from: "app/Http/Controllers/UserController.php",
          to: "app/Services/BillingService.php",
          label: "app/Services/BillingService.php",
        },
        {
          kind: "imports",
          from: "app/Http/Controllers/UserController.php",
          to: "app/Services/AuditLogger.php",
          label: "app/Services/AuditLogger.php",
        },
        {
          kind: "imports",
          from: "app/Http/Controllers/UserController.php",
          to: "app/Models/User.php",
          label: "app/Models/User.php",
        },
      ]);

      expect(graphNeighbors(ctx.dbPath, ctx.projectId, "tests/Unit/UserTest.php", 10, 1)).toEqual([
        {
          kind: "imports",
          from: "tests/Unit/UserTest.php",
          to: "app/Models/User.php",
          label: "app/Models/User.php",
        },
      ]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("indexes Vue, Svelte, Python relative imports, Java, and Kotlin files and checkpoints standalone WAL", async () => {
    await mkdir(join(ctx.root, "web"), { recursive: true });
    await mkdir(join(ctx.root, "py/pkg"), { recursive: true });
    await mkdir(join(ctx.root, "jvm"), { recursive: true });

    await writeFile(
      join(ctx.root, "web/App.vue"),
      '<script setup lang="ts">\nimport Card from "./Card.svelte";\nexport function mountApp() {}\n</script>\n',
    );
    await writeFile(
      join(ctx.root, "web/Card.svelte"),
      '<script lang="ts">\nexport interface CardState { open: boolean; }\n</script>\n',
    );
    await writeFile(
      join(ctx.root, "py/pkg/runner.py"),
      "from .helper import run_step\ndef start_runner():\n  return run_step()\n",
    );
    await writeFile(join(ctx.root, "py/pkg/helper.py"), "def run_step():\n  return 1\n");
    await writeFile(
      join(ctx.root, "jvm/Main.java"),
      "public class Main {\n  public static void runJava() {}\n}\n",
    );
    await writeFile(join(ctx.root, "jvm/App.kt"), "class KotlinApp {\n  fun bootKotlin() {}\n}\n");

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(6);

    // Standalone WAL sidecars are checkpointed & cleaned up
    expect(existsSync(`${ctx.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${ctx.dbPath}-shm`)).toBe(false);

    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "web/App.vue", 10, 1)).toEqual([
      {
        kind: "imports",
        from: "web/App.vue",
        to: "web/Card.svelte",
        label: "web/Card.svelte",
      },
    ]);
    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "py/pkg/runner.py", 10, 1)).toEqual([
      {
        kind: "imports",
        from: "py/pkg/runner.py",
        to: "py/pkg/helper.py",
        label: "py/pkg/helper.py",
      },
    ]);

    expect(symbolSearch(ctx.dbPath, ctx.projectId, "mountApp", 10)).toHaveLength(1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "CardState", 10)).toHaveLength(1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "runJava", 10)).toHaveLength(1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "bootKotlin", 10)).toHaveLength(1);

    expect(existsSync(`${ctx.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${ctx.dbPath}-shm`)).toBe(false);
  });
});

describe("Go, Rust & Python local import resolution", () => {
  it("parses Go imports and resolves go.mod local packages without dangling stdlib edges", async () => {
    const outside = await mkdtemp(join(tmpdir(), "catenext-go-outside-"));
    try {
      await mkdir(join(ctx.root, "cmd/api"), { recursive: true });
      await mkdir(join(ctx.root, "internal/auth"), { recursive: true });
      await mkdir(join(ctx.root, "pkg/types"), { recursive: true });
      await writeFile(join(outside, "leak.go"), "package auth\nfunc Leak() {}\n");

      await writeFile(
        join(ctx.root, "go.mod"),
        ["// comment", "module example.com/myapp // trailing comment", "", "go 1.23.0", ""].join(
          "\n",
        ),
      );
      expect(loadGoModule(ctx.root)).toBe("example.com/myapp");

      const mainGo = [
        "package main",
        "",
        "import (",
        '\t"fmt"',
        '\t_ "net/http/pprof"',
        '\tauth "example.com/myapp/internal/auth" // local',
        '\t/* block */ . "example.com/myapp/pkg/types"',
        '\t"github.com/external/pkg"',
        ")",
        'import "example.com/myapp/internal/missing"',
        '// import "example.com/myapp/commented"',
        "",
        "func main() { _ = auth.Verify; fmt.Println() }",
      ].join("\n");

      expect(parseImports(mainGo, ".go")).toEqual([
        "fmt",
        "net/http/pprof",
        "example.com/myapp/internal/auth",
        "example.com/myapp/pkg/types",
        "github.com/external/pkg",
        "example.com/myapp/internal/missing",
      ]);

      await writeFile(join(ctx.root, "cmd/api/main.go"), mainGo);
      await writeFile(
        join(ctx.root, "internal/auth/auth.go"),
        "package auth\nfunc Verify() bool { return true }\n",
      );
      await writeFile(
        join(ctx.root, "internal/auth/tokens.go"),
        'package auth\nfunc IssueToken() string { return "t" }\n',
      );
      await writeFile(
        join(ctx.root, "internal/auth/auth_test.go"),
        'package auth\nimport "testing"\nfunc TestVerify(t *testing.T) {}\n',
      );
      await writeFile(join(ctx.root, "pkg/types/user.go"), "package types\ntype User struct{}\n");

      try {
        await symlink(join(outside, "leak.go"), join(ctx.root, "internal/auth/leak.go"));
      } catch (error) {
        if (
          !(
            process.platform === "win32" &&
            error instanceof Error &&
            "code" in error &&
            error.code === "EPERM"
          )
        ) {
          throw error;
        }
      }

      expect(resolveImport(join(ctx.root, "cmd/api/main.go"), "fmt", ctx.root)).toBeNull();
      expect(
        resolveImport(
          join(ctx.root, "cmd/api/main.go"),
          "example.com/myapp/internal/auth",
          ctx.root,
        ),
      ).toBe("internal/auth/auth.go");
      expect(
        resolveImport(
          join(ctx.root, "cmd/api/main.go"),
          "example.com/myapp/internal/missing",
          ctx.root,
        ),
      ).toBeNull();

      const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
      expect(res.files).toBe(5);
      expect(res.edges).toBe(3);

      expect(graphNeighbors(ctx.dbPath, ctx.projectId, "cmd/api/main.go", 10, 1)).toEqual([
        {
          kind: "imports",
          from: "cmd/api/main.go",
          to: "internal/auth/auth.go",
          label: "internal/auth/auth.go",
        },
        {
          kind: "imports",
          from: "cmd/api/main.go",
          to: "internal/auth/tokens.go",
          label: "internal/auth/tokens.go",
        },
        {
          kind: "imports",
          from: "cmd/api/main.go",
          to: "pkg/types/user.go",
          label: "pkg/types/user.go",
        },
      ]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("parses and resolves Rust mod, crate::, super::, and self:: imports within ctx.root boundaries", async () => {
    await mkdir(join(ctx.root, "src/routes/users"), { recursive: true });
    await mkdir(join(ctx.root, "src/parent"), { recursive: true });
    await writeFile(join(ctx.root, "Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\n');

    const libRs = [
      "mod config;",
      "pub mod routes;",
      "pub(crate) mod parent;",
      "mod inline_only {",
      "  pub fn stay_inline() {}",
      "}",
      "// mod commented_out;",
      'const TEXT: &str = "use crate::fake;";',
      "pub struct AppState;",
    ].join("\n");

    expect(parseImports(libRs, ".rs")).toEqual(["mod::config", "mod::routes", "mod::parent"]);

    const routesModRs = [
      "pub mod users;",
      "use crate::config::Settings;",
      "use crate::routes::users::{self, list::{self, Handler as ListHandler}};",
      "use super::AppState;",
      "use std::collections::HashMap;",
    ].join("\n");

    expect(parseImports(routesModRs, ".rs")).toEqual([
      "mod::users",
      "crate::config::Settings",
      "crate::routes::users",
      "crate::routes::users::list",
      "crate::routes::users::list::Handler",
      "super::AppState",
    ]);

    const usersModRs = [
      "pub mod list;",
      "use self::list::Handler;",
      "use super::super::config::Settings;",
      "use serde::Serialize;",
    ].join("\n");

    const parentRs = [
      "mod child;",
      "use self::child::ChildItem;",
      "use super::config::Settings;",
    ].join("\n");

    await writeFile(join(ctx.root, "src/lib.rs"), libRs);
    await writeFile(join(ctx.root, "src/config.rs"), "pub struct Settings;\n");
    await writeFile(join(ctx.root, "src/routes/mod.rs"), routesModRs);
    await writeFile(join(ctx.root, "src/routes/users/mod.rs"), usersModRs);
    await writeFile(join(ctx.root, "src/routes/users/list.rs"), "pub struct Handler;\n");
    await writeFile(join(ctx.root, "src/parent.rs"), parentRs);
    await writeFile(join(ctx.root, "src/parent/child.rs"), "pub struct ChildItem;\n");

    expect(resolveImport(join(ctx.root, "src/lib.rs"), "mod::config", ctx.root)).toBe(
      "src/config.rs",
    );
    expect(resolveImport(join(ctx.root, "src/lib.rs"), "mod::routes", ctx.root)).toBe(
      "src/routes/mod.rs",
    );
    expect(resolveImport(join(ctx.root, "src/lib.rs"), "mod::missing", ctx.root)).toBeNull();
    expect(resolveImport(join(ctx.root, "src/parent.rs"), "mod::child", ctx.root)).toBe(
      "src/parent/child.rs",
    );
    expect(resolveImport(join(ctx.root, "src/routes/mod.rs"), "super::AppState", ctx.root)).toBe(
      "src/lib.rs",
    );
    expect(
      resolveImport(
        join(ctx.root, "src/routes/users/mod.rs"),
        "super::super::config::Settings",
        ctx.root,
      ),
    ).toBe("src/config.rs");
    expect(
      resolveImport(join(ctx.root, "src/routes/mod.rs"), "std::collections::HashMap", ctx.root),
    ).toBeNull();

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(7);

    const libNeighbors = graphNeighbors(ctx.dbPath, ctx.projectId, "src/lib.rs", 10, 1);
    expect(libNeighbors).toHaveLength(4);
    expect(libNeighbors).toEqual(
      expect.arrayContaining([
        { kind: "imports", from: "src/lib.rs", to: "src/config.rs", label: "src/config.rs" },
        {
          kind: "imports",
          from: "src/lib.rs",
          to: "src/routes/mod.rs",
          label: "src/routes/mod.rs",
        },
        { kind: "imports", from: "src/lib.rs", to: "src/parent.rs", label: "src/parent.rs" },
        { kind: "imports", from: "src/routes/mod.rs", to: "src/lib.rs", label: "src/lib.rs" },
      ]),
    );

    const parentNeighbors = graphNeighbors(ctx.dbPath, ctx.projectId, "src/parent.rs", 10, 1);
    expect(parentNeighbors).toHaveLength(3);
    expect(parentNeighbors).toEqual(
      expect.arrayContaining([
        {
          kind: "imports",
          from: "src/parent.rs",
          to: "src/parent/child.rs",
          label: "src/parent/child.rs",
        },
        { kind: "imports", from: "src/parent.rs", to: "src/config.rs", label: "src/config.rs" },
        { kind: "imports", from: "src/lib.rs", to: "src/parent.rs", label: "src/parent.rs" },
      ]),
    );

    const usersNeighbors = graphNeighbors(
      ctx.dbPath,
      ctx.projectId,
      "src/routes/users/mod.rs",
      10,
      1,
    );
    expect(usersNeighbors).toHaveLength(3);
    expect(usersNeighbors).toEqual(
      expect.arrayContaining([
        {
          kind: "imports",
          from: "src/routes/users/mod.rs",
          to: "src/routes/users/list.rs",
          label: "src/routes/users/list.rs",
        },
        {
          kind: "imports",
          from: "src/routes/users/mod.rs",
          to: "src/config.rs",
          label: "src/config.rs",
        },
        {
          kind: "imports",
          from: "src/routes/mod.rs",
          to: "src/routes/users/mod.rs",
          label: "src/routes/users/mod.rs",
        },
      ]),
    );
  });

  it("parses and resolves Python package and relative imports while ignoring stdlib/third-party", async () => {
    await mkdir(join(ctx.root, "pkg/util"), { recursive: true });
    await mkdir(join(ctx.root, "pkg/sub"), { recursive: true });

    const mainPy = [
      "import json, pkg.util as pu",
      "import pytest",
      "from pkg.sub import fn",
      "from .local import local_fn",
      "from os.path import join",
      "",
      "def run():",
      "  return fn()",
    ].join("\n");

    expect(parseImports(mainPy, ".py")).toEqual([
      "./local",
      "pkg.sub",
      "os.path",
      "json",
      "pkg.util",
      "pytest",
    ]);

    await writeFile(join(ctx.root, "pkg/__init__.py"), "");
    await writeFile(join(ctx.root, "pkg/main.py"), mainPy);
    await writeFile(join(ctx.root, "pkg/local.py"), "def local_fn():\n  return 1\n");
    await writeFile(join(ctx.root, "pkg/sub.py"), "def fn():\n  return 2\n");
    await writeFile(join(ctx.root, "pkg/util/__init__.py"), "def util_fn():\n  return 3\n");
    await writeFile(join(ctx.root, "pkg/sub/nested.py"), "from ..util import util_fn\n");

    expect(resolveImport(join(ctx.root, "pkg/main.py"), "json", ctx.root)).toBeNull();
    expect(resolveImport(join(ctx.root, "pkg/main.py"), "pytest", ctx.root)).toBeNull();
    expect(resolveImport(join(ctx.root, "pkg/main.py"), "pkg.sub", ctx.root)).toBe("pkg/sub.py");
    expect(resolveImport(join(ctx.root, "pkg/main.py"), "pkg.util", ctx.root)).toBe(
      "pkg/util/__init__.py",
    );
    expect(resolveImport(join(ctx.root, "pkg/main.py"), "./local", ctx.root)).toBe("pkg/local.py");
    expect(resolveImport(join(ctx.root, "pkg/sub/nested.py"), "../util", ctx.root)).toBe(
      "pkg/util/__init__.py",
    );

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(6);
    expect(res.edges).toBe(4);

    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "pkg/main.py", 10, 1)).toEqual([
      { kind: "imports", from: "pkg/main.py", to: "pkg/local.py", label: "pkg/local.py" },
      { kind: "imports", from: "pkg/main.py", to: "pkg/sub.py", label: "pkg/sub.py" },
      {
        kind: "imports",
        from: "pkg/main.py",
        to: "pkg/util/__init__.py",
        label: "pkg/util/__init__.py",
      },
    ]);
    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "pkg/sub/nested.py", 10, 1)).toEqual([
      {
        kind: "imports",
        from: "pkg/sub/nested.py",
        to: "pkg/util/__init__.py",
        label: "pkg/util/__init__.py",
      },
    ]);
  });
});
