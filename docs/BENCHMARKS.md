# MCP benchmark results (v0.25.1)

These measurements cover the Catenext checkout and the synthetic repositories used by `pnpm bench`. Token counts are estimates based on UTF-8 payload size (`ceil(bytes / 4)`). Latency is from a local run with three calls per tool.

## 1. Summary

| Benchmark | Result |
| --- | --- |
| Live checkout, five core tools | **93.8%** proxy tokens saved (2,810 vs 45,615 baseline) |
| A/B eval, small (20 files, 10 tasks, 14 queries) | **62.25%** saved (260.86 vs 691.07 average), 2.36 turns saved per query, Recall@5 0.93 |
| A/B eval, medium (150 files, 50 tasks, 15 queries) | **92.01%** saved (258.27 vs 3,232.27 average), 2.33 turns saved per query, Recall@5 0.91 |
| Stdio cold start | 160.15 ms on small and 168.50 ms on medium, including the first `session_brief` |

### MCP tool schema payload

`tools/list` starts with the payload below. The catalog count includes all pages in the default configuration.

| Role | First-page tools | First-page bytes | First-page proxy tokens | Catalog tools |
| --- | ---: | ---: | ---: | ---: |
| `worker` | 3 | 2,347 | 587 | 17 |
| `reviewer` | 4 | 2,264 | 566 | 14 |
| `orchestrator` | 6 | 2,803 | 701 | 30 |
| Unscoped | 35 | 23,005 | 5,752 | 35 |

### New read-only graph tools

Schema v16 adds the identifier-token FTS5 `symbols_fts` index with backfill and named `imports_symbol` and `references` edges. Each new tool is available in every role and returned three successful responses on each scale.

| Tool | Fixture | p50 (ms) | p95 (ms) | Response bytes | Proxy tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| `code_map` | Small | 5.41 | 6.28 | 756 | 189 |
| `code_map` | Medium | 11.16 | 13.24 | 1,281 | 321 |
| `find_files` | Small | 1.84 | 3.90 | 1,379 | 345 |
| `find_files` | Medium | 2.21 | 3.88 | 1,376 | 344 |
| `symbol_references` | Small | 5.64 | 8.50 | 2,630 | 658 |
| `symbol_references` | Medium | 11.58 | 11.95 | 2,631 | 658 |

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
| `stale_worktree_drift` | `146.00` | `95.00` | `-53.68%` | **`2.00`** | `1.00` vs `1.00` |

For `stale_worktree_drift`, one `worktree_status` call returned 51 more proxy tokens than the three Git commands combined, or 53.68% more. Both arms scored 2/2 on the fixture, where the same linked worktree is dirty and one commit behind `main`. In isolated reruns, MCP missed the clean worktree that was behind `main` and the evaluator credited the dirty-only worktree for the behind query. The combined fixture score reports detection under those fixture conditions.

For `doc_section`, fetching the outline and section took one additional call and cut the measured payload by 56.84%.

### Real run on Catenext's own repository (`catenext benchmark --iterations 3`)

```text
MCP Benchmark (catenext, 3x)
TOOL               CALLS  P50 (ms)  P95 (ms)  AVG TOKENS  BASELINE  SAVED
─────────────────  ─────  ────────  ────────  ──────────  ────────  ─────
session_brief          3     313.9     315.7         205      1943  89.4%
get_project_board      3       1.6       1.8         228       228     0%
search_context         3      13.5      18.6        1210      1586  23.7%
graph_neighbors        3       8.8      12.3         687     21189  96.8%
graph_impact           3      14.0      14.4         480     20669  97.7%
✓ strong — 93.8% saved (2810/45615 tokens)
```

---

## 3. Why this MCP makes agents stop "thinking too long" & decide faster

When an AI coding agent seems slow or "stuck thinking", the bottleneck is rarely raw typing speed — it is **context overload and multi-turn guessing**:

1. **No blind `grep` → open 8 files → re-read loop:**
   Without an index, an agent searches text, opens several candidate files in full (`2,000–6,000+` tokens), discovers half are unrelated, and runs more searches. With Catenext's pre-built SQLite code graph (`graph_impact`, `graph_neighbors`, `symbol_search`), the agent gets exact callers, impacted files, and 1-based `symbol_locations` start lines in one call, saving up to five tool calls on the medium impact-analysis fixture.
