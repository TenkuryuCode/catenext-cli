# Token Savings & Speed: Benchmark Results

These numbers come from Catenext's own checkout and from the synthetic repositories used by `pnpm bench`, measured on **v0.25.1**. The core code-graph tools remain the same in 1.x; in **v1.1.0**, `search_context` also switched to compact single-line plain text by default (including `"code"` in default `sources`) and `catenext index` added `.md`/`.mdx` Markdown indexing — run `catenext benchmark` on your own repo for live 1.1.0 numbers. Rows that describe pre-1.0 features (worker roles, worktree status, `catenext run`) are kept for the record and marked.

**How tokens are counted:** proxy tokens, `ceil(bytes / 4)` of the UTF-8 payload. This keeps results fast, offline, and comparable across models. Latency comes from a local run with three calls per tool.

---

## 1. Summary

| Benchmark | Result |
| --- | --- |
| Catenext's own checkout, five core tools | **93.8%** saved (2,810 vs 45,615 tokens) |
| A/B eval, small repo (20 files, 10 tasks, 14 queries) | **62.25%** saved (260.86 vs 691.07 per query), 2.36 turns saved per query, Recall@5 0.93 |
| A/B eval, medium repo (150 files, 50 tasks, 15 queries) | **92.01%** saved (258.27 vs 3,232.27 per query), 2.33 turns saved per query, Recall@5 0.91 |
| MCP server cold start | 160.15 ms (small) and 168.50 ms (medium), including the first `session_brief` |

### Tool list size

The first page of `tools/list` is what an agent loads at startup.

| Catalog | First-page tools | First-page bytes | First-page proxy tokens | All tools |
| --- | ---: | ---: | ---: | ---: |
| `orchestrator` (v0.25.1) | 6 | 2,803 | 701 | 30 |
| Unscoped (no pagination) | 35 | 23,005 | 5,752 | 35 |

Since 1.0.0 there is a single orchestrator catalog (29 tools, 33 with `--allow-crud`), and persona subagents load **no** Catenext tools at all. In v0.25.1 the separate `worker` (587 tokens) and `reviewer` (566 tokens) first pages also existed; those roles were removed in 1.0.0.

### Graph tools

Identifier-token search (`symbols_fts`) and named `imports_symbol`/`references` edges power these tools. Each returned three successful responses per fixture.

| Tool | Fixture | p50 (ms) | p95 (ms) | Response bytes | Proxy tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| `code_map` | Small | 5.41 | 6.28 | 756 | 189 |
| `code_map` | Medium | 11.16 | 13.24 | 1,281 | 321 |
| `find_files` | Small | 1.84 | 3.90 | 1,379 | 345 |
| `find_files` | Medium | 2.21 | 3.88 | 1,376 | 344 |
| `symbol_references` | Small | 5.64 | 8.50 | 2,630 | 658 |
| `symbol_references` | Medium | 11.58 | 11.95 | 2,631 | 658 |

---

## 2. Savings grow with your codebase (62.25% → 92.01%)

When the synthetic repository grew from **20 files** to **150 files**:

- **The baseline** (`rg` + reading files + `git`) had to open bigger search results and whole source files. Its average cost rose **4.7×**, from 691 to 3,232 tokens per query.
- **Catenext** stayed flat (261 → 258 tokens per query), because FTS5 and the code graph return only the matching symbols, affected paths, or the one Markdown section asked for.

### By query type (medium fixture: 150 files, 50 tasks)

| Query type | Catenext avg tokens | Baseline avg tokens | Saved | Turns saved | Recall@5 (Catenext vs baseline) |
| --- | ---: | ---: | ---: | ---: | --- |
| `symbol_lookup` | 23.50 | 6,474.50 | **99.64%** | **2.50** | 1.00 vs 0.75 |
| `impact_analysis` | 472.67 | 4,808.67 | **90.17%** | **5.00** | 1.00 vs 0.44 |
| `decision_recall` | 476.67 | 2,162.33 | **77.96%** | **3.00** | 0.56 vs 0.00 |
| `doc_section` | 213.33 | 494.33 | **56.84%** | -1.00 | 1.00 vs 1.00 |
| `stale_worktree_drift` *(pre-1.0 tool)* | 146.00 | 95.00 | -53.68% | **2.00** | 1.00 vs 1.00 |

Reading the table honestly:

