import { readFile } from "node:fs/promises";
import type { z } from "zod";
import { HUMAN_APPROVAL_COMMANDS } from "../../core/approval-policy.js";
import { ConfigError, findProjectRoot, readConfig } from "../../core/config.js";
import { describeRedactions, scrubDeep } from "../../core/scrubber.js";
import { LocalService } from "../../service/index.js";

export class PlanningInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanningInputError";
  }
}

/** Post-create hint: humans approve DRAFT tasks themselves via the snapshot-gated command. */
export function draftCreatedMessage(count: number): string {
  return `\n✓ ${count} task diajukan sebagai DRAFT. Tinjau kartu persetujuan lewat \`catenext brief\`, lalu setujui sendiri di terminal Anda dengan \`${HUMAN_APPROVAL_COMMANDS.approve_plan} <id> --if-snapshot <approval_snapshot>\` sebelum agen bisa mengambilnya.`;
}

export async function requireRoot(managedWorktree = false): Promise<string> {
  const root = await findProjectRoot(undefined, { managedWorktree });
  if (!root) {
    throw new ConfigError(
      "Tidak ada .catenext/config.yaml di folder ini atau induknya. Jalankan `catenext init` dulu.",
    );
  }
  return root;
}

export async function cliService(
  root?: string,
  options: { readOnly?: boolean } = {},
): Promise<LocalService> {
  const repoRoot = root ?? (await requireRoot(true));
  return new LocalService(repoRoot, await readConfig(repoRoot), "human", {
    readOnly: options.readOnly,
  });
}

/** Sensor secret lalu validasi ulang dengan skema yang sama seperti tool MCP. */
export function prepare<S extends z.ZodType>(
  schema: S,
  input: unknown,
  keep: string[],
): z.output<S> {
  const scrubbed = scrubDeep(input, new Set(keep));
  if (scrubbed.total > 0) console.error(`! ${describeRedactions(scrubbed)}`);
  const parsed = schema.safeParse(scrubbed.value);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) =>
      i.path[0] === "lease_id"
        ? "  - --lease wajib: ambil nilai lease_id dari `catenext claim <task_id>`."
        : `  - ${i.path.join(".") || "(root)"}: ${i.message}`,
    );
    throw new PlanningInputError(`Input tidak valid:\n${lines.join("\n")}`);
  }
  return parsed.data;
}

export async function readJsonInput(file: string): Promise<unknown> {
  let raw: string;
  try {
    raw =
      file === "-"
        ? await new Promise<string>((res, rej) => {
            let data = "";
            process.stdin.setEncoding("utf8");
            process.stdin.on("data", (c) => {
              data += c;
            });
            process.stdin.on("end", () => res(data));
            process.stdin.on("error", rej);
          })
        : await readFile(file, "utf8");
  } catch (err) {
    throw new PlanningInputError(`Tidak bisa membaca ${file}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new PlanningInputError(`${file} bukan JSON yang valid.`);
  }
}
