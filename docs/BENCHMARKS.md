# Token Savings & Decision Speed Proof (v0.25.0)

This page shows **measured evidence** of how Catenext reduces token usage, eliminates wasted agent turns, and helps AI coding agents reach decisions faster — plus **how you can verify the numbers on your own repository** with `catenext benchmark`.

> **Measurement honesty:** All token numbers below report **proxy tokens** (`ceil(utf8_bytes / 4)`) measured directly from real MCP JSON responses (`result.content[0].text`) and tool-schema payloads, without attaching cloud LLM billing telemetry.

---

## 1. Summary of measured results (`v0.25.0`)

| Benchmark | What was compared | Measured result on `v0.25.0` |
| --- | --- | --- |
| **Live repo probe (`catenext benchmark` on `catenext`)** | 5 core MCP tools vs reading raw files, verbose board, and verbose context | **`86.5%` proxy tokens saved** (`3,255` vs `24,027` tokens); `session_brief` **`93%`** saved, `graph_impact` **`97.7%`** saved |
| **A/B eval — Small repo** (`20` files, `10` tasks, `14` queries) | Catenext MCP (`Arm A`) vs `rg` + full `read_file` + `git` (`Arm B`) | **`62.25%` tokens saved** (`260.86` vs `691.07` avg), **`2.36` turns saved/query**, `Recall@5: 0.93`, `Drift Catch: 100%` |
| **A/B eval — Medium repo** (`150` files, `50` tasks, `15` queries) | Catenext MCP (`Arm A`) vs `rg` + full `read_file` + `git` (`Arm B`) | **`92.01%` tokens saved** (`258.27` vs `3,232.27` avg), **`2.33` turns saved/query**, `Recall@5: 0.91`, `Drift Catch: 100%` |
| **MCP schema overhead (`tools/list`, paginated first page)** | Role-scoped paginated `worker` / `orchestrator` vs unscoped `all` | `worker`: **`2,347 B` (`587` tok, 3 tools on page 1)** · `orchestrator`: **`2,803 B` (`701` tok, 6 tools on page 1)** vs `all`: **`20,765 B` (`5,192` tok, 32 tools)** |
| **Local lookup latency (`medium` scale, 3x)** | Real stdio MCP subprocess calls against local SQLite | Cold start **`194.68 ms`**; warm `p50`: `get_document --outline` **`1.75 ms`**, `get_project_board` **`2.47 ms`**, `search_context` **`4.30 ms`**, `symbol_search` **`6.20 ms`**, `graph_impact` **`7.26 ms`** |
| **Confirmed persona & prompt budgets (`v0.25.0`)** | Hard CI-enforced token limits in `@catenext/shared` | `persona_stub <= 400` tok, `core <= 1,200` tok, `repo_context <= 600` tok, `bootstrap <= 600` tok |

---

## 2. Why token savings grow as your codebase grows (`62.25%` → `92.01%`)

Notice what happened when the synthetic repository grew from **20 files** (`small`) to **150 files** (`medium`) in `pnpm bench`:

- **Baseline (`rg` + `read_file` + `git`)** had to open larger search results and whole source files, so its average token consumption jumped **4.7×** (`691.07` → `3,232.27` tokens per query).
- **Catenext MCP** stayed nearly constant (`260.86` → `258.27` tokens per query) because SQLite FTS5 and the indexed code graph return only matching symbols, impacted paths, or a targeted Markdown section.

### Breakdown by query type (`medium`, 150 files, 50 tasks)

| Query category | MCP avg tokens | Baseline avg tokens | % Token saved | Turns saved | Recall@5 (MCP vs Base) |
| --- | ---: | ---: | ---: | ---: | --- |
| `symbol_lookup` | `23.50` | `6,474.50` | **`99.64%`** | **`2.50`** | `1.00` vs `0.75` |
| `impact_analysis` | `472.67` | `4,808.67` | **`90.17%`** | **`5.00`** | `1.00` vs `0.44` |
| `decision_recall` | `476.67` | `2,162.33` | **`77.96%`** | **`3.00`** | `0.56` vs `0.00` |
| `doc_section` | `213.33` | `494.33` | **`56.84%`** | `-1.00` | `1.00` vs `1.00` |
| `stale_worktree_drift` | `146.00` | `95.00` | `-53.68%` | **`2.00`** | `1.00` vs `1.00` (100% drift caught) |