- **`doc_section`** costs one extra call (outline, then section) but cuts the payload by 56.84%.
- **`stale_worktree_drift`** measured the old `worktree_status` tool, which returned 51 more tokens than three Git commands combined. Both sides scored 2/2 on the fixture, but in isolated reruns the tool missed a clean worktree that was behind `main`. The tool was removed in 1.0.0 together with Catenext-managed worktrees.

### Real run on Catenext's own repository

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

## 3. Why agents decide faster

A slow or "stuck thinking" agent is rarely limited by typing speed. It is limited by **too much context and too many guessing turns**. Catenext attacks both:

1. **No blind search-and-read loop.** Without an index, an agent searches text, opens several candidate files in full (2,000–6,000+ tokens each), finds half are unrelated, and searches again. `graph_impact`, `graph_neighbors`, and `symbol_search` return exact callers, affected files, and start lines in one call: up to five calls saved on the impact-analysis fixture.

2. **Less noise in every prompt.**
   - The orchestrator's tool list is paginated (701 tokens on page one versus 5,752 unpaginated), with short descriptions.
   - `session_brief` shows one approval card at a time (205 tokens versus a 1,943-token baseline in the run above), and `get_project_board` hides finished epics.
   - Persona stubs stay under 550 tokens and subagents load no Catenext tools, so a specialist starts with only its brief.

3. **One brief instead of many lookups.** `catenext task brief` hands the specialist its goal, files, graph hints, contracts, earlier handoffs, and verify command in one message, within a byte budget (default 3000). Before 1.0.0 the same context was fetched by the worker through `claim_task`; benchmark tests there cut task-start round trips from 3 calls to 2 (13.9%–29.5% fewer bytes). Revisions are cheaper still: `task brief --delta` sends only the feedback and the commit to build on.

4. **Decisions live in SQLite, not in old chats.** In `decision_recall`, `rg` + `git log` scored **0.00** Recall@5, because decisions from earlier sessions are not in source files. Catenext stores handoffs, versioned `sync-board` sections, and epic summaries in FTS5, so a new session finds earlier decisions right away.

---

## 4. Proxy tokens vs real sessions

Proxy tokens are reproducible, but real tokenizers differ on dense code and non-English chat. So we also logged real provider usage.

Six real end-to-end Antigravity sessions on Catenext's own 485-file monorepo (pre-1.0 worker flow: claim → read → edit → test → lint/typecheck → commit → handoff):

| Task | Turns | Uncached input tokens | Cache read tokens | Cache hit | Output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| MCP profiles & prompt trimming | 28 | 125,112 | 1,846,936 | **93.7%** | 28,913 |
| SSE broadcaster & prompt cache | 19 | 142,384 | 1,763,780 | **92.5%** | 27,172 |
| Cross-platform permissions | 25 | 124,236 | 1,765,869 | **93.4%** | 22,898 |
| Cross-platform lean stubs | 28 | 130,521 | 2,168,512 | **94.3%** | 28,588 |
| Workflow CLI English help | 18 | 116,966 | 1,176,793 | **91.0%** | 32,195 |
| Guard & explain CLI help | 13 | 68,135 | 488,006 | **87.7%** | 12,643 |

Stable stubs and small file scopes keep the start of every prompt identical across turns, which gave **87.7%–94.3%** prompt-cache hits. Cached input is much cheaper and faster than uncached input, so this translates directly into lower cost and quicker turns.

### `catenext run` (v0.27.0, removed in 1.0.0)

Tested once on macOS with a real Go + Next.js project: lint, build, and test passed in about 20 s, and a `--resume` with unchanged code skipped every step. Failures named the test or the file and line. On PASS the agent received about 590 bytes instead of 3,200, but one short TypeScript error came back as 1,145 bytes for 250 bytes of raw output. Its value was trustworthy evidence, not token savings. Since 1.0.0 the subagent runs VERIFY itself and the orchestrator checks the output before recording it.

---

## 5. Measure your own project

After `catenext init` and `catenext index`:

```bash
catenext benchmark
```

Save a JSON report:

```bash
catenext benchmark --iterations 5 --json --pretty --save .catenext/benchmarks/latest.json
```

---

## Further reading

- [Main README & quick start](../README.md)
- [Beginner Workflow Guide](WORKFLOW.md)
- [Upgrade Guide](UPGRADE.md)
- [Technical Reference (CLI & MCP)](REFERENCE.md)
