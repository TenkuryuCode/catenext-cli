# Changelog

Semua perubahan penting Catenext dicatat di sini, satu bagian per versi rilis CLI
(`catenext` di npm). Format mengikuti [Keep a Changelog](https://keepachangelog.com/id/1.1.0/)
dan versi memakai [SemVer](https://semver.org/lang/id/).

Aturan: setiap PR yang mengubah perilaku menambah baris di **Belum dirilis**. Saat menyiapkan rilis,
bagian itu diganti judul versi + tanggal (`## [X.Y.Z] - YYYY-MM-DD`), dan workflow *Release CLI*
menolak tag yang versinya belum ada di file ini. Entri versi tidak berarti paket sudah terbit di npm.
Lihat [docs/STATUS.md](docs/STATUS.md) untuk status publikasi.

## [0.27.0] - 2026-12-13

### Catatan upgrade (baca sebelum memperbarui)
- **Backup dulu (`catenext backup <file>`):** perintah v0.27.0 pertama yang **menulis** ke database proyek (misalnya `catenext claim`, `task create`, `index`, atau `gc`) memigrasikannya ke schema 17 dan menampilkan satu baris pemberitahuan; setelah itu 0.26.x menolaknya dengan `unsupported_schema`. Perintah yang hanya membaca atau pratinjau (`--dry-run`, `brief`, `board`, `verify`, `doctor`, `worktree status`, `backup`) tidak memigrasi. Untuk kembali: pasang 0.26.6 lalu `catenext restore <file> --force` (perubahan setelah backup hilang). Satu tim sebaiknya upgrade bersamaan.
- **Jalankan `catenext sync` sesudah upgrade** untuk menyegarkan file agen. Di 0.26.6 dan lebih lama, `sync` bisa crash dengan `EEXIST` bila `CATENEXT.md` dibuat oleh versi lain; v0.27.0 memperbaikinya.
- **Rekan tim yang masih 0.26.6 dan menjalankan `sync --force`** tetap mengganti `CLAUDE.md` yang kini berisi blok terkelola (salinan lama ada di `.catenext/backups/<id>`, pulihkan dengan `catenext restore <id>`).
- **Workspace root disimpan sebagai path absolut:** setelah memindah atau menyalin proyek, periksa dengan `catenext root list`.

### Ditambahkan
- **`catenext run <task_id>`:** satu perintah untuk cek task: scope (`scope_files`), lint, build, lalu `verify_command` tanpa shell (tanpa `verify_command`: perintah `test` proyek; `--full` menambah test penuh). Log per langkah di `.catenext/runs/`, keluaran PASS/FAIL ringkas (`--json` satu baris, juga untuk error), fingerprint isi kode, dan `--resume` yang memakai ulang langkah yang lulus pada kode yang sama. Exit code `0` hanya untuk PASS.
- **Hanya perintah yang disetujui:** `verify_command` yang belum disetujui manusia dalam bentuk sekarang ditolak dengan `verify_command_unapproved`. Agen pemegang lease bisa menambah langkah lewat `--add-step` (hanya perintah bernama `build|lint|test|test_scoped` atau `file_exists`) dan menghapusnya dengan `--remove-step`; reviewer melihat langkah yang dihapus.
- **Bukti handoff dari run:** `catenext done` tanpa `--verify` memakai run terakhir yang lulus penuh pada kode dan langkah yang sama; kegagalan langkah sebelumnya tetap terlihat di bukti. `claim_task` MCP mengembalikan `next_step_hint` untuk task dengan `verify_command`.
- **`catenext gc` membersihkan log run:** semua run task DONE/arsip/batal, dan untuk task aktif run di luar 3 terbaru atau lebih tua dari 7 hari (run terakhir tetap ada untuk `--resume`). `.catenext/runs/` masuk `.gitignore`.
- **Dev:** `pnpm bench:sessions` menjalankan sesi agen nyata dengan dan tanpa Catenext (lihat [docs/benchmark.md](docs/benchmark.md)).

### Diubah
- **Instruksi agen yang dibuat `init`/`sync`** kini menyebut `catenext run` sebelum handoff; sesi orkestrator yang diminta mengerjakan task sendiri boleh mengikuti jalur worker.
- **Schema SQLite 17:** tabel baru `task_run_plans` dan `task_run_steps` (migrasi otomatis).
- **Workflow rilis** tidak lagi jatuh kembali ke `NPM_TOKEN`; publikasi hanya lewat OIDC Trusted Publishing.

### Diperbaiki
- **Pratinjau dan perintah baca tidak lagi memigrasi database:** `sync --dry-run`, `brief`, `board`, dan perintah baca lain membaca database lama lewat salinan sementara, sehingga 0.26.x tetap bisa membukanya; `worktree status` tidak lagi menolak database lama. Migrasi pertama yang sungguhan menampilkan satu baris pemberitahuan di stderr.
- **Teks bantuan:** `init --help` menyebut isolasi default `inplace` (bukan `epic`), pesan `git_scope` dari `catenext run` tidak lagi menyarankan flag yang tidak ada, dan `gc --help` menyebut pembersihan log `catenext run`.
- **`CLAUDE.md` milik pengguna:** `init`/`sync` menambah blok terkelola kecil alih-alih melewati atau mengganti file; `sync --force` tidak lagi mengganti isinya, dan `remove` hanya mengeluarkan blok itu.
- **`sync` tidak lagi crash (`EEXIST`)** saat `CATENEXT.md` berubah; file lama tetap disalin ke `.catenext/backups/<id>`.

### Diverifikasi di rilis ini (lokal, hanya macOS)
- Satu proyek nyata (Go + Next.js): lint, build, dan test PASS dalam sekitar 20 detik; `--resume` dengan kode tidak berubah melewati semua langkah; kegagalan menyebut test yang gagal atau file dan barisnya.
- Byte yang kembali ke agen: sekitar 590 alih-alih 3.200 saat PASS, tetapi satu error TypeScript pendek mengembalikan 1.145 byte untuk 250 byte keluaran. Manfaatnya adalah satu perintah dengan bukti yang bisa dipercaya, bukan persentase hemat token.
- Satu sesi agen nyata memakai `catenext run` atas inisiatif sendiri dan melakukan handoff dengan bukti run.
- Windows: test runner, database, dan file terkelola kini dijalankan di CI Windows; hasil run GitHub pertama belum ada saat catatan ini ditulis.

## [0.26.6] - 2026-12-11

### Ditambahkan
- **MCP tool `read_symbol` (AST/symbol-level code slicing):** menambah tool read-only `read_symbol` di modul `graph` untuk semua role (`orchestrator`: 31/35, `worker`: 18, `reviewer`: 15, unscoped: 36/40) serta profil `standard`/`full`/`code-intel`, dengan validasi path boundary & symlink, auto micro-reindex, pencarian exact + saran case-insensitive/partial (`suggestions`), blok import opsional (`include_imports`), batas `max_lines` (default 120) & `8192 B` UTF-8, serta secret scrubbing via `scrubText`.
- **Smart Test & Build Log Truncator (`truncateVerifyOutput`):** meringkas output `verify_command` yang gagal (vitest, jest, tsc, biome, node) secara cerdas — menghapus ANSI escape codes, baris passing test (`✓`, `PASS `, `ok `), dan frame internal `node_modules/` / `node:internal/`, sambil mempertahankan header error, diagnostik TypeScript (`error TS...`), workspace stack frames (default maks 15), summary footer, batas 2048 B UTF-8, dan `scrubText`; terhubung ke `catenext done` dan normalisasi bukti verifikasi di `LocalWorkflow`.
- **Structural Symbol Diff Summary (`<300` token) pada handoff & `context_pack`:** menambah `computeStructuralSymbolDiff` / `computeCommitSymbolDiff` dan field opsional `symbol_diff?: string[]` (`<= 1200 B`, 100% backward-compatible) pada handoff schema yang otomatis diisi (best-effort) saat `complete_handoff` dan diteruskan ke `context_pack` task dependen sesuai byte budget.
- **Parallel `inplace` `verify_command` conflict detector:** `claim_task` pada mode `isolation.mode: inplace` paralel kini mendeteksi konflik shared resource (`detectInplaceVerifyConflict`) — menolak hard-conflict (package install / DB migration seperti `pnpm install`, `npm ci`, `prisma migrate`, `drizzle-kit push`) dengan saran `isolation.mode: epic` atau sekuensial, serta melampirkan `warnings?: string[]` non-blocking untuk command test/build full tanpa filter/target file.
- **Visual MCP Tool Picker & `work_style` di `catenext ui`:** tab **Pengaturan & Health** kini memisahkan **Pengaturan Utama** vs **Pengaturan Lanjutan (Opsional)**, menambah penjelasan bahasa sederhana di tiap field, kontrol `project_context.work_style` (`lean|balanced|thorough`) dengan preview diff YAML, serta mengganti input teks `include_tools`/`exclude_tools` menjadi **Visual MCP Tool Picker** terkelompok per modul dengan pencarian, filter, dan badge status efektif live (`listMcpToolCatalogSummary`).
- **Dual-profile `lean` & *active-only isolation* lintas platform:** stub persona confirmed di Cursor, Codex, OpenCode, VS Code, dan Claude Code kini mendukung mode `lean` (`work_style: lean`) dan hanya mencetak mode isolasi aktif (`inplace`/`epic`/`task`); `renderOrchestratorAgent` OpenCode dipangkas dari ~3,6 KB menjadi ≤ 1,5 KB dengan merujuk `AGENTS.md`.

### Diubah
- **Hemat token & performa runtime:** profil `mcp.profile: standard` kini mengecualikan 8 tool administratif jarang dipakai (`interview_setup`, `epic_run`, `upsert_persona`, `remove_persona`, `archive_document`, `restore_document`, `manage_roots`, `save_repo_skill`) agar berbeda dari `full`; `paginateToolsList` dioptimasi dari O(N²) menjadi O(N); duplikasi 3 lapis antara `CATENEXT.md`, `AGENTS.md` (ringkas `docs_index` pada `lean`), dan `SERVER_INSTRUCTIONS` (~208 token) dipangkas; `/api/stream` memakai shared SSE broadcaster (maks 16 klien, HTTP 503 bila penuh); `discoverCustomPrompts` memakai stat/mtime cache; `completion/complete` dibatasi 512 karakter + cache kandidat 1,5 detik; `runDoctor` memakai single-walk file scan untuk `arch.boundaries` & `arch.size`.
- **Keseragaman permission & frontmatter lintas platform:** Antigravity orchestrator kini default `subagent: false`, `mainAgent: true`, `inheritMcp: true`, dan `tools: [read_file, run_command, invoke_subagent, define_subagent, manage_subagents, send_message, manage_task, ask_question, search_web]` (baik workspace maupun global sync, plus validasi di `verify.ts`), sementara coding persona memaksa `write_file`/`edit_file`/`run_command` dan read/verify menolak `commandExecutionPolicy`; OpenCode read/verify menambah `bash: deny`; Cursor read/verify menambah `readonly: true`; VS Code orchestrator menambah `'agent'` ke `tools` agar bisa delegasi subagent, dan Codex orchestrator dilengkapi `model`/`GRAPH_HINTS`; aturan `scribe`/`docs` diselaraskan dengan batas read-only MCP.
- **CLI `--help` & deskripsi perintah berbahasa Inggris ringkas:** seluruh `.description()`, `.option()`, `.argument()`, `.addHelpText()`, dan output formatter `explain` di semua perintah CLI kini menggunakan bahasa Inggris yang padat & ramah agen AI (lebih ringkas 112 baris, tanpa mengubah nama perintah, flag, exit code, maupun skema `--json`).

### Diperbaiki
- **Runtime `mcp:` config & keamanan MCP:** `runMcpServer` kini membaca dan menerapkan `config.mcp` secara dinamis (termasuk multi-root); LRU cache memakai `samePath` dan hanya melakukan eviction setelah `loader` sukses; `parseRootsListResult` menolak kredensial, UNC path, dan hostname `file://` non-lokal; `prompts.ts` menambah `scrubText` pada built-in prompt, validasi integer non-negatif `board-tidy` `keep_recent`, anti-TOCTOU (`O_NOFOLLOW`/`fstat`), dan batas alias YAML (`maxAliasCount: 10`).
- **Bug & keamanan `catenext ui`:** menghapus referensi basi `options.config` setelah `/api/settings/save`, memperbaiki Quick Presets (terapkan `work_style` & reset override manual lama + jaga komentar YAML), `try/catch` `decodeURIComponent` (HTTP 400), atomic write `config.yaml`, memperketat `Origin` ke port server tepat + `Sec-Fetch-Site: same-origin`, dan menambah header `Content-Security-Policy` dengan script nonce.
- **CLI DX (`doctor`, `start`, `init`, `context_drift`):** `catenext doctor` / `catenext start` tidak lagi exit 1 hanya karena warning non-kritis (`arch.size`, `approval.chat_mode`); `catenext start` tanpa `--platform` menjaga platform yang sudah terkonfigurasi di `config.yaml`; `init --reconfigure isolation` tidak menimpa `max_parallel`/`epic_branch`/`max_worktrees`; fingerprint `package.json` hanya meng-hash field relevan agar bump versi rutin tidak memicu `context_drift`.

## [0.26.5] - 2026-12-09

### Ditambahkan
- **Dynamic MCP `roots/list` & multi-root LRU cache:** server MCP kini membaca kapabilitas `roots` client (`hasRootsCapability` / `hasRootsListChangedCapability`), meminta `roots/list` setelah `initialize` serta memperbarui otomatis saat `notifications/roots/list_changed`, mengganti single cached context di `run.ts` dengan bounded LRU cache (maks 4 root) ber-checkpoint SQLite WAL saat eviction/shutdown, mendukung `--root auto` dengan perilaku fail-closed bila root kosong/ambigu, dan menampilkan `repo_root` serta `repo_name` eksplisit di `session_brief` dan `get_project_context` (tetap backward-compatible dengan `--root <path>` tetap).
- **Konfigurasi `mcp:` fleksibel & dynamic tool filtering:** menambah skema strict opsional `McpConfigSchema` (`profile`: `minimal|standard|full|code-intel`, `root_strategy`: `fixed|client_roots|auto`, toggle `modules` untuk `graph`/`docs`/`review`/`worktree`/`personas`/`skills`, `include_tools`/`exclude_tools`, dan `compact`: `auto|always|off`) pada `.catenext/config.yaml`, memfilter katalog tool & `cursorScope` sesuai konfigurasi tanpa pernah melonggarkan batas role maupun invariant bahwa MCP tidak bisa approve task.
- **Custom repo prompts (`.catenext/prompts/*.md`) & `completion/complete`:** `prompts/list` dan `prompts/get` kini menemukan prompt markdown kustom di `.catenext/prompts/*.md` dengan validasi YAML frontmatter + `SlugSchema`, proteksi symlink, batas ukuran 16 KiB/file, secret scrubbing (`scrubText`), dan perlindungan agar built-in prompt tidak bisa ditimpa; server juga mengiklankan kapabilitas `completions` dan melayani `completion/complete` untuk argumen `epic_id`, `task_id`, `personas`/`persona`, dan `slugs`/`slug`.
- **Beginner presets di `catenext start` & tab Pengaturan/Health di `catenext ui`:** menambah 3 workflow preset (`solo`, `team`, `strict`) via `--preset` pada `catenext start` dan `interview-setup.ts` + mencetak *First Task Prompt* siap-tempel setelah setup; menambah tab **Pengaturan & Health** di `catenext ui` (`GET /api/settings`, `POST /api/settings/preview`, `POST /api/settings/save` dengan CSRF & loopback Origin guard, preview diff YAML sebelum simpan, validasi `CatenextConfigSchema`, dan hint berbahasa sederhana).

### Diperbaiki
- **Frontmatter subagent coding Antigravity:** `buildAntigravityFrontmatter` kini mendeklarasikan secara eksplisit `tools: [read_file, write_file, edit_file, run_command, send_message]`, `inheritMcp: true`, dan `commandExecutionPolicy: auto` untuk persona coding agar tidak jatuh ke mode read-only di Antigravity, sementara persona *read/verify* (`architect`, `reviewer`, `scribe`, `docs`) tetap terkunci dengan `disallowedTools: [write_file, edit_file, run_command]` dan `inheritMcp: true`; parser `global-discovery.ts`, `verify.ts`, dan katalog `explain` (`invalid_config`) ikut diperbarui.

## [0.26.4] - 2026-12-09

### Ditambahkan
- **Modularisasi platform Antigravity & OpenCode:** seluruh konfigurasi, path, frontmatter, prompt, global sync, dan verify dipisahkan ke `apps/cli/src/platforms/antigravity/` dan `apps/cli/src/platforms/opencode/` (sejajar dengan `platforms/claude-code/`).
- **Setup global agents & skills Antigravity (opt-in):** `platforms/antigravity/global-sync.ts` + flag CLI `--global`, `--global-agents`, `--global-skills` pada `init`/`sync` (dengan preview `--dry-run` dan langkah persetujuan eksplisit di `interview-setup.ts`) untuk sinkronisasi/pembersihan `~/.gemini/config/agents/*.md` (project-agnostic) dan `~/.gemini/config/skills/<name>/SKILL.md` (native frontmatter) bermarker keamanan `<!-- catenext:global -->`, sementara workspace `.agents/agents/*.md` tetap digenerate sebagai override per-repo.
- **Dual-profile master prompt & workflow hemat token (Antigravity):** `platforms/antigravity/prompts.ts` menyediakan profil `balanced` (default, hemat ~51% token cold-start: 474 vs 967 token) dan `lean` (ultra-lean, hemat ~66%: 326 token, aktif saat `work_style: lean`), menghilangkan duplikasi 3 lapis, mencetak hanya mode isolasi aktif (`inplace`/`epic`/`task`), tanpa mengubah output platform lain.
- **`verify` & `doctor` khusus Antigravity:** `platforms/antigravity/verify.ts` mengecek validitas frontmatter & `disallowedTools` read-verify, drift versi/body/legacy `.agents/catenext`, status global sync non-blocking, dan warning jika konfigurasi MCP Antigravity mengarah ke repo root berbeda.
- **Global-first config & agents discovery + rekomendasi (`use_existing` vs `create_new`):** memindai konfigurasi dan agents/subagents global user lebih dulu untuk **Antigravity/Gemini** (`~/.gemini/config/agents`, `~/.gemini/antigravity/agents`, `~/.gemini/agents`), **Claude Code** (`~/.claude/agents`, `~/.claude/settings.json`), dan **OpenCode** (`~/.config/opencode/{agents,agent}`, `opencode.jsonc|json`); menampilkan daftar agents global yang terdeteksi dan rekomendasi **gunakan yang sudah ada (`use_existing`)** vs **buat baru (`create_new`)** di `init` & `interview-setup`, serta mewariskan konfigurasi model/frontmatter bila persona lokal tidak meng-override.

## [0.26.3] - 2026-12-08

### Ditambahkan
- **Paralel `inplace` dengan `scope_files` disjoint:** mode `isolation.mode: inplace` kini mendukung lebih dari satu coding task aktif bersamaan hingga `isolation.max_parallel` (rentang `1–8`, default `2`) selama seluruh task aktif berada pada epic yang sama (saat `epic_branch: true`) dan memiliki `scope_files` non-kosong yang tidak saling tumpang tindih (exact match maupun prefix direktori). Task tanpa `scope_files` tetap eksklusif; bentrok ditolak dengan `scope_overlap` atau `repo_busy`, dan pemeriksaan konsistensi SQLite mendukung multi-lease `inplace`.
- **Branch penampung per-epic otomatis (`isolation.epic_branch`):** secara default (`epic_branch: true`), klaim coding task pertama pada mode `inplace` otomatis membuat dan checkout branch `catenext/epic/<epic_id>/integration` di root (menolak dengan `checkout_dirty` bila working tree kotor saat berpindah branch). Klaim paralel berikutnya pada epic yang sama tetap bekerja di branch tersebut tanpa checkout ulang.
- **Warning non-blocking saat handoff di luar `scope_files`:** pada mode `inplace`, `complete_handoff` / `catenext done` memeriksa `files_modified`, `git status`, dan commit diff terhadap `scope_files` dan mengembalikan peringatan pada `warnings?: string[]` (ditampilkan di CLI dengan prefix `! `) tanpa menggagalkan handoff.

### Diubah
- **Default isolasi init baru:** `catenext init` baru kini menulis `isolation: { mode: inplace, max_parallel: 2, epic_branch: true }` (config lama tanpa blok `isolation` tetap menggunakan `task` dan config lama yang sudah ada tidak diubah).

## [0.26.2] - 2026-12-08

### Diperbaiki
- **Duplikasi indeks `workspace_roots` bersarang:** saat sebuah `workspace_root` berada di dalam `primaryRoot` (atau root terdaftar lain), root induk kini melewati subdirektori milik root anak (`excludeDirs` di `collectRootTargets`, `excludeAbsDirs` di walker). Setiap file diindeks satu kali sebagai `@<label>/...` atau tanpa prefix pada graph indexer, sinkronisasi pencarian kode, `keywordFallback` (rg & fallback Node), pemeriksaan freshness, dan micro-reindex; baris duplikat lama ditandai stale lalu dibersihkan saat reindex.
- **Baseline `catenext benchmark` untuk path `@<prefix>/...`:** helper baru `resolveIndexedPath` memetakan path ber-prefix ke root yang tepat (dengan pemeriksaan batas root), sehingga baseline membaca file fisik dan tidak lagi jatuh ke `baselineTokens = 1`.

### Diubah
- **Latensi `graph_impact`:** enumerasi semua jalur lewat CTE rekursif diganti BFS per level (kedalaman ≤ 3) dengan kontrak output dan aturan tie-break yang sama (jarak minimum, `via_path` dengan `in_edges` terbesar lalu path ASC). Pada hub padat 55 file, latensi turun dari ~1 detik menjadi ~5 ms.
- **Budget token `search_context`:** snippet pencarian lokal dibatasi `LOCAL_SNIPPET_MAX_CHARS = 280` karakter (termasuk elipsis, sebelumnya 800), berpusat di kata kunci pertama yang cocok dan dipotong di batas kata. Payload 8 hasil turun dari ~1.815 menjadi ~767 token; bentuk output tidak berubah.

## [0.26.1] - 2026-12-05

### Ditambahkan
- **Lease & isolasi kerja berurutan:** masa lease default menjadi 10 menit dan dapat diatur melalui `lease.ttl_minutes` (`1–120`). `isolation.mode: inplace` menjalankan satu task coding pada checkout branch root tanpa worktree; klaim tetap serial per repo dan penanda worktree ditolak dengan `inplace_no_worktree`.
- **Force release lease:** `catenext release <task_id> --force` dan `manage_task` `force_release` memungkinkan orkestrator/manusia melepas lease aktif dengan pemeriksaan `expected_lease_expires_at` dan audit event. Worker/reviewer MCP tidak dapat memakai aksi ini.

## [0.26.0] - 2026-12-02

### Ditambahkan
- **Alur developer harian (`start`, `ui`, `explain`, `board`, `test_scoped`, `auto-reindex`, template & pre-flight):**
  - `catenext start`: satu perintah aman untuk pemula menjalankan `init`, `sync`, `index`, `doctor`, dan `verify` secara berurutan (`--platform`, `--dry-run`, `-y/--yes`; otomatis dry-run di luar terminal interaktif).
  - `catenext ui`: dashboard web lokal dengan navigasi menu terpisah (**Rangkuman**, **Board Kanban**, **Persetujuan**, **Dokumen** + pembaca isi Markdown, **Arsip** epic & dokumen, **Tim & Persona**, dan **Log Aktivitas** live SSE) pada alamat loopback (default `http://127.0.0.1:4173`) dengan dukungan **Approve & Revise** terverifikasi `approval_snapshot` dan token CSRF per-sesi (persetujuan lewat chat `1/2/3` & CLI tetap tersedia). Jalankan dengan `catenext ui` atau `catenext ui --open` untuk langsung membuka browser (`--port`, `--host`, `--interval`, `--epic`, `--open`/`--no-open`).
  - `catenext explain [topic]`: menjelaskan kode error CLI (mis. `snapshot_changed`, `git_missing`, `stale_commit`) dan istilah inti Catenext beserta langkah perbaikan (`-l/--list`, `--json`, `--pretty`, `--no-color`).
  - **Template `task` & `epic`:** `catenext task templates` dan `catenext task create --template <name>` (`migration`, `crud-endpoint`, `permission`, `page-component`) yang sadar-stack, serta perluasan `catenext epic templates` / `epic create --template <id>` (mis. `fitur-login`, `crud-api`).
  - **Verifikasi `test_scoped` & bukti handoff:** `catenext review test-scoped <task_id>` (`--sha`, `--base`, `--cmd <argv...>`, `--no-setup`, `--timeout`, `--keep`, `--json`) dan `catenext brief --test-scoped [--no-setup]` menjalankan test terarah di SHA handoff pada worktree bersih sebelum kartu approval dicetak.
  - **Auto-reindex via git hook & `session_brief`:** `catenext index --install-hooks` / `--uninstall-hooks` memasang hook `post-commit`, `post-checkout`, dan `post-merge` (merantai hook lama tanpa menimpa) serta pemicu micro-reindex inkremental pada `session_brief`.
  - **UX `board` & pre-flight epic:** `catenext board` menambah warna status (`--no-color`), filter `--status`, `--persona`, `--repo`, `--epic`, `--task`, mode `--watch [--interval <ms>]`, dan baris saran *Langkah berikut*; serta pemeriksaan *pre-flight* pada alur `epic run` dan klaim worktree dengan saran perbaikan.
  - **Diagnostik `doctor --deep`:** mem-ping server MCP pihak ketiga di `.mcp.json`, memeriksa git hook, dan memverifikasi referensi `AGENTS.md`.
- **Setup proyek dari nol (`init`, baseline clean code, poly/monorepo, guardrails, roadmap, preset):**
  - **Interview proyek baru & ADR:** interview kebutuhan proyek baru pada `catenext init` / `interview_setup` dengan persistensi `.catenext/init-answers.yaml` dan replay (`--answers`, `--reconfigure`), rekomendasi stack beserta *trade-off*, resolusi pilihan kustom, dan penulisan ADR lewat `save_document`.
  - **Pilihan eksplisit `polyrepo` vs `monorepo`:** pemilihan dan validasi `layout` pada `init`, `config`, dan `context verify`.
  - **Baseline *clean code*, keamanan & persona sadar-stack:** generator scaffold lintas-stack (`biome.json`, `tsconfig.json` strict, `phpstan.neon`, `analysis_options.yaml`, `.gitleaks.toml`, `.env.example`, `commitlint.config.js`, hook `pre-commit`/`commit-msg`, template `CHANGELOG.md`, `.gitignore` keamanan, aturan layer, dan perencana task `DRAFT`), serta pembuatan persona dan aturan yang menyesuaikan stack & layout.
  - **Preset scaffold Web, Extension & APK:** preset konfigurasi untuk web (Vitest, Playwright smoke), browser extension (lint manifest, unit test, Playwright E2E), dan APK/mobile (EAS, Capacitor, Gradle/Flutter dengan CI workflow dan contoh keystore berbasis secret).
  - **Guardrail `doctor` & perencana roadmap:** `catenext doctor` memeriksa batas layer arsitektur, ukuran file/kelas (`400`/`200` baris default), dan *drift* kepemilikan `folder_map` terhadap persona; serta perencana roadmap fitur multi-epic yang tersimpan ke `sync-board`.

### Diubah
- **Upgrade `schema_version: 2` (`config.yaml` & `init-answers.yaml`):** menaikkan `CONFIG_SCHEMA_VERSION` dan `INIT_ANSWERS_SCHEMA_VERSION` ke `2`. Pengguna yang memperbarui atau menjalankan `catenext sync --fix` / `catenext init` / `catenext start` otomatis ditingkatkan ke `schema_version: 2`, sementara file v1 tetap terbaca dengan aman.

## [0.25.1] - 2026-12-01

### Ditambahkan
- **Tool MCP graf kode & pencarian terukur (`code_map`, `find_files`, `symbol_references`):**
  - `code_map`: menggabungkan simbol, edge `imports`/`imported_by`, hitungan dampak, file test terkait, serta cuplikan kode dan dokumen dalam anggaran ukuran JSON (`max_bytes`, default `4096 B`).
  - `find_files`: mencari file terindeks berdasarkan `prefix`, `pattern` glob, atau `extensions` lengkap dengan jumlah simbol dan penanda `is_test`.
  - `symbol_references`: menelusuri definisi simbol serta edge referensi lintas file (`imports_symbol` dan `references`). Ketiga tool bersifat read-only dan tersedia di semua role (`orchestrator`: `30` / `34` dengan `--allow-crud`, `worker`: `17`, `reviewer`: `14`, tanpa `--role`: `35` / `39`).
- **Skema SQLite v16 (`symbols_fts` & edge referensi simbol):** migrasi otomatis ke **skema v16** dengan tabel virtual FTS5 `symbols_fts` bertoken identifier (`camelCase`, `snake_case`, dan pemisahan angka + backfill otomatis), serta ekstraksi edge simbol bernama (`imports_symbol`, `references`) pada indeks dan micro-reindex TS/JS.
- **Subcommand CLI `catenext graph`, `task brief`, dan filter `search`:**
  - `catenext graph search|neighbors|impact|summary|map|files` dengan opsi `--compact` dan `--json`.
  - `catenext task brief <task_id> [--json]` untuk menyusun brief delegasi siap-tempel (goal, scope, cuplikan graf, dan perintah verifikasi).
  - Flag `--path <prefix>` dan `--compact` pada `catenext search`.
- **Guardrail pemecahan task (`overrides.max_scope_files`):** opsi `overrides.max_scope_files` (`1–20` atau `null`) di `.catenext/config.yaml` untuk membatasi cakupan `scope_files` per task saat perencanaan, ditambah panduan rotasi sesi per fase/epic di `CATENEXT.md` dan `AGENTS.md`.

### Diubah
- **Benchmark v0.25.1:** suite dev mengukur skema halaman pertama untuk role `reviewer` (566 estimasi token, bersama `worker` 587, `orchestrator` 701, dan tanpa role 5.752) serta latensi dan ukuran respons `code_map`, `find_files`, dan `symbol_references`. Benchmark repo lokal menghemat 93,8% estimasi token. Evaluasi A/B menghemat 62,25% pada fixture `small` dan 92,01% pada `medium`. Lihat [hasil dan batasan fixture](apps/cli/mirror/docs/BENCHMARKS.md).
- **Auto-context pada `claim_task` (`include_context` default `true`):** `claim_task` dan `catenext claim` kini otomatis menyertakan `context_pack` (`<= 4,096 B`) berisi `repo_slice`, `epic_summary`, `sync_board_excerpt`, `doc_hints`, `test_files`, dan `graph_slice` dengan pemangkasan berprioritas serta fallback seed saat `scope_files` kosong.
- **Auto micro-reindex sadar-git & kueri graf terukur:** kueri graf otomatis menjalankan micro-reindex inkremental untuk perubahan file kotor skala kecil, mendukung filter `direction` pada `graph_neighbors`, multi-seed `paths[]` dengan CTE rekursif pada `graph_impact`, dan mode pencocokan `symbol_search` (`exact`, `prefix`, `contains`, `fts`).
- **Penyelarasan prompt, stub persona, dan izin Claude Code:** memperbarui `CATENEXT.md`, stub subagen ringkas (`<= 400` token), prompt `kickoff-brainstorm`, output `catenext claim`, serta aturan izin Claude Code (`18` allow + `12` ask pada `catenext`, `17` allow pada `catenext-worker`, dan `21` non-read-only tool di `disallowedTools` `.claude/agents/`). Jalankan `catenext sync --platform <id> --fix --yes` setelah upgrade agar penanda stub sinkron.

### Diperbaiki & Keamanan
- **Deduplikasi `graph_neighbors` & baseline benchmark:** menghilangkan duplikasi array `files` pada respons `graph_neighbors` satu path, mengekstrak path edge di `extractPaths` pada `catenext benchmark` agar baseline `graph_neighbors` memasukkan file yang ditunjuk edge graf.
- **Hardening penyensoran output graf & pencegahan path traversal:** menyensor (`scrubText`) nama simbol, path, target referensi, slug/judul dokumen, `repo_slice`, dan cuplikan pada `symbol_search`, `symbol_references`, `find_files`, `code_map`, serta `claim_context`; menolak input traversal (`../` dan path di luar root) pada `find_files` dan `code_map`; serta membatasi kueri raw edge resolver import hanya pada edge level file.

## [0.25.0] - 2026-12-01

### Ditambahkan
- **Isolasi worktree per epic (`isolation.mode: "epic"`):**
  - `catenext init` proyek baru kini default ke `isolation.mode: "epic"` (`max_worktrees: 2`), sementara konfigurasi lama tanpa `isolation` tetap memakai mode `task` (re-init tidak mengubah mode yang ada). Override satu claim dengan `catenext claim --isolation epic|task`.
  - Checkout epic terkelola (`apps/cli/src/worktrees/epic.ts`) dan penyiapan dependensi berbasis hash lockfile (`apps/cli/src/worktrees/setup.ts`).
  - Claim task pada mode epic memakai/membuat checkout epic lalu memarkirnya detached setelah `complete_handoff`; `catenext review approve` mengintegrasikan SHA handoff persis ke branch integrasi epic (bukan `main`).
  - Pembersihan otomatis saat `cleanup.after: integrate` (menjalankan `verify.integrate` bila dikonfigurasi, menahan checkout bila verifikasi gagal, mempertahankan branch integrasi). `worktree status` dan `session_brief` melaporkan `kind` (`epic` / `task`).
- **Setup berbasis agen, deteksi proyek & konteks repo (`init-answers.yaml`):**
  - `catenext detect [--json]`: deteksi read-only untuk stack, perintah (array argv), kepemilikan folder (kedalaman `<= 3`), konvensi, dan indeks dokumen tanpa menulis file.
  - `catenext prompt bootstrap [--lang <code>]`: mencetak prompt bootstrap agar agen bisa membantu setup awal sebelum MCP terpasang.
  - Skema jawaban `.catenext/init-answers.yaml` (v1), `catenext init --answers <file> [--reconfigure <slice>]`, wizard TTY interaktif untuk konteks repo, dan `catenext context verify [--json]` untuk memverifikasi `project_context` terhadap repo.
- **Edit & arsip section Markdown berversi (`save_document`):** dukungan parameter `section`, `section_content`, `archive`, dan `archive_section` pada tool MCP `save_document` agar pembaruan parsial dokumen seperti `sync-board` lebih hemat token.

### Diubah
- **Prompt hemat-token (`AGENTS.md` & stub persona):** saat `project_context` terkonfirmasi, L1 `AGENTS.md` menampilkan blok ringkas `Repo context` dan stub persona terkonfirmasi (`implementer` / `reviewer` / `read-verify`) dirender ringkas (`<= 400` token); stub legacy yang belum terkonfirmasi tetap utuh secara byte.
- **MCP kompak (`tools/list` & `session_brief`):** `tools/list` per role dipaginasi menggunakan cursor sesuai anggaran halaman (`4096 B` orchestrator, `2560 B` worker/reviewer; set `CATENEXT_MCP_COMPACT=0` untuk katalog penuh legacy), dan `session_brief` diringkas ke kartu persetujuan tunggal.
- **Dokumentasi CLI & mirror npm:** `apps/cli/mirror/README.md`, `apps/cli/mirror/docs/WORKFLOW.md`, `apps/cli/mirror/docs/BENCHMARKS.md`, `apps/cli/mirror/docs/UPGRADE.md`, dan `apps/cli/mirror/docs/REFERENCE.md` disusun dalam bahasa Inggris yang ramah pemula untuk alur `v0.25.0`, bukti benchmark penghematan token/kecepatan, dan panduan upgrade dari versi sebelumnya, serta penyelarasan `README.md` dan bantuan `catenext search --source`.

### Diperbaiki & Keamanan
- **Hardening isolasi epic (F1–F7):** allowlist env untuk setup dan `verify.integrate` (termasuk `NO_PROXY`, `no_proxy`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, serta penyaringan `GIT_*` case-insensitive dan variabel bertipe secret), pin tip branch integrasi (`integration_moved` / `integration_drift` / `integration_conflict` + recovery hints), menolak merge driver, `core.fsmonitor=false` di helper git, cache hint `session_brief` per-call, peringatan non-fatal `--create-worktree` pada mode epic, serta peringatan stderr bila `files_modified` melebihi 15 entri.

## [0.24.1] - 2026-11-30

### BREAKING
- **`catenext approve` dihapus** (termasuk `--watch` dan `--bell`, serta tombol antrean a/r/s/v/q). Perintah dari 0.23.0/0.24.0 itu tidak ada lagi; skrip yang memanggilnya harus diganti `catenext task|review approve <id> --if-snapshot <hex>`. (96a93431)
- **Stub persona dan orkestrator berubah (semua platform):** hash isi stub Claude Code ikut berubah dan `catenext verify` melaporkan drift sampai Anda menjalankan `catenext sync --platform claude-code --fix --yes` (untuk platform lain: `catenext sync --platform <id> --fix --yes`). (9516635e, 5bc1791f)

### Diubah
- **Persetujuan hanya lewat alur chat `1/2/3`** (1 approve / 2 revise / 3 next): orkestrator menjalankan `catenext task|review approve <id> --if-snapshot <hex> --json` hanya pada balasan eksplisit manusia `1`/approve untuk kartu itu; `2` dan `3` tidak pernah menyetujui. Stub, prompt boot, seed skill, instruksi MCP, dan `approval_hint` di `session_brief` memakai kalimat yang sama. (96a93431, 9516635e, 6c3952e)
- **`catenext task|review approve --if-snapshot` langsung dijalankan tanpa prompt `[y/N]`** (`--yes` hanya no-op); `--if-snapshot` tetap wajib dan snapshot diperiksa ulang di dalam transaksi. Gerbang terminal manusia hanya tersisa untuk `catenext approval mode` dan `catenext unlock`. (96a93431)
- **Aturan `Bash(catenext task approve *)` dan `Bash(catenext review approve *)` kembali di `permissions.ask`** (lokal dan `.claude/settings.json` bersama). (ea6a93a, 4f00039)
- **Prompt MCP menoleransi argumen slash-command yang terpecah per spasi** (tidak lagi gagal validasi; catatan pemecahan ditampilkan satu baris). (755d7db, 597e08f)
- **Titik masuk sesi:** `CATENEXT.md` dibuka dengan MANDATORY FIRST STEP (baca `AGENTS.md` penuh; peran orkestrator, persona subagen dikecualikan); setiap file entri platform menyatakan urutan wajib `CATENEXT.md` lalu `AGENTS.md`, dan `CLAUDE.md` Claude Code menambah impor `@CATENEXT.md` / `@AGENTS.md`. (5bc1791f)
- README, mirror README, dan STATUS diselaraskan dengan alur ini.
- **Risiko residual:** persetujuan kini bergantung pada orkestrator yang menaati balasan eksplisit manusia dan pada aturan `ask` host, bukan pada gerbang terminal. Jangan jalankan orkestrator dalam mode izin auto/bypass.

### Diubah
- **`request_approval`:** hasil `declined`/`cancelled` kini memuat `response_ms`; bila klien menjawab < 1000 ms, `message` statis menandainya mungkin otomatis (bukan keputusan manusia) dan mengarahkan ke balasan `1/2/3` di chat. Hanya petunjuk tambahan; tidak mengubah status atau gerbang.

## [0.24.0] - 2026-11-30

### Ditambahkan
- **`manage_task release_stale` + `catenext release <id> --stale [--yes] [--json]`:** orkestrator/manusia melepas lease sesi mati (kedaluwarsa atau worktree hilang) tanpa token; wajib `expected_lease_expires_at`. `session_brief` menandai lease stale (`lease_state`, `lease_expires_at`, `stale_lease_task_ids`).
- **Peringatan base worktree pada claim:** `claim_task` / `catenext claim` memberi peringatan non-fatal (`warnings` + `warning_details`, kode `worktree_base_behind_default`) bila base worktree tertinggal dari branch default lokal; mode teks mencetaknya ke stderr sekali; claim tidak pernah diblokir.
- **`catenext worktree status --planned [--json]`** dan MCP `worktree_status {planned}`: deteksi overlap `scope_files` terencana (TODO/REVISION_REQUESTED/IN_PROGRESS, termasuk glob-vs-glob); satu hint baru di `session_brief`.
- **`catenext board --task <id> --json`** dan `get_project_board` dengan `task_id` menyertakan handoff lengkap (notes, files_modified, branch, commit, verification).
- **Persetujuan chat opt-in via MCP elicitation (`approval.mode: "chat"`, default `"terminal"`):**
  - Perintah `catenext approval mode [terminal|chat]` (mengubah mode wajib dari terminal manusia; menolak host agen, non-TTY, dan `tmux`/`screen`/`zellij`) untuk mengatur `approval.mode` di `.catenext/config.yaml`.
  - Tool MCP `request_approval` khusus `orchestrator` (masuk `permissions.ask`, diblokir di subagen) yang mengirim `elicitation/create` (`mode: "form"`) dengan pilihan `approve` / `revise` / `skip` dan `feedback` opsional, memeriksa ulang `ifSnapshot` di dalam transaksi SQLite, serta mencatat audit `task_events` (`actor: "human"`, `detail.via: "elicitation"`, `client_name`, `client_version`).
  - Peringatan `approval.chat_mode` pada `catenext doctor` dan `catenext verify` saat `approval.mode: "chat"` aktif, serta pembaruan instruksi orkestrator (`SERVER_INSTRUCTIONS`, `packages/shared/src/orchestrator.ts`, stub platform, dan skill `human-approval-flow`).
  - Suite uji unit dan E2E stdio MCP (`apps/cli/src/commands/approval-mode.test.ts`, `apps/cli/src/mcp/elicitation.test.ts`, `apps/cli/src/cli/cli-chat-approval-stdio.test.ts`).
- **`session_brief` mengelompokkan kartu persetujuan per epic:** setiap kartu membawa `epic_id`; field baru `approvals_by_epic` (`epic_id`, `epic_title`, jumlah `draft`/`needs_review`, maks. 10 epic, menghitung semua kartu pending); kartu NEEDS_REVIEW kini memuat `files_modified_count` dan `notes_excerpt` (disensor, maks. 80 karakter). Urutan: per epic, DRAFT sebelum NEEDS_REVIEW; batas tampilan 5+5 tetap.
- **`catenext task update`:** flag `--scope-files <paths...>`, `--verify <cmd>`, `--doc-refs <refs...>` untuk mengganti, serta `--clear-scope-files`, `--clear-verify`, `--clear-doc-refs` untuk mengosongkan (flag clear + set yang sama ditolak). MCP `update_task` menerima `verify_command: null`.
### Diubah
- Claim mode worktree tidak lagi ditolak `repo_busy` oleh lease non-worktree (mis. claim read-only); dua claim non-worktree tetap saling mengunci.
- Branch yang sudah di-merge ke branch default lokal tidak lagi dihitung sebagai overlap worktree.
- Stub persona dan blok orkestrator melarang `git stash` (dipakai bersama semua worktree). Jalankan `catenext sync --platform claude-code --fix --yes` setelah upgrade (hash isi stub berubah).
- Persona read/verify (reviewer, scribe, docs, architect) boleh claim tanpa worktree meski ada reservasi branch, layout monorepo, atau lease worktree aktif milik task lain; dua claim tanpa worktree di repo yang sama tetap ditolak `repo_busy`. Persona penulis tidak berubah.
### Diperbaiki
- `review_pull_request` aksi `refresh` membaca handoff walau catatan review belum ada (tidak lagi gagal "Review tidak ditemukan di repo ini."); review sintetis memakai branch default repo via git absolut.
- Peringatan base worktree pada claim, baris worktree di `session_brief`, dan ask lease stale kini menyensor secret pada nama branch, path, dan alias.

## [0.23.0] - 2026-11-30

### BREAKING
- **Node.js minimal 22.16.0** (sebelumnya 22.12.0): `node:sqlite` `DatabaseSync.isTransaction`, yang dipakai migrasi skema dan FTS, baru ada di Node 22.16. Di Node 22.12–22.15 setiap pembukaan state gagal dengan `corrupt_state` (`cannot start a transaction within a transaction`). `engines`, README, dan pointer `CATENEXT.md` diperbarui.
- **`catenext sync` / `catenext init` butuh konfirmasi:** tanpa `--yes`, terminal (TTY) menampilkan rencana lalu bertanya `[y/N]`; stdin non-TTY (CI, skrip, agen) **tidak menulis apa pun dan keluar dengan kode 1**. Tambahkan `--yes` pada skrip/CI yang memanggil `sync`/`init` tanpa `--dry-run`.
- **`catenext verify` memeriksa drift stub Claude Code (`stubs.claude.drift`):** stub tanpa penanda versi, dengan versi berbeda dari CLI, hash isi yang tidak cocok (diedit manual), atau `name`/`description`/`model` salah kini membuat verify gagal. Perbaiki dengan `catenext sync --platform claude-code --fix --yes`; setelah setiap upgrade CLI, jalankan ulang `sync --fix`.
- **Stub orkestrator (semua platform):** teks lama `1) approve 2) revise 3) next` / `approve / revise / next` diganti alur antrean terminal (ringkas kartu read-only, arahkan manusia ke `catenext approve [--watch]`, fallback `catenext task|review approve <uuid> --if-snapshot <hex>` untuk CLI lama). Snapshot beku di `stubs-platforms.test.ts` diperbarui sengaja; hash isi pada penanda versi stub Claude Code ikut berubah.
- **Alur approval baru (antrean terminal):** orkestrator tidak lagi meminta balasan `1/2/3` di chat; ia hanya memberi tahu dan menunjuk manusia ke `catenext approve` / `approve --watch` di terminal sendiri. Aturan `permissions.ask` `Bash(catenext task approve *)` dan `Bash(catenext review approve *)` dihapus dari `.claude/settings.json` dan `.claude/settings.local.json` yang dihasilkan (dipangkas oleh `catenext sync --platform claude-code --fix`). Diperbarui: blok orkestrator, skill `human-approval-flow`, mirror README, STATUS. Catatan: `catenext approve` tersedia mulai 0.23.0 (tidak ada di 0.22.0); `catenext task|review approve <id> --if-snapshot <hash>` tetap ada dan hanya jalan dari terminal manusia.
- **Dokumen approve hanya untuk terminal manusia:** orkestrator tidak lagi menjalankan `catenext task|review approve` lewat Bash atau mengandalkan `permissions.ask`. Perintah approve ditampilkan untuk dijalankan manusia di aplikasi terminal sendiri (Terminal.app/iTerm), lalu jawab `y` pada prompt `[y/N]`; agen dan stdin non-TTY ditolak dengan `approval_requires_human`. Diperbarui: blok orkestrator, instruksi MCP, skill `human-approval-flow`, matriks izin default, mirror README, dan STATUS. Entri 0.22.0 tentang jalur non-TTY digantikan kebijakan ini. Batasan: setelan `~/.claude` dan mode bypass saat sesi dimulai tidak terdeteksi; di Windows gerbang juga membaca process table (CIM `Win32_Process`) dan menolak (fail-closed) bila tabel tak terbaca.
- **Gerbang approve juga menolak tmux/screen/zellij dan panel desktop Claude:** `$TMUX`, `$STY`, `$ZELLIJ`, atau proses induk tmux/screen/zellij (juga setelah `env -u TMUX`) ditolak dengan `approval_requires_human`, karena proses lain milik user yang sama bisa mengetik ke pane atau membaca kartunya.
- **`--mcp-command` diambil apa adanya + `--mcp-arg` baru:** `catenext init --mcp-command` kini satu program yang dipakai verbatim (spasi di path dipertahankan, tidak ada pemecahan whitespace, tanpa shell). Argumen diberikan lewat flag `--mcp-arg` yang bisa diulang. String lama bergaya `"prog arg"` ditolak dengan contoh, kecuali seluruh nilainya adalah file yang ada. Migrasi: `--mcp-command "node path/to/x.js"` menjadi `--mcp-command node --mcp-arg path/to/x.js`.
- **Root UNC/device ditolak:** `manage_roots` menolak root `\\?\`, `\\.\`, `\\host\share`, `\\wsl$` dan WebDAV sebelum memanggil fs apa pun, di semua OS; di POSIX root yang diawali `//` atau `/??/` juga ditolak. Di Windows nama device DOS reserved (NUL/CON/COMn/LPTn) ditolak. Batasan: drive letter terpetakan ke share SMB dan root lama yang sudah tersimpan di DB tidak divalidasi ulang.
- **Launcher MCP `.cmd`/`.bat` ditolak:** launcher MCP berekstensi `.cmd`/`.bat` (dan, di Windows, shim `npx`/`npm`/`pnpm`/`yarn`/`catenext` polos) ditolak dengan `McpConfigError`; pakai `--mcp-command node --mcp-arg <script>`.
- **Hash isi stub berubah lagi (bagian `## Tool hygiene`):** setelah upgrade jalankan `catenext sync --platform claude-code --fix --yes` (menggabung langkah `sync --fix` di atas; satu kali cukup).

### Ditambahkan
- **`catenext approve`:** antrean interaktif semua kartu yang menunggu (DRAFT dan NEEDS_REVIEW) dengan tombol `a` approve, `r` revise, `s` skip, `v` lihat detail, `q` keluar; kartu di-render ulang bila snapshot berubah. **`catenext approve --watch`** memperbarui antrean secara live (polling) dan keluar dengan `q`/Ctrl-C. Hanya dari terminal manusia.
- **`session_brief`:** field `pending_approvals_total` (jumlah tanpa batas) dan `approval_hint`; kartu approval kini hanya informasi.
- **Rencana drift setup (`apps/cli/src/init/drift.ts`):** `sync --dry-run` dan `init --dry-run` menampilkan daftar per file (`+` tambah, `~` ubah, `-` pensiun, `!` milik user, tidak disentuh) beserta diff lengkap untuk setiap file; perubahan yang butuh `--fix` ditampilkan terpisah. Header "Setup lama terdeteksi" muncul bila stub membawa penanda versi lama.
- **`--json` untuk `sync` dan `init`:** satu laporan dengan `ok`, `applied`, `dry_run`, `files` (path POSIX di semua OS), `findings`, `skipped`, `next_steps`.
- **Penanda versi stub Claude Code:** stub persona membawa `<!-- catenext:version X body:<sha256-12> -->` (orkestrator hanya versi); frontmatter selalu menulis `model:` (`inherit` bila kosong).
- **`claim_task` dengan `create_worktree`:** membuat worktree terkelola dan mengembalikan path-nya.
- **Windows: `catenext unlock`:** perintah (hanya dari terminal manusia) untuk menghapus lock state milik proses yang sudah tidak berjalan; tidak pernah menghapus lock milik pemilik hidup yang terverifikasi.
- **`state_busy` lebih informatif:** menampilkan pemilik lock (PID, umur, identitas); `doctor` melaporkan detail lock dan diagnostik win32.
- **CI/docs Windows:** job Windows di `windows-latest` (`check` dan `macOS` di self-hosted), runbook `docs/windows-runner.md`, dan catatan Windows di README.

### Diubah
- **Apply setup atomic:** `sync` menerapkan MCP, settings, gitignore, stub, dan pointer dalam satu transaksi; file disiapkan di file sementara lalu di-rename, dan file yang sudah terganti dikembalikan bila langkah berikutnya gagal. Pada `init`, stub agent masih ditulis di transaksi kedua setelah seed DB.
- **`sync --fix` menambahkan `--platform <id>`** yang hilang pada entry MCP `catenext`/`catenext-worker` (arg lain dan server milik user tidak disentuh); `verify` memberi peringatan (exit 0) untuk entry tanpa `--platform`.
- **Stub persona (semua platform): bagian `## Tool hygiene`:** subagen diminta mencari kode dengan tool pencarian host jika tersedia, jika tidak memakai grep/rg lewat shell (tidak mengasumsikan tool yang tak ada di daftarnya), dan di worktree terisolasi menjalankan git sebagai perintah tunggal polos dari root worktree (tanpa `cd`, `-C`, atau rantai perintah) agar tidak ditolak guardrail host. Snapshot beku `stubs-platforms.test.ts` diperbarui sengaja; hash isi pada penanda versi stub Claude Code berubah.
- **Keamanan: git/rg dipanggil via path absolut:** semua spawn git/rg (epic-run, diff review, merge dry-run, fallback CLI, revisi skill, doctor) memakai binary absolut dari PATH (tidak pernah cwd/repo, tanpa `.cmd`/`.bat` di Windows); `doctor` menampilkan path git/rg yang dipakai. Scrubber kini juga menyamarkan Azure AccountKey/SharedAccessKey, SAS `sig=`, `cmdkey /pass:`, dan password `net use`.
- **Keamanan (Windows): state file owner-only:** file state (DB SQLite, backup, staging restore) yang dibuat catenext mendapat ACL owner-only; `verify`/`doctor` memberi peringatan bila file/direktori state memberi akses melebihi user/SYSTEM/Administrators dan mencetak perbaikan `icacls`.
- **Keamanan (Windows): gerbang approve:** host agen dideteksi lewat process table (CIM `Win32_Process`) dengan fail-closed bila tabel tak terbaca.
- **Windows: retry terbatas untuk rename/rm/unlink** saat file terkunci (EPERM/EBUSY/EACCES/ENOTEMPTY); kegagalan rollback repo-files kini muncul sebagai `RollbackError` yang menyebut file terkait.
- **Windows: lock DB** mencatat waktu pembuatan proses pemilik sehingga PID yang dipakai ulang tidak menahan lock basi; bila proses tak bisa diperiksa, lock dipertahankan.
- **Windows: `approve --watch`** berjalan di konsol Windows (CR sebagai Enter, tanpa raw mode); glyph ASCII di konsol lama, override `CATENEXT_ASCII=1/0`.
- **Windows: `worktree list`** memakai porcelain `-z`.
- **Model path bersama (`core/paths.ts`):** perbandingan path aman terhadap case dan nama 8.3 di Windows; deteksi overlap scope di brief tidak peka huruf besar-kecil di Windows (POSIX tetap peka).

### Diperbaiki
- **Windows:** path di laporan `sync`/`init --json` kini memakai `/` (sebelumnya `.claude\agents\be.md`).
- **Test:** `scripts-smoke.test.ts` memakai direktori temp sendiri sehingga folder `catenext-bench-*` milik test lain tidak terhitung sebagai kebocoran (flaky di run penuh).
- **Windows (CRLF):** parse penanda/hash stub toleran CRLF dan rencana sync tidak membedakan EOL, sehingga `autocrlf` tidak lagi melaporkan drift stub palsu.
- **Windows (Wave 7–9):** entry MCP `catenext` polos yang sudah ada tidak lagi crash saat `sync` (`doctor` memberi warning, dan warning `win32.degraded` yang usang dihapus); probe lock Windows hanya memeriksa satu PID dan retry error NTFS sementara (`EPERM`/`EBUSY`/`EACCES`); parser/cek ACL mendukung principal berspasi/service account/SID tanpa spawn `icacls` saat reopen DB; timeout `merge-dry-run` di Windows dinaikkan.
- **Internal (test-only):** suite test lebih cepat dan andal di Windows (`rmTemp`, fixture git-template, timeout win32, `maxWorkers` win32, probe ACL deterministik).

## [0.22.0] - 2026-11-29

### BREAKING
- **Persetujuan hanya dari terminal manusia (`apps/cli/src/commands/approval-host.ts`, `commands/shared.ts`):** `catenext task approve` / `catenext review approve` kini menolak dengan `approval_requires_human` bila dijalankan di bawah host agen (env `CLAUDECODE`/`CLAUDE_CODE_*`/`AI_AGENT` atau proses induk `claude`), apa pun cara pemanggilannya (`catenext`, `npx`, `pnpm exec`, `node dist/index.js`), dan selalu bila stdin bukan TTY. Jalankan perintah approve di aplikasi terminal Anda sendiri lalu ketik `y`. Batasan: setelan pengguna `~/.claude` dan mode bypass saat sesi dimulai tidak terdeteksi; di Windows hanya penanda env yang dicek.

### Ditambahkan
- **Nama panggilan persona per platform:** field `Persona.platform_display_names` (skema **v15**), flag `catenext persona set <alias> --platform claude-code --display-name <nama>` (`""`/`inherit` menghapus). Stub Claude Code menampilkan nama panggilan di `description` (mis. `"be" (Sairi, role backend) … Use when asked "Sairi"`); `persona list`/`matrix` menampilkan kolom nama.
- **`catenext worktree prune --merged [--delete-branch]`:** worktree bersih yang branch-nya sudah ter-merge ke branch default kini layak dipangkas; alasan skip per path (`skip_reasons`) dan hint di `worktree list` serta `session_brief`.
- **`catenext gc`:** field `estimated_reclaimed_bytes` (estimasi pada `--dry-run`); output dry-run kini berbunyi "GC preview — would …".
- **CI:** gerbang ukuran bundle (entry `dist/index.js` < 1.000.000 B).

### Diubah
- **Bundle CLI dipecah (esbuild splitting):** `dist/index.js` turun dari ~993 KB ke ~170 KB; modul jarang dipakai dimuat lazy dari `dist/chunks/`. Paket npm kini berisi banyak file di `dist/`.
- **Indeks graph (skema v14):** indeks pada `symbols(project_id, file_id)` dan kolom FK `edges`; reindex/hapus file tidak lagi full-scan. Dua indeks duplikat dihapus.
- **`manage_roots add`** menolak `/`, `$HOME` dan induknya, folder kredensial/sistem (`~/.ssh`, `~/.aws`, `~/.config`, `/etc`, `/usr`, …), dan folder tanpa `.git`.
- **Workflow rilis:** `release-cli.yml` dipecah menjadi job `validate` (tanpa secret) dan `push` (tanpa kode dependensi, hook git dimatikan, token hanya di satu step); mirror `publish.yml` memasang npm `11.21.2` untuk npm Trusted Publishing (OIDC) dan `npm publish --ignore-scripts` (token npm lama sementara jadi cadangan).
- **Test:** asersi waktu (p50/lock/micro-reindex) hanya berjalan dengan `CATENEXT_PERF=1`; test protokol menunggu respons berdasarkan id JSON-RPC.

### Diperbaiki
- **Laporan ukuran `catenext gc` (`apps/cli/src/retention/gc.ts`):** WAL di-checkpoint sebelum mengukur `before_bytes`/`after_bytes` (sebelumnya `after_bytes` menghitung dobel dan `reclaimed_bytes` selalu 0); jumlah compact/hapus diambil dari `.changes` di dalam satu transaksi.
- **`worktree list/prune`:** file yang di-gitignore (`node_modules/`, `dist/`) tidak lagi membuat worktree dianggap kotor.
- **Lease kedaluwarsa** di task lain dalam repo yang sama dikembalikan otomatis (event `lease_expired`) alih-alih memblokir semua claim dengan `repo_busy`.
- **Pembacaan tanpa lock** kini satu snapshot (`BEGIN DEFERRED`), mencegah `corrupt_state` palsu saat ada commit bersamaan.
- **Lock file:** lock milik proses hidup tidak lagi direbut setelah 30 detik; identitas pemilik = PID + waktu mulai proses (+ hash command di macOS), sehingga PID yang dipakai ulang dikenali. Penulisan embedding dan FTS memakai lock per batch singkat; penelusuran file di luar lock.
- **Scrubber:** kredensial di URL (`user:token@host`) kini disamarkan juga pada field yang biasanya dikecualikan (`url`, `path`, `branch`, `ref`).
- **`persona set --no-sync`** kini benar-benar melewati regenerasi stub.

## [0.21.1] - 2026-11-29

### Diperbaiki
- **Kompatibilitas client MCP (`apps/cli/src/mcp/handlers/tools.ts`):** mengembalikan JSON ringkas di `content[0].text` bersama `structuredContent` pada pemanggilan tool kompak (tidak lagi mengganti `content[0].text` dengan `"ok"`), sehingga client MCP yang hanya membaca `content` (termasuk Antigravity) tetap menerima payload lengkap.

## [0.21.0] - 2026-11-29

### BREAKING
- **Gerbang approve (`catenext task approve` / `catenext review approve`):**
  - `--if-snapshot <sha256>` (64 hex huruf kecil) kini wajib pada semua jalur (`--yes` dan override env dihapus).
  - Kode error ketidakcocokan snapshot berubah dari `stale_approval` menjadi `snapshot_changed` (beserta `already_archived`, `invalid_transition`, dan `approval_declined`).
  - Terminal interaktif (`isTTY`) meminta konfirmasi `[y/N]` di stderr; pemanggilan non-TTY melewati prompt `[y/N]` namun tetap memvalidasi `--if-snapshot` di dalam transaksi SQLite agar dialog `permissions.ask` Claude Code (**Allow**) berfungsi sebagai gerbang manusia.
  - Orchestrator tidak lagi menjalankan `approve` tanpa snapshot/konfirmasi; di platform tanpa prompt izin Bash host, manusia menjalankan `catenext task|review approve <id> --if-snapshot <approval_snapshot>` di terminal sendiri.

### Ditambahkan
- **Prompt slash MCP ramah pemula & skill bawaan baru (`apps/cli/src/mcp/handlers/prompts.ts`, `apps/cli/src/seed-skills.ts`, `apps/cli/mirror/README.md`):**
  - Menambahkan 5 prompt MCP baru (`quick-start`, `status`, `plan-epic`, `impact-check`, `board-tidy`) melengkapi 3 prompt sebelumnya (`kickoff-brainstorm`, `rc-review`, `docs-hygiene`) menjadi 8 prompt siap pakai lintas IDE/CLI.
  - Menambahkan 4 skill bawaan baru (`quick-start`, `safe-edit-impact`, `human-approval-flow`, `board-tidy`) yang otomatis di-seed oleh `catenext init` / `sync` bersama `cross-agent-sync` dan `docs-hygiene`.
  - Menyusun ulang `apps/cli/mirror/README.md` agar ramah pemula di bagian atas (penjelasan 30 detik, 3 langkah mulai cepat, tabel 8 prompt MCP & kompatibilitas IDE/CLI, cheat sheet approval, 6 skill bawaan, dan ringkasan *Kalau Macet*) serta memindahkan referensi CLI/konfigurasi lanjutan ke bawah.
- **Retensi DB dua tingkat, recall `epic_summary_fts`, & pemangkasan token CLI/MCP (schema v13):**
  - **SQLite Schema v13 (`apps/cli/src/db/schema.ts`, `migrate.ts`):** menambahkan 5 composite index (`idx_epics_project_archived`, `idx_tasks_project_epic_archived`, `idx_tasks_project_archived_status`, `idx_task_deps_project_task`, `idx_embedding_chunks_project_model`) serta tabel virtual FTS5 `epic_summary_fts` dengan backfill otomatis dan sinkronisasi write-through.
  - **Recall konteks tanpa kehilangan riwayat (`packages/shared/src/search.ts`):** `search_context` kini menyertakan `"epic_summary"` pada `sources` default (`["document", "skill", "task", "epic_summary"]`) dan mencari lewat `epic_summary_fts` (dengan fallback `summary_json`), sehingga keputusan dan hasil epic yang telah diarsipkan/dikompaksi tetap dapat ditemukan.
  - **Retensi dua tingkat (`apps/cli/src/retention/`, `packages/shared/src/config.ts`, `commands/epic.ts`, `commands/ops.ts`):**
    - *Tier 1 (soft-archive):* menambahkan `retention` (`keep_recent_done_epics`, `auto_archive_done`) pada `.catenext/config.yaml` dan `catenext epic archive --done [--keep <n>] [--dry-run] [--json] [--pretty]`.
    - *Tier 2 (kompaksi fisik):* menambahkan `catenext gc [--dry-run] [--compact-history] [--json] [--pretty]` untuk membersihkan blob `instruction`/`handoff_json`/`review_json`/`feedback`/`scope_files_json` dan `task_events` non-milestone pada task `DONE` terarsip (sambil menjaga `epics.summary_json`, `epic_summary_fts`, `documents`, dan `integrated_commit_json`), menghapus `embedding_chunks` yatim, serta menjalankan `VACUUM`.
  - **Default kompak CLI & MCP (`commands/inspect.ts`, `apps/cli/src/cli/`, `mcp/handlers/tools.ts`, `packages/shared/src/{mcp-tools,brief}.ts`):** `catenext board` kini menyembunyikan epic 100%-`DONE` secara default (`--all` untuk menampilkan semua, `--verbose` untuk payload penuh), `board --json` dan `brief --json` mencetak JSON satu baris (`--pretty` untuk indentasi), serta `get_project_board`, `session_brief`, `get_project_context`, `claim_task`, dan `search_context` memakai default kompak tanpa duplikasi payload `content[0].text` saat `structuredContent` aktif.
- **Suite benchmark & evaluasi efektivitas MCP (`catenext benchmark` & `pnpm bench`, `docs/benchmark.md`):**
  - Menambahkan hook telemetry opt-in tanpa bloat `onToolMetric` di `apps/cli/src/mcp/` serta perintah `catenext benchmark` (`--iterations`, `--json`, `--pretty`, `--save`, `--root`) untuk mengukur latency `p50`/`p95` dan penghematan token pada repo aktif sambil menjaga `dist/index.js < 1 MB`.
  - Menambahkan `scripts/benchmark/` (`pnpm bench`) untuk fixture generator skala `small`/`medium`/`large`, cold-start `StdioClientTransport`, breakdown token skema per role, serta evaluasi A/B deterministik (`% Token Saved`, `Recall@5`, `Precision@5`, `MRR`, `Turns Saved`, `Drift Catch Rate`).
- **Dua server MCP & writer pengaturan terkelola untuk Claude Code (PR #93, PR #96, ADR v3):**
  - `.mcp.json` kini mengelola `catenext` (`--role orchestrator`) dan `catenext-worker` (`--role worker`), keduanya dengan `--root` absolut.
  - Menambahkan `.claude/settings.local.json` (masuk `.gitignore`) untuk `enabledMcpjsonServers`, `permissions.allow`, dan `permissions.ask` (termasuk `Bash(catenext task approve *)` dan `Bash(catenext review approve *)`) serta `.claude/settings.json` untuk `permissions.deny` bersama (`Bash(catenext epic run start *)`, aturan `Edit(...)` pada `.mcp.json`/`.claude/`/`.catenext/`, `Read(**/.env)`, dan `Read(**/.env.*)` yang juga memblokir `.env.example`).
  - Menambahkan pemeriksaan `verify` / `doctor` khusus Claude Code (`mcp.claude.worker`, `settings.claude.local`, `settings.claude.shared`, `settings.claude.conflicts`, `settings.claude.trust`, `stubs.claude.tools`) dengan perbaikan otomatis via `catenext sync --platform claude-code --fix` serta pratinjau stub pada `sync --dry-run`.

### Diubah
- **Stub `disallowedTools` persona Claude Code (PR #95):** setiap stub persona memblokir 20 tool `mcp__catenext__*` non-read-only; persona read-only (`architect`, `reviewer`, `scribe`) memblokir `Edit`, `Write`, `NotebookEdit` (menghapus `MultiEdit` usang; penulisan `Bash` menjadi *soft boundary* terdokumentasi), sementara stub orchestrator memblokir mutator `catenext-worker`.

### Diperbaiki
- **Path `--root` absolut pada `.mcp.json` Claude Code (PR #92):** `catenext init` / `sync` selalu menulis `--root` absolut pada entri MCP Claude Code.

## [0.20.2] - 2026-11-28

### Ditambahkan
- **UI CLI zero-dep, banner logo & flow setup ergonomis (`apps/cli/src/ui/`):**
  - Menambahkan primitif UI berbasis `node:util` `styleText`/`stripVTControlCharacters` (`color.ts`, `table.ts`, `badges.ts`, `banner.ts`) yang menghormati `NO_COLOR`, `FORCE_COLOR=0`, `TERM=dumb`, `--json`, dan `!process.stdout.isTTY`.
  - Menambahkan `renderCatenextBanner` (logo chain-link Unicode + wordmark `catenext`), flow interview bernomor `[1/3]`–`[3/3]` dengan `[default: ...]` (`apps/cli/src/interview.ts`), section visual di `formatInitDryRunPreview` (`apps/cli/src/init/preview.ts`), serta blok `Next Steps` pasca-`catenext init` (`apps/cli/src/commands/init.ts`).
- **Parity konteks CLI `claim`/`done` & test E2E (`apps/cli/src/fallback.ts`):**
  - `taskClaim` & `claimNewWorktree` mengirim `compact: true` dan `include_context: true`, serta `renderClaim` menampilkan `scope_files`, `verify_command`, `doc_refs`, dan `context_pack` ringkas (tanpa mengubah `--json`).
  - `taskDone` menambahkan fallback `resolveDoneGitCwd` ke `worktree_path` milik lease aktif saat dijalankan dari root utama.
  - Menambahkan test E2E multi-agent `--create-worktree` paralel (`apps/cli/src/cli-stdio.test.ts`), regresi `NO_COLOR`/non-TTY/`--json`, serta test overflow `boundClaimContextPack` (`apps/cli/src/mcp/context-benchmark.test.ts`).

### Diubah
- **Upgrade tampilan dashboard & status CLI:** memperbarui `boardShow` (`planning.ts`), `formatWatchSnapshot` (`watch.ts`), `formatWorktreeStatus` (`worktree-status.ts`), `formatDoctorReport` (`doctor.ts`), `formatChecks` (`verify.ts`), `taskLog`/`renderPermissions` (`fallback.ts`), dan `epic run` non-`--json` (`commands/epic.ts`) memakai `renderTable`, `statusBadge`, `checkBadge`, dan `formatRelativeTime`.
- **Kebijakan kapabilitas persona terpadu (`@catenext/shared`):** memusatkan `isReadVerifyPersona` dan `getPersonaPermission` di `packages/shared/src/persona.ts`, mengklasifikasikan `architect` sebagai `read/verify` bersama `reviewer`, `scribe`, dan `docs`.
- **Pemangkasan token delegasi subagent:** `claimResponse` (`apps/cli/src/local-claim-response.ts`) mengosongkan duplikasi `persona.rules` saat `compact: true`; `renderSubagentBody` (`apps/cli/src/subagents.ts`) dan `renderMasterPrompt` (`apps/cli/src/agents/entry-pointers.ts`) memangkas boilerplate berulang, memperbaiki contoh CLI (`--create-worktree`, `cd <worktree_path>`, `--verify`), memisahkan alur `read/verify` non-reviewer, dan menambahkan checklist `diff_meta.scope_drift` & `task_verify_command` untuk `reviewer`.
- **Konsolidasi migrasi retensi SQLite (schema v12):** menggabungkan `ensureRetentionColumns` ke dalam `SCHEMA_MIGRATIONS` v9 dan v12 (`SCHEMA_VERSION = 12` di `apps/cli/src/db/schema.ts` dan `apps/cli/src/db/migrate.ts`).

### Diperbaiki
- **Hardening `PersonaModelNameSchema` & frontmatter YAML/TOML:** memperketat validasi nama model persona (`packages/shared/src/mcp-tools.ts`) serta menambahkan `yamlScalar` quoting dan `tomlQuote` sadar-karakter-kontrol pada `apps/cli/src/subagents.ts`.
- **Frontmatter `orchestrator.md` Antigravity, sanitasi `clientInfo`, & skema `EpicRunOutput`:** menghilangkan `subagent: true` / `mainAgent: false` pada `renderOrchestratorStub` untuk Antigravity (`apps/cli/src/subagents.ts`), menyaring karakter kontrol pada `clientInfo` MCP (`apps/cli/src/mcp/server.ts`), dan memperketat skema `EpicRunOutput` (`z.strictObject`).

## [0.20.1] - 2026-11-28

### Ditambahkan
- **Orchestrator sadar-platform & model persona per platform (PR #90):**
  - **Deteksi `runtime.platform`:** menambahkan `--platform <id>` pada konfigurasi MCP (`mcp-config.ts`) dengan fallback `clientInfo` dari MCP `initialize` (`mcp/server.ts`), serta mengekspos `runtime` (`platform`, `client_name`, `client_version`, `subagent_dir`) pada `session_brief` dan `get_project_context`.
  - **Model persona per platform & `persona matrix` (SQLite schema v11):** menambahkan `personas.platform_models_json`, `PersonaSchema.platform_models` (default `"inherit"`), opsi `catenext persona set <alias> --platform <id> --model <model>` / `upsert_persona`, serta perintah `catenext persona matrix`.
  - **Render stub subagent per platform:** `apps/cli/src/subagents.ts` merender `platform_models[platform]` ke stub native lintas platform dan menyelaraskan hint orchestrator dengan `runtime.platform`.

### Diubah
- **Frontmatter izin & tool native lintas platform (`apps/cli/src/subagents.ts`):** menyelaraskan frontmatter izin/tool pada stub subagent untuk `opencode` (`mode: subagent` + `permission.edit`), `claude-code` (`disallowedTools` untuk `read`/`verify`), `vscode` (daftar `tools` untuk `read`/`verify` vs `implementer`), `codex` (`sandbox_mode` `read-only` vs `workspace-write`), dan `antigravity` (dipertahankan).

## [0.20.0] - 2026-11-28

### Ditambahkan
- **Opt-in Hybrid Progressive Semantic Embeddings (PR #87, `0751b1b`):**
  - Menambahkan konfigurasi opsional `embeddings` (`ollama` | `gemini` | `openai`, API key hanya dari env var `GEMINI_API_KEY`/`OPENAI_API_KEY`, validasi endpoint) pada `Packages/shared` & `apps/cli/src/config.ts`.
  - Menambahkan tabel SQLite **schema v10** `embedding_chunks` (`sha256`, `model`, `dims`, `vector` BLOB) beserta client `fetch` zero-dependency di `apps/cli/src/embeddings.ts`.
  - Menambahkan `catenext index --embeddings` (incremental `sha256` chunk caching), ranking hybrid Vector Cosine + FTS5 BM25 via *Reciprocal Rank Fusion* (`RRF_K = 60`) di `search_context` dengan fallback otomatis ke FTS5, serta reranking opsional `context_pack` dalam batas `4,096 B`.
- **Unit test `@catenext/shared` (PR #86, `6cba49d`):** menambahkan `brief.test.ts` (`findScopeFileOverlaps`, `briefText`) dan `review.test.ts` (`PullRequestUrlSchema`).

### Diubah
- **Lock-free reads & efisiensi SQLite (PR #86, `6cba49d`):** merutekan panggilan MCP read-only tanpa `lease_id` melalui `store.read` bebas lock, caching `tableColumnNames` per handle `DatabaseSync` (`WeakMap`), menambahkan `LocalStore.taskTransaction` (`loadTask`/`saveTask`), dan membatasi `checkGraphFreshness` dengan TTL 5 detik + signature `mtime` `.git/index`/`.git/HEAD`.
- **Modularisasi CLI & default `--role orchestrator` (PR #85, `294fad4`):** memindahkan subcommand dari `apps/cli/src/index.ts` (1.905 → 51 baris) ke `apps/cli/src/commands/*`, default `--role orchestrator` & `stableScriptPath` di konfigurasi MCP, serta fallback interaktif `prompts/get` (`kickoff-brainstorm`, `rc-review`).
- **Stub `reviewer` & kecepatan tes CI (PR #86, `6cba49d`):** membedakan alur stub `reviewer` (`review_pull_request` / `catenext review`), menambahkan `disallowedTools: [write_file, edit_file]` pada stub read/verify Antigravity, dan memindahkan matriks tes CRUD/index ke in-process (`server.test.ts`, `graph-index.test.ts`).

### Diperbaiki
- **Hardening scrubber, lock & review CLI (PR #86, `6cba49d` & PR #87):** menyaring input tool MCP tak terdaftar (`DEFAULT_SCRUB_SKIP_KEYS`), output tool MCP & `resources/read`, pesan `network_error` embeddings, serta secret multi-kata berkutip; melayani `catenext://handoffs/{task_id}` via `loadTask`; menegakkan `0o600` di `withWriteLock` & menolak lock file hardlink (`st.nlink !== 1`); menyelaraskan `detail_pointers.git_diff_command` dengan `diffMeta.base_ref` dan menambahkan `.choices(["approve", "request_changes"])` pada `--decision`.

## [0.19.0] - 2026-11-28

### Ditambahkan
- **MCP vNext (`apps/cli/src/mcp/`):**
  - Menambahkan `--role reviewer` (**11** tool read-only/review) pada `catenext mcp`.
  - Menambahkan tool MCP `worktree_status` (inspeksi dirty/ahead/overlap worktree & lease secara read-only, plus dry-run konflik `git merge-tree --write-tree`) dan `epic_run` berbatas (`preview`, `resume`, `pause`, `close`; `start` wajib lewat CLI).
  - Menambahkan `resources/subscribe` dengan notifikasi `notifications/resources/updated`, serta `logging/setLevel` dengan notifikasi `notifications/message`.
  - Menambahkan fallback interaktif pada `prompts/get` (`apps/cli/src/mcp/handlers/prompts.ts`) saat `goal` atau `task_id` tidak diisi (PR #85, `294fad4`).
- **Peringatan overlap di `session_brief`:** mendeteksi tabrakan `scope_files` dan worktree secara lock-free di `hints`.
- **Micro-reindex graf & pemetaan test scope:** menambahkan `microReindexModifiedFiles` (`<= 10` berkas) untuk `--summary`/`--impact` dan `mapScopeFilesToTests` untuk mengisi `ClaimContextPack.test_files` dalam batas `4096 B`.
- **Gate regresi & benchmark CI (`apps/cli/src/mcp/context-benchmark.test.ts`):** menegaskan anggaran latensi warm-cache `< 15 ms` p50, lock-free `enrichReviewResult`, micro-reindex, batas byte `ClaimContextPack`, dan batas ukuran bundle CLI (`< 1 MB`, `876.5kb`).

### Diubah
- **RBAC & katalog MCP:** memperketat `--role worker` menjadi **14** tool (tanpa `save_repo_skill`); total katalog kini **31** tool default (**35** dengan `--allow-crud`).
- **Default `--role orchestrator`, `stableScriptPath` & modularisasi CLI (PR #85, `294fad4`):** konfigurasi MCP yang dihasilkan kini default ke `--role orchestrator` dengan `stableScriptPath` (`apps/cli/src/init/mcp-config.ts`, `mcp-entry.ts`, `node-command.ts`), dan `apps/cli/src/index.ts` dimodularisasi ke `apps/cli/src/commands/*`.
- **`get_project_board` kompak:** mendukung mode ringkas dan terfilter untuk menghemat token respons.
- **`buildReviewContextPack` bebas kunci writer SQLite + cache LRU:** memindahkan pengambilan diff git & pengayaan pack (`enrichReviewResult`) ke luar transaksi writer SQLite dengan cache LRU 64 entri berbasis `(task_id, head_sha)` (p50 klaim review `3.31 ms` dari baseline `118.99 ms`).

### Diperbaiki
- **Hardening subprocess git, batas `realRoot`, dan scrubber:** membersihkan seluruh env `GIT_*`, menerapkan `--end-of-options` / `--` / `--no-ext-diff` / `--no-textconv`, menyaring path `handoffFiles` tidak aman pada fallback `handoff_only`, dan memperluas `scrubText` ke output diff, worktree, overlap, dan review.
- **Guard lint `epic run` (PR #85, `294fad4`):** mengganti non-null assertion pada `handleEpicRun` dengan guard runtime `requireEpicRunField`.
- **Stabilitas tes LRU `review-context.test.ts`:** memparalelkan pengisian cache per batch agar tidak timeout 5000 ms saat eksekusi paralel penuh.

## [0.18.0] - 2026-11-28

### Ditambahkan
- **MCP Protocol v2 (`apps/cli/src/mcp/`):**
  - Menambahkan `resources/list`, `resources/read`, dan `resources/templates/list` (`catenext://documents/{slug}`, `catenext://handoffs/{task_id}`) serta emisi `resource_link` tergerbang protokol (`>= 2025-06-18`) untuk payload besar.
  - Menambahkan `prompts/list` dan `prompts/get` (`kickoff-brainstorm`, `rc-review`, `docs-hygiene`) dengan validasi parameter `-32602`.
  - Menambahkan `annotations` MCP standar (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) pada seluruh 33 tool di `catalog.ts`.
  - Menambahkan `structuredContent` pada `tools/call` dan `outputSchema` kompak pada `tools/list` untuk klien `>= 2025-06-18` dengan kompatibilitas penuh untuk klien `< 2025-06-18`.
- **Deklarasi tool stub Antigravity:** `apps/cli/src/subagents.ts` kini mendeklarasikan frontmatter `tools` sesuai peran pekerja (`read, search, write, edit, terminal`) vs `reviewer`/`scribe` (`read, search, verify`).
- **Benchmark terukur MCP & bundle:** menambahkan benchmark context-pack, compact handoff, dan ukuran bundle CLI di `apps/cli/src/mcp/context-benchmark.test.ts` dan `docs/benchmarks/`.

### Diubah
- Memecah `apps/cli/src/mcp/server.ts` menjadi router JSON-RPC tipis dan domain handler (`handlers/types.ts`, `handlers/protocol.ts`, `handlers/resources.ts`, `handlers/tools.ts`, `handlers/prompts.ts`).
- Memecah `LocalService` menjadi `local-claim-response.ts` dan `local-review-workflow.ts`, serta memecah `graph-index.ts` menjadi `graph-parser.ts` dan `graph-import-resolver.ts`.
- Memangkas 63 modul locale Zod yang tidak terpakai pada `apps/cli/build.mjs` (`zodEnOnlyLocalesPlugin`) sehingga ukuran `dist/index.js` turun ke ~849.9 KB.
- Mengoptimalkan latensi `buildReviewContextPack` dengan menggabungkan `git diff`/`diff-tree --raw --numstat -z -M` dan menghapus panggilan `git` redundan (~73% lebih cepat pada p50).
- Memindahkan `discoverSkillCatalog` ke luar transaksi writer SQLite pada `claim_task`, memprioritaskan baris/heading task-ID pada excerpt `sync-board`, serta mengizinkan spasi pada `git_paths` handoff sambil tetap menolak karakter kontrol dan deklarasi kode.

### Diperbaiki
- Mereset `supportsStructuredContent = false` saat reconnect transport di `apps/cli/src/mcp/server.ts`.
- Menghilangkan 11 warning Biome `noNonNullAssertion` dan menaikkan timeout `context-benchmark.test.ts` ke `60_000` ms untuk stabilitas Windows CI.

## [0.17.0] - 2026-11-28

### Ditambahkan
- **Epic run lokal berbatas:** perintah `catenext epic run` (preview/start/resume/pause/close/review/verify) dengan tabel SQLite `epic_runs` (**schema v8**, dipertahankan di **v9**) yang mengikat checkout worktree ke satu epic terbuka per repo.
- **Katalog skill terpadu ber-provenance:** `discoverSkillCatalog` menyatukan skill proyek (`.catenext/skills` + native) dan, bila diizinkan, skill user-installed global tanpa menyalin, mengubah, atau mengeksekusi file sumber.
- **Context pack reviewer kompak:** `review_context_pack` pada claim/refresh reviewer (terikat `head_sha`, batas byte UTF-8 JSON) agar delegasi review hemat-token tanpa memuat board penuh.
- **Ringkasan epic berversi + arsip lokal dapat dibalik:** kolom `epics.summary_json` serta `archived_at` pada epic/task (**schema v9**) dengan alur archive/restore lokal yang dapat dibalik.

### Diperbaiki
- Windows `assertRunCheckout`: menyamakan path worktree lewat `git rev-parse --show-toplevel` dan mengeraskan kunci porcelain/path (termasuk bentuk `\\?\`, slash, serta short vs long) agar claim epic run tidak gagal false-negative di Git-for-Windows.

## [0.16.0] - 2026-11-27

### Ditambahkan
- **Delegasi subagent hemat-token (1-shot claim):**
  - Pada MCP `claim_task`, kirim `task_id`, `agent_alias` untuk task berpersona, dan `worktree` (`session_id`, `branch`) bila diwajibkan, misalnya di monorepo. Tambahkan `include_context: true` untuk meminta `context_pack` opsional (`epic_summary`, `sync_board_excerpt`, `skills_hint`, `graph_slice`); `compact: true` meringkas handoff dependensi. Batas 4.096 byte JSON UTF-8 hanya berlaku untuk `context_pack`; konteks opsional yang dipangkas demi batas ini ditandai `truncated: true`.
  - `graph_slice` dapat menyertakan `symbol_locations` (maks 3 nomor baris awal berbasis 1 per file) bila indeks dan metadata file mendukung serta masih muat dalam batas konteks. Lokasi ini tidak dikembalikan oleh `graph_neighbors`.
  - `create_tasks` dan `update_task` menerima metadata lingkup terstruktur (`scope_files`, `verify_command`, `doc_refs`); `claim_task` mengembalikannya pada objek `task` bila tersimpan. Migrasi idempoten **SQLite schema v7** menambahkan `scope_files_json`, `verify_command`, dan `doc_refs_json` pada tabel `tasks`.
  - `session_brief.hints` (maks 6 hint ringkas) yang memberi peringatan saat indeks graf kode stale atau terdeteksi overlap file antar-worktree.
- **Code Graph v2:**
  - Peningkatan ke parser graf v2 memperbarui indeks proyek, termasuk label simbol `* (<spec>)` dan deduplikasi `reexport` untuk barrel wildcard `export * from "<spec>"`.
  - Resolusi `tsconfig.json` `references[]` (kedalaman maks 8, maks 64 config, tetap dalam batas `realRoot`).
  - Filter `prefix` pada `graph_summary` (dan catatan scope `prefix=` di `renderArchitectureMarkdown`).
  - Batching `graph_neighbors` melalui `paths[]` (1–5 file sekaligus) dan opsi `include_symbols` (`files[]` dengan hingga 12 simbol per file).
  - Fast-path `catenext index --summary` / `--impact` melewati re-index saat indeks masih fresh (`--force` untuk memaksa rebuild), serta validasi eksplisit menolak `--impact --depth > 3`.
- **Higiene worktree:** `catenext worktree status [--json]` (`apps/cli/src/worktree-status.ts`) mendeteksi file commit-ahead terhadap base branch (`ahead_count`, `ahead_files` maks 50) dan menggabungkannya dengan file kotor dalam perhitungan `overlaps` lintas worktree.

### Diubah
- Stub worker (`apps/cli/src/subagents.ts`) memakai alur direct-claim saat `TASK_ID` tersedia di brief (`compact: true`, `include_context: true`), dan template brief orchestrator diringkas menjadi `TASK_ID` / `WORKTREE` / `GOAL` / `FILES` / `CONTRACTS` / `VERIFY` / `CONSTRAINTS` / `DONE WHEN`.
- Deskripsi katalog MCP (`apps/cli/src/mcp/catalog.ts`) untuk `claim_task`, `graph_neighbors`, dan `graph_summary` diselaraskan dengan fitur baru.

## [0.15.0] - 2026-11-27

### Ditambahkan
- Resolusi import monorepo & `tsconfig.json` pada `apps/cli/src/db/graph-index.ts`: membaca `pnpm-workspace.yaml`, `package.json` (`workspaces`, `exports`, `main`, `module`, `types` termasuk pemetaan `dist/`/`build/`/`out/`/`lib/` dan `.d.ts` ke `src/`), serta `tsconfig.json` (`baseUrl`, `paths`, `extends` dengan stripping komentar JSONC aman) dalam batas ketat `realRoot` + guard symlink.
- Ekstraksi barrel re-export (`export * from`, `export type * from`, `export * as <ns> from`, `export { ... } from`) sebagai simbol dan edge `reexport` sehingga file barrel `index.ts` tidak lagi melaporkan `0` simbol atau putus edge dependensi.
- Pemeriksa kesegaran indeks berbatas `checkGraphFreshness` (maks 100 file via `lstat`/`realpath`/`mtime_ms` tanpa membaca isi file; 64 direktori / 256 entri saat belum terindeks) yang menambahkan hint opsional `stale` dan `stale_reason` (`not_indexed`, `missing_files`, `modified_files`) di `graph_summary`, `graph_impact`, `graph_neighbors`, dan `symbol_search`.
- Tool MCP read-only `graph_impact` (`depth` 1–3 default `2`, `limit` 1–40 default `20`, `include_tests` default `false`) untuk menelusuri dependent transitif balik sebelum refactor (katalog kini **29** tool default; **33** dengan `--allow-crud`) beserta CLI `catenext index --impact <path> [--depth <n>] [--limit <n>] [--include-tests] [--json]`.
- Perintah read-only `catenext worktree status [--json]` (`apps/cli/src/worktree-status.ts`) untuk memeriksa branch, jumlah file kotor (`dirty_count`), daftar `modified_files` (maks 50), enrichment lease SQLite aktif, dan peringatan `OVERLAP` file yang diubah bersamaan di beberapa worktree.

### Diubah
- Optimasi token `graph_summary` (`packages/shared/src/brief.ts`, `apps/cli/src/db/graph-summary.ts`): menaikkan batas `depth` dari `3` ke `5` (default `2`) untuk pengelompokan monorepo lebih granular serta menyaring file test (`include_tests: false` default) agar tidak menggelembungkan hub produksi dan diagram Mermaid; CLI `catenext index --summary` mendukung `--include-tests`.
- Penyelarasan dokumentasi `README.md`, `apps/cli/README.md`, `apps/cli/mirror/README.md`, `docs/blueprint.md`, dan `docs/STATUS.md`.

### Diperbaiki
- Merakit fixture uji `google_api_key` di `apps/cli/src/scrubber.test.ts` secara dinamis agar tetap menguji sensor tanpa memicu false-positive GitHub Secret Scanning / Push Protection.
- Normalisasi path worktree yang hilang/prunable di `apps/cli/src/worktree-status.ts` pada Windows dan penambahan timeout `20_000` ms pada uji multi-proses `apps/cli/src/local-service.test.ts`.
- Menambahkan `paths-ignore` untuk perubahan dokumentasi/lisensi pada `.github/workflows/ci.yml` dan `apps/cli/mirror/.github/workflows/ci.yml`.

## [0.14.1] - 2026-11-27

### Diperbaiki
- Mengganti regex tag `<script>` di `extractSfcScriptBlocks` (`apps/cli/src/db/graph-index.ts`) dengan linear character/index scanner (`findTagClose`, `isAllowedScriptType`) untuk menutup alert CodeQL `js/bad-tag-filter`, menangani variasi penutup (`</script >`, `</SCRIPT ...>`), quoted `>` pada atribut, dan batas nama tag (`<scripture>`).

## [0.14.0] - 2026-11-27

### Ditambahkan
- Polyglot code graph & FTS5 search: dukungan `.php` (resolusi `use` via `composer.json` PSR-4 `autoload`/`autoload-dev` dalam batas `realRoot`), `.vue`/`.svelte` (ekstraksi blok `<script>` dengan offset baris), ekstraksi simbol `.java`/`.kt`, serta resolusi import lokal untuk Go (`go.mod`), Rust (`mod`, `crate::`, `super::`, `self::`), dan Python lokal/relatif tanpa membuat edge palsu ke stdlib/dependensi eksternal.
- Ekstensi FTS5 `TEXT_EXT` di `code-search.ts`: `.php`, `.vue`, `.svelte`, `.astro`, `.graphql`, dan `.proto`.
- Peta arsitektur hemat-token: tool MCP read-only `graph_summary` (`depth`, `max_hubs`, `include_mermaid`) pada katalog `orchestrator` & `worker` (total 28 tool default; 32 dengan `--allow-crud`), serta flag `catenext index --summary`, `--write-doc [slug]` (default `architecture`, `kind: "architecture"`), `--depth <n>`, `--max-hubs <n>`, dan `--json`.
- Smoke check bundle terisolasi (`--version`, `init`, dan `mcp` JSON-RPC `initialize`) pada `apps/cli/mirror/.github/workflows/ci.yml`.

### Diubah
- Penutupan handle SQLite mandiri di `code-search.ts`, `graph-index.ts`, dan `graph-summary.ts` memakai `checkpointWalAndClose` untuk mencegah file `-wal`/`-shm` tertinggal, serta sanitasi cell tabel Markdown (`|`, backtick, CR/LF) di `renderArchitectureMarkdown`.
- Penyelarasan dokumentasi `README.md`, `apps/cli/README.md`, `apps/cli/mirror/README.md`, `docs/blueprint.md`, dan `docs/STATUS.md`.

## [0.13.0] - 2026-11-27

### Ditambahkan
- SQLite schema v6 (`code_search_files` + `code_search_fts` FTS5 `unicode61` dengan fallback `LIKE` via `SAVEPOINT`) menggantikan cache JSON `.catenext/cache/*.json` (pruning aman dengan mempertahankan `cli-session-id`).
- Shared `.gitignore`-aware `workspace-walk` untuk graph indexing & code search (root + nested `.gitignore`, extra skip dir, batas 256 KiB per file, serta guard `lstat`/`realpath` terhadap symlink loop).
- `catenext backup <out>` (`VACUUM INTO`, rename atomik, izin `0o600`, guard `--force`) dan `catenext restore <file>` (validasi file reguler non-symlink, header SQLite, `integrity_check`, verifikasi tabel Catenext, serta salinan cadangan sebelum swap `--force`).
- CI lintas-platform (`Linux ARM64`, `macOS`, `Windows`) dan smoke check bundle CLI (`.github/scripts/smoke-cli-bundle.mjs` + `.gitattributes` LF).

### Diubah
- Lifecycle SQLite WAL: `PRAGMA wal_checkpoint(TRUNCATE)` pada `postAction` CLI (kecuali `doctor`/`watch`/`mcp`/`config`/`verify`) dan shutdown MCP (`beforeExit`/`SIGINT`/`SIGTERM`).
- Keamanan & stdio MCP: perluasan pola sensor `scrubber.ts` (`url_password` + token provider sambil menjaga link PR, SHA commit, UUID), batas frame stdio 1 MiB (`STDIO_DEFAULT_MAX_LINE_SIZE`) dengan `StdioBufferError` + pemulihan JSON-RPC `-32600`, serta penghapusan `apps/cli/AGENTS.md` yang usang.
- Upgrade **Master Prompt** di `apps/cli/mirror/README.md` serta penyelarasan `README.md` dan `apps/cli/README.md`.

## [0.12.0] - 2026-11-27

Rilis tunggal Epic A (DX onboarding) + Epic B (siklus dokumen) + Epic C (CRUD persona/skill).

### Ditambahkan
- `catenext init --dry-run`: pratinjau seed persona SQLite dan rencana stub agen lewat helper yang sama dengan apply, tanpa menulis config, state, atau file stub.
- `catenext doctor` dan `catenext verify`: inventori read-only artefak onboarding (`CATENEXT.md`, blok `AGENTS.md`, entry pointer platform, stub agen) plus tips perbaikan bernomor (`sync --force`, `verify`, …); juga melaporkan skill tidak valid dan stub persona hilang.
- Dukungan VS Code kelas pertama: `.vscode/CATENEXT.md`, stub `.github/agents` (Copilot-native), baris **Mulai cepat** di README; `init`/`sync` tidak lagi memperlakukan `vscode` sebagai MCP-only.
- SQLite schema v5: kolom `documents.archived_at` untuk soft-archive dokumen proyek (migrasi idempoten; baris lama tetap aktif).
- MCP `archive_document` / `restore_document`; filter opsional `include_archived` pada `get_project_context` dan `search_context` (default menyembunyikan terarsip).
- CLI `catenext doc archive|restore`, `doc list --include-archived`, serta `doc get --outline` / `--section` terhubung ke pembacaan MCP yang sama.
- Skill repo `docs-hygiene`: arsip/restore nyata, audit lewat `get_project_context` + `include_archived`, dan panduan memecah dokumen panjang.
- `catenext persona remove` (CLI + MCP) dengan guard lease aktif / pemilik workspace root; regenerasi stub IDE setelah `persona set|remove` (`--no-sync` / `--platform`).
- CLI `catenext skill list|create|set|remove` (+ `load`) untuk skill Markdown di `.catenext/skills/`.

### Diubah
- Interview `init`: rekomendasi platform mengikuti platform terdeteksi; default seed persona **`matched`**; entry pointer platform hanya direncanakan lewat `planInit` (satu jalur perencanaan).
- Dokumentasi: paste master prompt pendek selaras `renderMasterPrompt` / `CATENEXT.md`; tips locale (`session_prefs.locale`) di README mirror serta baris platform VS Code di panduan platform.
- Indeks dokumen default (`doc list`, konteks MCP, pencarian) mengecualikan slug terarsip; `save_document` mempertahankan `archived_at`.
- README mirror: baris **Mulai cepat** dan bagian **Dokumen dan skill** menjelaskan outline, section, arsip/restore, CRUD persona/skill, filter import template, serta pemetaan perintah CLI ↔ tool MCP.

## [0.11.1] - 2026-11-27

### Diubah
- Dokumentasi publik (README mirror): **Mulai cepat**, panduan starter prompt untuk manusia, diagram alur agen, serta dokumentasi `template export|import` dan `catenext watch`.
- README CLI internal: contoh `catenext watch`.

## [0.11.0] - 2026-11-27

### Ditambahkan
- `catenext template export` / `catenext template import` untuk bundle personas + skill repo (JSON `catenext.persona-skills` v1) dengan scrubbing secret; opsi `--dry-run`, `--personas-only`, `--skills-only`.
- Stub agen IDE lebih native: Cursor (`model: inherit`), Antigravity (`.agents/agents` + flag subagent), Codex (`.codex/agents/*.toml`), serta entry pointer Claude Code yang diperkaya.
- `catenext watch` (`--interval`, `--once`, `--epic`, `--json`): ringkasan terminal board, lease/worktree aktif, pending approval, dan `task_events` terbaru lewat polling SQLite read-only tanpa mengunci writer.

## [0.10.0] - 2026-11-27

### Ditambahkan
- Managed worktrees: `claim --create-worktree` / `--worktree`, `worktree list`, dan `worktree prune` (preview default; `--apply` hanya menghapus checkout managed yang eligible — bukan primary/active/dirty/unmanaged, dan tidak menghapus branch).
- `catenext doctor` (read-only; `--fix` hanya perbaikan aman mode/izin file state; tidak pernah prune worktree).
- Stable Node launcher: `init`/`sync` memilih ServBay/nvm `current` atau `node` di PATH daripada `process.execPath` yang berversi; override dengan `--mcp-command`.
- MCP planning CRUD (`update_task`, `update_epic`, `set_dependencies`, `cancel_task`) tersembunyi/ditolak kecuali proses diluncurkan dengan `--allow-crud` eksplisit (role worker tetap ditolak); approval tetap CLI-human-only.
- SQLite schema v4: persistensi `position` task serta resolusi persona ID namespace proyek.

### Diubah
- Doctor memakai inventori registrasi Git worktree (bukan lifecycle inventory penuh) agar tetap read-only dan independen dari ketersediaan SQLite.

## [0.9.0] - 2026-11-27

### Ditambahkan
- Filter katalog MCP opsional lewat `catenext mcp --role <orchestrator|worker>`; tanpa flag, semua tool tetap tersedia.
- `get_document` dapat mengembalikan outline heading Markdown (`outline_only`) atau satu bagian (`section`). `claim_task` dengan `compact: true` mengembalikan ringkasan handoff dependensi; handoff lengkap tetap menjadi default dan bisa dibaca lewat `get_project_context` dengan lease aktif.
- `catenext log` mendukung filter `--event`, `--actor`, dan `--since`, serta keluaran `--format table|json|csv`. Opsi `--json` tetap tersedia.

### Diubah
- Katalog `tools/list` MCP lebih ringkas: deskripsi dipendekkan dan metadata JSON Schema yang berulang dikurangi, tanpa melonggarkan validasi input.
- Server MCP memakai implementasi stdio internal yang ringan. Paket CLI dibundel tanpa dependensi npm runtime.
- Kebijakan MCP konsisten menolak `approve_plan` dan `approve`, serta mengarahkan pengguna ke `catenext task approve` dan `catenext review approve` di CLI.
- Validasi skill repo diperketat: indeks melaporkan nama duplikat atau skill tidak valid, dan pembacaan serta penulisan memeriksa path, isi skill, dan indikasi secret.

## [0.8.0] - 2026-11-27

### Ditambahkan
- Task & Epic CRUD lokal: `catenext epic update`, `catenext task update` (`--title`, `--prompt`, `--persona`, `--role`, `--repo`, `--clear-stale`), `catenext task cancel`, dan `catenext task deps` dengan validasi dependensi dan deteksi siklus DAG serta audit event `task_events`.
- Template epic siap pakai (`EPIC_TEMPLATES`: `fitur-login`, `crud-api`) lewat `catenext epic templates` dan `catenext epic create --template <id>`, serta pembuatan task inline via flag pada `catenext task create` (`--title`, `--prompt`, `--persona`, `--role`, `--repo`, `--depends-on`, `--requires-approval`).
- Paparan opsional `session_prefs.locale` pada respons MCP `session_brief` dan `get_project_context`.
- Flag `--force` pada `catenext sync` untuk memaksa pembaruan entri MCP, blok `AGENTS.md`, `CATENEXT.md`, pointer platform, dan stub agen.
- Rangkaian unit test dedicated untuk `verify.ts`, `interview.ts`, `planning.ts`, dan `agents/entry-pointers.ts`, plus cakupan test baru untuk CRUD, `sync --force`, `planRemove`, `SUBAGENT_DIRS`, dan validasi URL PR multi-Git.

### Diubah
- `planRemove` kini membersihkan stub di semua platform terpilih beserta `CATENEXT.md` dan `PLATFORM_ENTRY_FILES`; `planSync` memakai perbandingan `Set` untuk perubahan platform; dan `SUBAGENT_DIRS` untuk `codex`/`vscode` tidak lagi jatuh ke `.claude/agents`.
- `PullRequestUrlSchema` digeneralisasi untuk GitHub, GitLab (`/merge_requests/`, `/-/merge_requests/`), Bitbucket (`/pull-requests/`), dan Gitea (`/pulls/`), serta `PullRequestRefSchema.url` menjadi opsional untuk mendukung review lokal tanpa URL PR.

## [0.7.0] - 2026-11-27

### Ditambahkan
- MCP tool `search_code` dengan cuplikan kode kontekstual (`context_lines`), plus dukungan `workspace_roots` pada `catenext index` dan fallback Node.js saat `rg` tidak tersedia.
- Metadata worktree pada lease (`worktree.session`, `worktree.branch`, `worktree.base_branch`, `integrated_commit`), pembersihan otomatis lease kedaluwarsa, serta peringatan dirty tree saat handoff.
- SQLite `WAL` mode, `busy_timeout = 5000`, `foreign_keys = ON`, permission file `0o600` (`.sqlite`, `-wal`, `-shm`), recovery lock stale berbasis PID + timestamp + symlink/hardlink check, path baca read-only tanpa `.lock`, partial diff write (`saveProjectDiff`), serta migrasi skema idempoten (`v1 -> v2 -> v3`).
- Tabel audit `task_events` di SQLite untuk mencatat `claim`, `release`, `block`, `handoff`, `manage_task`, `review_pull_request`, dan `lease_expired`, beserta perintah CLI `catenext log [task_id] [-n/--limit] [--json]`.
- Subcommand CLI `catenext permission` (`list`, `set`, `grant`, `revoke`) untuk mengelola matriks permission lokal, serta pemeriksaan mode `0o600` file SQLite pada `catenext verify` di POSIX.

### Diubah
- Perbaikan code graph: resolusi ekstensi `.js`/`.ts`/`.tsx`/`.jsx` dan `index.*`, `graph_neighbors` depth=2 yang akurat, incremental re-index berdasarkan mtime/hash, dan ekstraksi simbol multi-bahasa (TS/JS, Python, Go, Rust).
- `scrubber.ts`: sensor nilai secret pada key JSON/objek terpetik (`"api_key": "..."`, `'token': '...'`) tanpa merusak JSON valid atau melakukan redaksi ganda; penyatuan `SCRUB_TOOL_FIELDS` dan `DEFAULT_SCRUB_SKIP_KEYS` (termasuk `path` dan `query`) di MCP server dan `LocalService`.
- Penegakan matriks permission pada `upsert_persona` dan pengaturan via agent, serta validasi `manage_roots add` agar hanya menerima direktori nyata non-symlink.

## [0.6.2] - 2026-11-27

### Ditambahkan
- README: bagian **Memperbarui Catenext** (upgrade CLI + `sync --force` + restart IDE).

### Diubah
- README mirror publik: logo/wordmark Catenext + badge npm di header.
- Master prompt / aturan orchestrator: jika research, fetch, browser, atau akses lain
  tidak tersedia, minta izin/bantuan user (`ACCESS NEEDED`) — jangan mengarang hasil.
- Aturan eksplisit: **jangan pernah mempublikasikan** kredensial atau secret krusial
  (handoff, docs, git, PR, issues) — cukup path; scrubber tetap best-effort.
- Cheat sheet master prompt: baris upgrade CLI.

## [0.6.1] - 2026-11-27

### Diubah
- Seed persona default **`matched`**: hanya subagent yang cocok dengan stack/repo
  (mis. React → `fe`+`reviewer`; API Go → `be`+`reviewer`). Role lain (`tester`,
  `security`, `scribe`, …) ditambah nanti lewat `catenext persona set` + `sync`.
- Interview `init` / `interview_setup`: opsi `matched` (rekomendasi), `minimal`, `all`, `none`.
- Deteksi stack Android (`build.gradle`, `AndroidManifest.xml`, …).

## [0.6.0] - 2026-11-27

### Ditambahkan
- SQLite state default `.catenext/catenext.sqlite` (migrasi sekali dari `state.json` → `*.bak`).
- `catenext init` interview (TTY) + `--yes`; seed persona `be`/`fe`/`tester`/`android`/`security`/`reviewer`/`scribe`.
- MCP/CLI: `interview_setup`, `session_brief` / `catenext brief`, `manage_roots` / `catenext root`, `graph_neighbors`, `symbol_search`, `catenext index`.
- Agent stubs English multi-platform (Claude/Cursor/Antigravity/OpenCode) + orchestrator stubs; stack in agent context.
- Root `CATENEXT.md` master prompt for new sessions; platform entry files (`CLAUDE.md`, `.cursor/CATENEXT.md`, …) redirect there, then `AGENTS.md`.
- `session_brief.pending_approvals` with approve/revise/next options for human chat gates.
- README Master Prompt awal untuk cold-start chat (salin-tempel), termasuk **Bootstrap (install/init)**.
- Parallel subagents wajib worktree terpisah; orchestrator memantau semua worktree, mengintegrasikan, lalu bertanya manusia: PR | merge | revise | next.
- Kickoff brainstorm + `sync-board` / skill `cross-agent-sync`; persona `scribe` + skill `docs-hygiene` untuk merapikan dokumen.

### Changed
- CLI and stdio MCP share local task, handoff, persona, and document state in SQLite.
- Compact MCP JSON (no pretty-print); board titles/blockers truncated unless `verbose`.
- `init`, `sync`, `verify`, and `remove` accept `--platform` for MCP setup.
- `approve` / `approve_plan` hanya lewat CLI manusia; jalur MCP agen ditolak.
- Token lease task/review di-hash (`sha256.…`) di state; pemanggil tetap memakai token plaintext.
- README mirror publik (`catenext-cli`): panduan lokal SQLite, master prompt `CATENEXT.md`,
  worktree paralel, approval manusia; hilangkan alur Cloud/login/dashboard.
- Master prompt (`renderMasterPrompt` / README): bagian Bootstrap agar agen bisa `npm install -g catenext`
  + `init`/`verify` dari chat sebelum orkestrasi.

### Removed
- Web dashboard, Cloud API, browser login, premium quotas, and deployment configuration.
- Existing cloud data is not migrated automatically.
- Default JSON `state.json` as canonical store (legacy migrate only).

## [0.5.0] - 2026-11-26

### Ditambahkan
- Semantic search: embedding cache (`embedding_cache`) + indeks proyek
  (`embedding_index`), tool MCP `search_context`, `POST /api/v1/agent/search`, Web **Cari**,
  CLI `catenext search`, indeks kode lokal di `.catenext/cache/code-embeddings/`.
- Rerank opsional (`CATENEXT_RERANK_API_KEY`); tanpa key → degraded (cosine saja).
- Kuota `search_queries_per_day` dan `indexed_chars`.
- Docs `/docs/search`. Migrasi API `0009_embedding_search.sql`.

## [0.4.0] - 2026-11-26

### Ditambahkan
- Proyek: `layout` `monorepo` | `polyrepo` (default). Monorepo: `claim_task` / `catenext claim`
  wajib worktree (`worktree_required`). Polyrepo: worktree tetap opsional. Diset di Web
  (pengaturan proyek), bukan autodetect.
- `complete_handoff` / `catenext done` wajib `pull_request` (`--pr` + `--base`); status selalu
  `NEEDS_REVIEW` sampai manusia approve/merge PR. Tanpa status ship tambahan sebelum commit.
- Web: tombol **Salin prompt orchestrator** per task (prompt delegasi ke subagent, termasuk
  worktree/PR bila monorepo).
- Web: halaman dokumentasi produk `/docs` (konsep, mulai cepat, orchestrator & subagent, multi-repo,
  revisi, dokumen proyek, review PR, daftar perintah, data, kuota, dan pemecahan masalah), ditautkan
  dari header dan footer landing. Header/footer/font halaman publik dipindah ke
  `components/site/chrome.tsx`.
- Migrasi API `0008_project_layout.sql`.

### Diubah
- CLI: `catenext doc save` memakai `--expected-version` (bukan `--version`, bentrok flag versi CLI).
- Kanban: kolom **Menunggu review PR**; DONE dari NEEDS_REVIEW lewat panel PR, bukan drag Approve.
- MCP/CLI/subagent: instruksi claim/handoff selaras (commit di branch OK; serahkan lewat PR).
- README mirror publik `catenext-cli`: alur master prompt, orchestrator dan persona, multi-repo,
  revisi, dokumen proyek, tabel perintah CLI ↔ MCP, data yang dikirim, dan pemecahan masalah.

## [0.3.0] - 2026-11-25

### Ditambahkan
- Orchestrator: agen utama sesi menjadi orchestrator, persona menjadi subagent. `catenext init`
  menulis aturan orchestrator di blok `AGENTS.md`; Web menampilkan **master prompt** yang sama
  setelah proyek dibuat (tombol *Master prompt* di halaman proyek).
- MCP `manage_task` (CLI `catenext revise`, `catenext assign`): revisi memindahkan task
  NEEDS_REVIEW/DONE ke kolom Revisi tanpa membuat task baru, opsional mengganti persona;
  `assign` menetapkan persona/role task yang belum dikerjakan.
- Multi-repo: persona proyek memegang repo (`repos`, CLI `catenext persona set --repo be`); task
  tanpa `target_repo` diarahkan ke repo persona; claim dari checkout repo lain ditolak
  (`persona_repo_mismatch`). MCP `get_project_board` (CLI `catenext board`) menampilkan papan
  lintas repo untuk orchestrator.
- Dokumen proyek di Cloud (blueprint, ERD, arsitektur, kontrak API, keputusan): MCP
  `get_document`/`save_document` (CLI `catenext doc list|get|save`) dengan `expected_version`
  agar sesi lain tidak tertimpa; tab *Dokumen* di Web. `get_project_context` membawa
  `project_repos` dan indeks dokumen.
- Kuota Free per fitur: 2 dokumen (maks. 5.000 karakter), 2 repo per proyek, 5 revisi per bulan,
  1 task dikerjakan bersamaan. Pro/Team longgar.

### Diubah
- `upsert_persona` / `catenext persona set` tanpa aturan kini mempertahankan aturan lama; persona
  proyek baru mewarisi aturan persona master (workspace) beralias sama. Kirim `rules: []` untuk
  mengosongkan.
- Subagent Claude Code (`catenext sync`) memuat repo yang dipegang dan batas subagent.
- Web: landing `/` menegaskan value prop literal (orkestrasi task antar-agen AI coding), brand
  Catenext di hero, bagian masalah→solusi, fitur dirapikan, tipografi Bricolage/Figtree hanya di
  landing (dashboard tetap system stack), dan metadata SEO diselaraskan.

## [0.2.0] - 2026-11-25

### Ditambahkan
- CLI dan MCP: antrean, klaim, keputusan, dan pengecekan merge PR GitHub. Handoff lewat PR menahan
  task hilir sampai merge terverifikasi dan persetujuan pada SHA yang tepat terpenuhi.
- `catenext claim --worktree` memakai lease sesi dan reservasi branch sehingga task independen
  dapat berjalan paralel dalam satu repo. `catenext release` melepas lease untuk sesi lain.
- `catenext skill load --revision <sha>` dan MCP `load_skill` membaca versi skill yang sama dari Git.
  Indeks bersama diterbitkan lewat `sync` dari default branch origin yang sudah diperbarui.
- Dashboard: tab Pull request, progres implementasi hingga merge, dan persetujuan per commit.
- Persona penanggung jawab per task (`persona_id`). Role task mengikuti persona; bila hanya satu
  persona yang cocok dengan role, persona itu dipasang otomatis. Dipilih di form task baru dan drawer
  task, tampil sebagai badge di kartu.
- Agen: `get_ready_tasks`/`claim_task` dengan `agent_alias` hanya mengambil task milik persona itu
  (claim task milik persona lain ditolak 403); `claim_task` mengembalikan aturan persona; `create_tasks`
  menerima `persona` (alias). CLI: `catenext next --as <alias>` dan `catenext claim <id> --as <alias>`.
- `catenext sync` membuat subagent Claude Code per persona di `.claude/agents/<alias>.md`, sehingga
  orchestrator cukup memanggil persona (mis. "adel, kerjakan"). `catenext remove` ikut membersihkannya.
- Web: landing page publik di `/` (sebelumnya redirect ke `/projects`): hero, cara kerja, fitur,
  mulai cepat dengan perintah CLI, harga dari `PLAN_LIMITS`, dan footer ke mirror CLI + npm.
  Header menampilkan "Buka dashboard" bila sudah login. Dashboard tetap di `/projects`.
- Web: metadata SEO untuk landing (title, description, OpenGraph, Twitter) dengan `metadataBase`
  dari `PUBLIC_URL`; `app/robots.ts` dan `app/sitemap.ts` (izinkan `/`, `/login`, `/signup`;
  blokir dashboard dan `/api`).
- Dashboard: ubah nama proyek (ikon pensil di samping judul), serta edit dan hapus epic dari kartu
  epic. Hapus epic meminta konfirmasi dan menyebut jumlah task yang ikut terhapus.
- API: `DELETE /epics/:id` menolak (409 `epic_in_progress`) bila ada task di epic itu yang sedang
  dikerjakan agen, sama seperti hapus task.

### Diperbaiki
- API: `PATCH /projects/:id` dan `PATCH /personas/:id` tidak lagi mengosongkan `detected_stack` /
  `rules` yang tidak dikirim (skema update dari `.partial()` Zod 4 tetap mengisi nilai default).
- Workflow Release CLI: typecheck/test lewat turbo sehingga `@catenext/shared` di-build lebih dulu;
  root monorepo diganti nama `catenext-monorepo` agar `--filter catenext` tidak ikut menjalankan root.
- `scripts/build-cli-mirror.mjs` menyalin file dengan baca/tulis biasa, bukan `fs.cpSync`, yang gagal
  EACCES di workspace runner self-hosted.
- CI dan Release CLI memakai `shell: bash` (di container, default `sh` gagal "Bad substitution"
  pada `${GITHUB_SHA::7}` saat push ke mirror).

### Diubah
- Web: halaman Paket & kuota (`/upgrade`) kini menampilkan retensi handoff untuk setiap paket;
  label harga & fitur paket dipindah ke `apps/web/lib/plans.ts` dan dipakai bersama landing page.
- CI dan Release CLI di repo `catenext` berjalan di runner self-hosted (`docs/runner.md`);
  job berjalan di container `node:22-bookworm` (Postgres lewat nama service, store pnpm di volume Docker lokal tanpa cache GitHub). Publish npm tetap di runner GitHub demi provenance.

## [0.1.2] - 2026-11-25

### Diperbaiki
- `npx catenext init` kini menulis entri MCP `npx -y catenext mcp`. Di 0.1.1 entri menunjuk ke
  skrip di cache `~/.npm/_npx/...` yang bisa terhapus kapan saja, sehingga server MCP berhenti
  jalan. Pasang ulang dengan `npx -y catenext@latest sync --fix` atau `init` ulang.

### Diubah
- README CLI: alur pemasangan per repo tanpa instalasi global.

## [0.1.1] - 2026-11-25

### Diperbaiki
- CLI kini terhubung ke server resmi `https://catenext.mapan.digital` secara default. Di 0.1.0
  default-nya `http://localhost:8787`, sehingga `catenext login` perlu `--api-url`.
  Server lokal tetap bisa dipakai lewat `--api-url http://localhost:8787` atau `CATENEXT_API_URL`.

### Ditambahkan
- `CHANGELOG.md` dan `docs/STATUS.md`; rilis CLI gagal bila versinya belum dicatat di changelog.
- Paket npm menyertakan `CHANGELOG.md`.

## [0.1.0] - 2026-11-25

Rilis publik pertama. Web + API live di https://catenext.mapan.digital (paket Free; Pro/Team
sudah dibangun tetapi terkunci, "Segera hadir").

### Ditambahkan
- **CLI `catenext`**: `login` lewat browser (device flow, API key dikirim terenkripsi X25519 +
  AES-GCM, opsi `--with-key`/`--no-browser`), `init` (konfigurasi MCP untuk Claude Code, Cursor,
  OpenCode + blok `AGENTS.md`), `verify`, `sync` (`--dry-run`/`--fix`), `remove`, perintah
  epic/task/persona, dan fallback tanpa MCP: `next`, `claim`, `done`, `block`.
- **Server MCP (stdio)**: konteks proyek dan handoff hulu, ambil/klaim/selesaikan task, rencana
  epic → task, persona, `load_skill` dan `save_repo_skill` (skill repo di `.catenext/skills/`).
- **API** (Hono + Better-Auth + Drizzle, Postgres dengan RLS per workspace): proyek, epic, task
  dengan dependensi (`is_ready`, `blocked_by`), handoff, persona, API key, activity dengan nama
  agen, SSE.
- **Kuota paket Free** (1 proyek, 1 epic aktif, 25 task/bulan, 500 panggilan tulis, 5.000 baca,
  60 req/menit, retensi 14 hari) dengan 402/429 dan header peringatan ≥80%.
- **Web**: dashboard proyek, onboarding 6 langkah, 2 template epic (fitur login, CRUD API), kartu
  kuota, halaman paket, Keamanan & Akses, halaman persetujuan `/device` untuk login CLI.
- **Deploy**: Docker Compose + Caddy, skrip VPS, `.env` acak, backup terenkripsi harian, restore,
  update; runbook untuk VPS bersama di belakang nginx.
- **Rilis npm** lewat mirror publik `TenkuryuCode/catenext-cli` dengan provenance SLSA.

### Catatan
- Default API URL 0.1.0 masih `http://localhost:8787` (diperbaiki di 0.1.1).