*(Note: on `stale_worktree_drift`, MCP sends richer structured lease + dirty-file + ahead-commit metadata in 1 call instead of raw `git` lines, saving `2` turns while costing `~51` extra tokens; on `doc_section`, reading `outline_only` + `section` takes one extra turn vs reading a small file directly while cutting payload bytes by `56.84%`.)*

### Real run on Catenext's own repository (`catenext benchmark --iterations 3`)

```text
MCP Benchmark (catenext, 3x)
TOOL               CALLS  P50 (ms)  P95 (ms)  AVG TOKENS  BASELINE    SAVED
─────────────────  ─────  ────────  ────────  ──────────  ────────  ───────
session_brief          3      24.8      37.0         115      1633      93%
get_project_board      3       1.7       2.1          22        22       0%
search_context         3      14.7      19.5        1210      1586    23.7%
graph_neighbors        3       5.7       7.5        1428       234  -510.3%
graph_impact           3       8.2      10.4         480     20552    97.7%
✓ strong — 86.5% saved (3255/24027 tokens)
```

---

## 3. Why this MCP makes agents stop "thinking too long" & decide faster

When an AI coding agent seems slow or "stuck thinking", the bottleneck is rarely raw typing speed — it is **context overload and multi-turn guessing**:

1. **No blind `grep` → open 8 files → re-read loop:**
   Without an index, an agent searches text, opens several candidate files in full (`2,000–6,000+` tokens), discovers half are unrelated, and runs more searches. With Catenext's pre-built SQLite code graph (`graph_impact`, `graph_neighbors`, `symbol_search`), the agent gets exact callers, impacted files, and 1-based `symbol_locations` start lines in **1 call (`3–9 ms`)** — saving up to **5 round-trip turns** on impact analysis.
2. **Smaller prompt = faster LLM attention & less hallucination:**
   Every extra kilobyte of unrelated tool schemas, completed task history, or full-file dumps forces the model to spend reasoning tokens filtering noise. Catenext removes noise at every layer:
   - **Paginated, role-filtered `tools/list`:** a worker session only loads worker tools on page 1 (`587` proxy tokens vs `5,192` unscoped), with `<= 12`-word descriptions and stripped regex boilerplate.
   - **Compact defaults everywhere:** `session_brief` returns 1 pending approval card at a time (`115` tokens vs `1,633` verbose on this repo); `get_project_board` hides `100%`-`DONE` epics by default.
   - **Confirmed `<= 400`-token persona stubs:** after repo context is verified (`catenext init` / `init --answers`), each subagent starts with a crisp stub (`<= 400` tokens) instead of repeating long generic checklists.
3. **1-shot task context (`claim_task`) instead of multi-turn archaeology:**
   When a worker claims a task (`claim_task(compact: true, include_context: true)`), it receives instructions, `scope_files`, `verify_command`, dependency `compact_handoff` notes, and a capped `<= 4,096 B` `context_pack` (epic summary + `sync-board` excerpt + `test_files` + `symbol_locations`) in **one call** (`~4 ms` p50). Benchmark tests confirm this cuts claim/doc round-trips from **3 calls → 2 calls** (`-13.9%` to `-29.5%` bytes).
4. **Decisions live in SQLite FTS5, not buried in old chats:**
   In the `decision_recall` eval, baseline `rg` + `git log` scored **`0.00` Recall@5** because architectural decisions made in earlier sessions are not stored in source files. Catenext stores structured handoffs, section-versioned `sync-board` docs, and `epic_summary_fts`, so new agents recall prior decisions immediately without re-debating architecture.
5. **Parallel safety without merge guesswork:**
   With `epic` worktree isolation and `catenext worktree status`, agents do not waste turns checking dirty branches or accidentally editing another task's files — and `review_pull_request` uses a 64-entry LRU diff cache (`~3.31 ms` p50, down from `118.99 ms` pre-optimization) with zero SQLite writer-lock contention.

---

## 4. Test it on your own project

After running `catenext init` and `catenext index` in your repository, run:

```bash
catenext benchmark
```

Or save a JSON report:

```bash
catenext benchmark --iterations 5 --json --pretty --save .catenext/benchmarks/latest.json
```

---

## Further reading

- [Main README & quick start](../README.md)
- [Beginner Workflow Guide](WORKFLOW.md)
- [Upgrade Guide (v0.24.x → v0.25.0)](UPGRADE.md)
- [Technical Reference (CLI & MCP)](REFERENCE.md)