2. **Smaller prompt = faster LLM attention & less hallucination:**
   Every extra kilobyte of unrelated tool schemas, completed task history, or full-file dumps forces the model to spend reasoning tokens filtering noise. Catenext removes noise at every layer:
   - **Paginated, role-filtered `tools/list`:** a worker session only loads worker tools on page 1 (587 proxy tokens on page one versus 5,752 unscoped), with `<= 12`-word descriptions and stripped regex boilerplate.
   - **Compact defaults everywhere:** `session_brief` returns 1 pending approval card at a time (205 proxy tokens versus a 1,943-token baseline in this repo run); `get_project_board` hides `100%`-`DONE` epics by default.
   - **Confirmed `<= 400`-token persona stubs:** after repo context is verified (`catenext init` / `init --answers`), each subagent starts with a crisp stub (`<= 400` tokens) instead of repeating long generic checklists.
3. **1-shot task context instead of multi-turn archaeology** (measured with `claim_task` before v1.0.0; since v1.0.0 the same context ships in `catenext task brief`):
   When a worker claims a task (`claim_task(compact: true, include_context: true)`), it receives instructions, `scope_files`, `verify_command`, dependency `compact_handoff` notes, and a capped `<= 4,096 B` `context_pack` (epic summary + `sync-board` excerpt + `test_files` + `symbol_locations`) in **one call** (`~4 ms` p50). Benchmark tests confirm this cuts claim/doc round-trips from **3 calls → 2 calls** (`-13.9%` to `-29.5%` bytes).
4. **Decisions live in SQLite FTS5, not buried in old chats:**
   In the `decision_recall` eval, baseline `rg` + `git log` scored **`0.00` Recall@5** because architectural decisions made in earlier sessions are not stored in source files. Catenext stores structured handoffs, section-versioned `sync-board` docs, and `epic_summary_fts`, so new agents recall prior decisions immediately without re-debating architecture.
5. **Parallel safety without merge guesswork:**
   (Measured before v1.0.0, when Catenext managed worktrees.) With `epic` worktree isolation and `catenext worktree status`, agents do not waste turns checking dirty branches or accidentally editing another task's files — and `review_pull_request` uses a 64-entry LRU diff cache (`~3.31 ms` p50, down from `118.99 ms` pre-optimization) with zero SQLite writer-lock contention.

---

## 4. Proxy tokens vs real session token usage

`catenext benchmark` and `pnpm bench` report **proxy tokens** (`ceil(bytes / 4)`) so results stay fast, offline, and reproducible across models. Because real tokenizers vary on dense code symbols or non-English chat (such as Indonesian), it helps to pair proxy savings with **actual provider token logs**.

On Catenext's own 485-file monorepo, six real end-to-end Antigravity `@be` worker sessions (claim → read → edit → test → lint/typecheck → commit → handoff) recorded:

| Real task | Turns | Uncached input tokens | Cache read tokens | Prompt cache hit | Output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| MCP profiles & prompt trimming (`B1`) | 28 | 125,112 | 1,846,936 | **93.7%** | 28,913 |
| SSE broadcaster & prompt cache (`B2`) | 19 | 142,384 | 1,763,780 | **92.5%** | 27,172 |
| Cross-platform permissions (`C1`) | 25 | 124,236 | 1,765,869 | **93.4%** | 22,898 |
| Cross-platform lean stubs (`C2`) | 28 | 130,521 | 2,168,512 | **94.3%** | 28,588 |
| Workflow CLI English help (`E2`) | 18 | 116,966 | 1,176,793 | **91.0%** | 32,195 |
| Guard & explain CLI help (`E3`) | 13 | 68,135 | 488,006 | **87.7%** | 12,643 |

Deterministic compact stubs and tight `<= 8`-file scopes keep the prompt prefix stable across turns (**87.7%–94.3% cache hit rate**), which directly translates into lower real-world cost and faster turn latency.

### `catenext run` checks (v0.27.0; removed in v1.0.0)

Checked locally on macOS only, on one real project (Go + Next.js):

- Lint, build, and test passed in about 20 s. A later `--resume` with unchanged code skipped all steps.
- Failures named the failing test, or the file and line.
- Bytes returned to the agent: about 590 instead of 3,200 on PASS. A short TypeScript error, however, returned 1,145 bytes for 250 bytes of output, so the output is not always smaller than the raw log.
- One real agent session used `catenext run` on its own and handed off with run evidence.

The benefit is one command with evidence a reviewer can trust, not a token-saving percentage. Windows has not been tested yet.

---

## 5. Test it on your own project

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
- [Upgrade Guide](UPGRADE.md)
- [Technical Reference (CLI & MCP)](REFERENCE.md)
