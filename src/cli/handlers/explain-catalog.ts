export type ExplainCategory = "glossary" | "error";

export interface ExplainEntry {
  /** Canonical lookup key (lowercase snake_case or kebab-case). */
  key: string;
  /** Human-readable title or display label. */
  title: string;
  /** Category: core glossary term or CLI/service error code. */
  category: ExplainCategory;
  /** Optional alternative names or flags that resolve to this entry. */
  aliases?: string[];
  /** One-line summary shown in `--list` output. */
  summary: string;
  /** Plain-language explanation (Indonesian with standard Catenext terms). */
  explanation: string;
  /** Actionable fix steps (for errors) or daily workflow steps (for terms). */
  steps: string[];
  /** Related topic keys. */
  related?: string[];
}

const GLOSSARY_ENTRIES: ExplainEntry[] = [
  {
    key: "epic",
    title: "Epic",
    category: "glossary",
    summary: "Wadah besar yang mengelompokkan beberapa task untuk satu fitur atau tujuan.",
    explanation:
      "Epic adalah unit perencanaan tingkat atas di Catenext yang berisi kumpulan task saling terkait. Dalam mode isolasi epic, satu epic punya branch integrasi khusus (`catenext/epic/<epic>/integration`) tempat hasil setiap task digabungkan setelah disetujui manusia.",
    steps: [
      'Buat epic baru: `catenext epic create --title "..." --description "..."`',
      "Lihat daftar & progres epic: `catenext board`",
      "Arsipkan epic yang semua task-nya sudah DONE/CANCELLED: `catenext epic archive <epic_id>`",
      "Hapus epic kosong (tanpa task & tanpa riwayat run): `catenext epic delete <epic_id>`",
    ],
    related: ["isolation", "worktree", "epic_run"],
  },
  {
    key: "worktree",
    title: "Worktree",
    category: "glossary",
    aliases: ["git_worktree"],
    summary:
      "Direktori kerja Git terpisah agar agen bisa mengedit kode tanpa bentrok dengan checkout utama.",
    explanation:
      "Git worktree memungkinkan beberapa branch di-checkout bersamaan di folder berbeda dengan satu riwayat `.git` yang sama. Catenext memakai worktree agar worker (subagent) bekerja aman tanpa mengubah branch utama (`main`) atau mengganggu sesi kerja lain.",
    steps: [
      "Claim task sambil membuat worktree baru (task mode): `catenext claim <task_id> --as <alias> --create-worktree --json`",
      "Masuk ke `worktree.worktree_path` dari output claim sebelum mengedit atau menjalankan tes.",
      "Lihat worktree aktif atau yatim: `catenext worktree list`",
      "Bersihkan worktree yang sudah selesai: `catenext worktree prune`",
    ],
    related: ["isolation", "lease", "handoff"],
  },
  {
    key: "lease",
    title: "Lease",
    category: "glossary",
    aliases: ["lease_id", "release", "force_release"],
    summary: "Kunci kepemilikan sementara (berbatas waktu) saat worker mengerjakan sebuah task.",
    explanation:
      "Lease adalah token pengunci (`lease_id`) dengan masa berlaku (`expires_at`) yang diberikan saat `catenext claim`. Tujuannya mencegah dua agen mengerjakan task yang sama sekaligus dan memastikan hanya pemegang lease sah yang bisa melakukan handoff (`catenext done`).",
    steps: [
      "Dapatkan `lease_id` saat claim: `catenext claim <task_id> --as <alias> --json`",
      'Sertakan `--lease <lease_id>` saat menyerahkan hasil: `catenext done <task_id> --lease <lease_id> --notes "..." --verify "..."`',
      "Jika sesi terhenti dan lease kedaluwarsa, orchestrator/manusia dapat melepasnya: `catenext release <task_id> --stale`",
      "Untuk memaksa lepas lease aktif tanpa menunggu kedaluwarsa (orchestrator/manusia): `catenext release <task_id> --force`",
    ],
    related: ["worktree", "handoff", "lease_expired", "not_lock_holder"],
  },
  {
    key: "snapshot",
    title: "Snapshot (approval_snapshot)",
    category: "glossary",
    aliases: ["approval_snapshot"],
    summary: "Sidik jari 64-karakter SHA-256 dari state task saat persetujuan manusia diminta.",
    explanation:
      "Approval snapshot adalah hash 64 karakter hex yang mengunci kondisi persis task pada saat kartu `APPROVAL NEEDED` ditampilkan ke manusia. Jika isi task atau handoff berubah sebelum manusia menyetujui, snapshot tidak lagi cocok (`snapshot_changed`) demi mencegah persetujuan atas perubahan yang belum dilihat.",
    steps: [
      "Ambil nilai `approval_snapshot` dari `catenext brief --json` atau `catenext board --task <id> --json`.",
      "Untuk menyetujui rencana (`DRAFT -> TODO`): `catenext task approve <id> --if-snapshot <snapshot> --json`",
      "Untuk menyetujui handoff (`NEEDS_REVIEW -> DONE`): `catenext review approve <id> --if-snapshot <snapshot> --json`",
      "Jika muncul `snapshot_changed`, baca ulang kartu task terbaru dan minta konfirmasi manusia lagi.",
    ],
    related: ["snapshot_changed", "draft", "needs_review", "approval"],
  },
  {
    key: "handoff",
    title: "Handoff",
    category: "glossary",
    summary: "Penyerahan hasil kerja worker dari `IN_PROGRESS` ke `NEEDS_REVIEW` untuk diperiksa.",
    explanation:
      "Handoff adalah momen saat worker menyelesaikan implementasi, menjalankan verifikasi (`verify_command`), melakukan commit di branch task, lalu menjalankan `catenext done`. Status task berubah menjadi `NEEDS_REVIEW`, lease dilepas, dan commit SHA beserta bukti verifikasi siap direview manusia/orchestrator.",
    steps: [
      "Jalankan tes/verifikasi di worktree dan commit perubahan dengan conventional commit.",
      'Jalankan handoff: `catenext done <task_id> --lease <lease_id> --notes "ringkasan" --verify "hasil tes" --json`',
      "Orchestrator memeriksa hasil dan menampilkan kartu persetujuan manusia (`NEEDS_REVIEW -> DONE`).",
    ],
    related: ["lease", "needs_review", "snapshot", "done"],
  },
  {
    key: "draft",
    title: "DRAFT (Status Task)",
    category: "glossary",
    summary: "Status awal task baru yang masih berupa rancangan dan menunggu persetujuan manusia.",
    explanation:
      "Task berstatus `DRAFT` baru dibuat oleh perencana/orchestrator dan belum boleh di-claim atau dikerjakan oleh worker. Perubahan dari `DRAFT` ke `TODO` adalah gerbang persetujuan manusia (Human Gate).",
    steps: [
      "Periksa detail task draft lewat `catenext board --status DRAFT` atau `catenext brief --json`.",
      "Setelah manusia menyetujui (`1` / `approve`), jalankan: `catenext task approve <id> --if-snapshot <snapshot> --json`",
      "Setelah berstatus `TODO` (dan dependensi terpenuhi), worker boleh menjalankan `catenext claim`.",
    ],
    related: ["todo", "snapshot", "approval", "task_not_claimable"],
  },
  {
    key: "needs_review",
    title: "NEEDS_REVIEW (Status Task)",
    category: "glossary",
    summary:
      "Status task setelah worker melakukan handoff dan menunggu review/persetujuan manusia.",
    explanation:
      "`NEEDS_REVIEW` menandakan worker sudah menjalankan `catenext done` dengan commit dan catatan verifikasi. Task pada status ini menunggu pemeriksaan akhir dan persetujuan eksplisit manusia untuk menjadi `DONE`, atau dikembalikan lewat `catenext revise` jika perlu perbaikan.",
    steps: [
      "Lihat task yang menunggu review: `catenext board --status NEEDS_REVIEW`",
      "Setujui setelah konfirmasi manusia: `catenext review approve <id> --if-snapshot <snapshot> --json`",
      'Atau minta revisi ke worker: `catenext revise <id> --feedback "alasan revisi"`',
    ],
    related: ["handoff", "done", "snapshot", "approval"],
  },
  {
    key: "isolation",
    title: "Isolation Mode (task vs epic vs inplace)",
    category: "glossary",
    aliases: ["isolation_mode"],
    summary:
      "Strategi isolasi Git di `.catenext/config.yaml`: per-task (`task`), per-epic (`epic`), atau di checkout root (`inplace`).",
    explanation:
      "Catenext mendukung tiga mode isolasi: (1) `task` (default/legacy), di mana tiap task paralel memakai worktree/branch sendiri (`--create-worktree`); (2) `epic`, di mana satu epic berbagi satu worktree dan branch integrasi (`catenext/epic/<epic>/integration`) sehingga satu coding task dikerjakan berurutan lalu diintegrasikan saat `review approve`; (3) `inplace`, di mana worker bekerja langsung di checkout root pada branch saat ini secara berurutan (1 coding task per repo) tanpa membuat worktree.",
    steps: [
      "Cek mode isolasi proyek lewat `catenext brief --json` atau `.catenext/config.yaml`.",
      "Mode `task`: claim memakai `catenext claim <id> --as <alias> --create-worktree --json`.",
      "Mode `epic`: claim tanpa flag worktree (`catenext claim <id> --as <alias> --json`); Catenext mengelola checkout epic otomatis.",
      "Mode `inplace`: claim tanpa flag worktree (`catenext claim <id> --as <alias> --json`); worker bekerja berurutan di checkout root.",
    ],
    related: ["epic", "worktree", "integration_conflict"],
  },
  {
    key: "todo",
    title: "TODO (Status Task)",
    category: "glossary",
    summary:
      "Status task yang sudah disetujui manusia dan siap di-claim jika dependensinya selesai.",
    explanation:
      "Task berstatus `TODO` telah melewati persetujuan rencana (`DRAFT -> TODO`). Jika semua task pendahulunya (`dependencies`) sudah `DONE`, task ini siap diambil worker lewat `catenext next` atau `catenext claim`.",
    steps: [
      "Cari task siap kerja: `catenext next --as <alias>`",
      "Ambil task: `catenext claim <task_id> --as <alias> --create-worktree --json`",
    ],
    related: ["draft", "in_progress", "dependencies_pending"],
  },
  {
    key: "in_progress",
    title: "IN_PROGRESS (Status Task)",
    category: "glossary",
    summary: "Status task yang sedang dikerjakan oleh worker dengan lease aktif.",
    explanation:
      "Task berstatus `IN_PROGRESS` menandakan seorang worker telah melakukan `claim` dan memegang `lease_id` aktif. Task lain tidak bisa meng-claim task ini sampai selesai (`done`), dibatalkan (`block`/`release`), atau lease-nya kedaluwarsa.",
    steps: [
      "Kerjakan kode di `worktree_path` yang diberikan saat claim.",
      'Jika selesai & terverifikasi: `catenext done <task_id> --lease <lease_id> --notes "..." --verify "..."`',
      'Jika terhambat: `catenext block <task_id> --lease <lease_id> --reason "..."`',
    ],
    related: ["lease", "handoff", "blocked"],
  },
  {
    key: "done",
    title: "DONE (Status Task)",
    category: "glossary",
    summary: "Status akhir task setelah handoff diverifikasi dan disetujui manusia.",
    explanation:
      "`DONE` menandakan pekerjaan task telah selesai, lolos verifikasi, disetujui manusia lewat `catenext review approve`, dan (pada mode isolasi epic) sudah terintegrasi ke branch integrasi epic. Task `DONE` membuka blokir task lain yang bergantung padanya.",
    steps: [
      "Cek progres epic setelah task DONE: `catenext board`",
      "Jika semua task di epic sudah terminal (`DONE`/`CANCELLED`), epic siap diarsipkan dengan `catenext epic archive <epic_id>`.",
    ],
    related: ["needs_review", "handoff", "epic"],
  },
  {
    key: "blocked",
    title: "BLOCKED (Status Task)",
    category: "glossary",
    summary:
      "Status task yang terhenti karena kendala teknis, akses, atau keputusan yang belum ada.",
    explanation:
      "Worker memindahkan task ke `BLOCKED` lewat `catenext block` ketika tidak bisa melanjutkan (misalnya butuh akses eksternal, spesifikasi kurang jelas, atau bug di dependensi). Lease aktif dilepas saat task diblokir.",
    steps: [
      'Worker melaporkan hambatan: `catenext block <task_id> --lease <lease_id> --reason "..."`',
      "Setelah hambatan teratasi, orchestrator/manusia membuka kembali task agar kembali ke `TODO`.",
    ],
    related: ["in_progress", "todo"],
  },
  {
    key: "cancelled",
    title: "CANCELLED (Status Task)",
    category: "glossary",
    summary: "Status terminal untuk task yang dibatalkan dan tidak akan dikerjakan.",
    explanation:
      "`CANCELLED` menandakan task dibatalkan lewat `catenext task cancel`. Seperti `DONE`, status ini dianggap terminal sehingga epic tetap bisa diarsipkan tanpa menghapus riwayat audit.",
    steps: [
      'Batalkan task yang tidak lagi diperlukan: `catenext task cancel <task_id> --reason "..."`',
    ],
    related: ["done", "epic"],
  },
  {
    key: "persona",
    title: "Persona",
    category: "glossary",
    summary:
      "Identitas peran worker (misalnya `be`, `fe`, `dx`, `scribe`) dengan kepemilikan folder.",
    explanation:
      "Persona merepresentasikan spesialisasi agen di proyek, lengkap dengan alias, role, aturan, dan kepemilikan direktori (`folder_map`) di `.catenext/config.yaml`. Task biasanya ditujukan ke persona tertentu agar dikerjakan oleh agen dengan konteks yang tepat.",
    steps: [
      "Lihat daftar persona terdaftar: `catenext persona list`",
      "Cek kepemilikan folder terhadap persona: `catenext validate`",
      "Claim task sesuai alias persona: `catenext next --as dx`",
    ],
    related: ["orchestrator", "persona_mismatch", "persona_not_found"],
  },
  {
    key: "orchestrator",
    title: "Orchestrator",
    category: "glossary",
    summary:
      "Peran koordinator yang merencanakan epic/task, mendelegasikan, dan menjaga Human Gate.",
    explanation:
      "Orchestrator mengatur alur kerja antar-agen: membaca `session_brief`, memecah pekerjaan menjadi task terfokus, mendelegasikan satu UUID task siap-kerja ke worker/subagent, memverifikasi handoff, serta meminta persetujuan manusia sebelum menjalankan `approve`.",
    steps: [
      "Mulai sesi koordinasi: `catenext brief --json` atau `catenext board`",
      "Kelola task & epic tanpa mengedit file kode milik persona secara langsung.",
      "Selalu tampilkan kartu `APPROVAL NEEDED` ke manusia sebelum `task approve` atau `review approve`.",
    ],
    related: ["persona", "approval", "snapshot"],
  },
  {
    key: "scope_files",
    title: "scope_files",
    category: "glossary",
    summary: "Daftar path file atau folder yang menjadi batas perubahan sah sebuah task.",
    explanation:
      "`scope_files` membatasi area kode yang boleh disentuh oleh worker pada suatu task (idealnya <= 8–10 path). Ini mencegah konflik antar-worker yang bekerja paralel dan dipakai oleh `epic run` untuk memastikan perubahan tidak keluar jalur.",
    steps: [
      "Tentukan target file dulu lewat pencarian kode/graph sebelum membuat task.",
      "Atur saat membuat/mengubah task: `catenext task create ... --scope-files path/a,path/b`",
    ],
    related: ["verify_command", "run_scope"],
  },
  {
    key: "verify_command",
    title: "verify_command",
    category: "glossary",
    summary: "Perintah pengujian/pengecekan wajib yang dijalankan worker sebelum handoff.",
    explanation:
      "`verify_command` mendefinisikan perintah konkret (misalnya `pnpm --filter catenext test` atau tes terfokus) yang harus lulus setelah perubahan terakhir sebelum worker memanggil `catenext done`.",
    steps: [
      "Jalankan perintah di `verify_command` di dalam worktree task.",
      'Catat ringkasan hasilnya pada flag `--verify "..."` saat `catenext done`.',
    ],
    related: ["handoff", "scope_files"],
  },
  {
    key: "sync_board",
    title: "sync-board",
    category: "glossary",
    aliases: ["sync-board"],
    summary:
      "Dokumen koordinasi lintas-agen di `.catenext/docs/` untuk menyelaraskan kontrak dan status.",
    explanation:
      "`sync-board` adalah dokumen proyek bersama tempat orchestrator dan agen menyelaraskan status epic aktif, kontrak API/data, dan keputusan penting. Dokumen repo bersifat data pendukung, sedangkan SQLite tetap menjadi sumber kebenaran status workflow.",
    steps: [
      "Baca atau cari isi dokumen proyek: `catenext context show sync-board`",
      'Cari kata kunci lintas dokumen: `catenext context search "..."`',
    ],
    related: ["orchestrator", "epic"],
  },
  {
    key: "approval",
    title: "Human Gate / Approval",
    category: "glossary",
    aliases: ["human_gate", "approval_mode", "request_approval"],
    summary:
      "Gerbang wajib persetujuan manusia untuk transisi `DRAFT -> TODO` dan `NEEDS_REVIEW -> DONE`.",
    explanation:
      "Catenext mewajibkan keputusan eksplisit manusia sebelum task masuk antrean kerja (`DRAFT -> TODO`) dan sebelum hasil kerja dianggap selesai (`NEEDS_REVIEW -> DONE`). Mode persetujuan (`chat`, `cli`, atau `off`) diatur lewat `catenext approval-mode`.",
    steps: [
      "Cek/ubah mode persetujuan: `catenext approval-mode --get` atau `catenext approval-mode cli`",
      "Tampilkan kartu `APPROVAL NEEDED` ke manusia dengan opsi 1) approve / 2) revise / 3) next.",
      "Jalankan `task approve` atau `review approve` hanya setelah jawaban eksplisit manusia.",
    ],
    related: ["snapshot", "human_approval_required", "chat_approval_disabled"],
  },
  {
    key: "epic_run",
    title: "epic run",
    category: "glossary",
    aliases: ["epic-run"],
    summary:
      "Eksekusi terpadu lokal untuk menjalankan 2–3 task ber-scope terpisah dalam satu epic.",
    explanation:
      "`catenext epic run` mengotomatiskan eksekusi rencana kecil (2–3 task dengan `scope_files` yang tidak saling bertumpuk), memantau batas risiko, memverifikasi review, dan menjaga konsistensi worktree integrasi.",
    steps: [
      "Mulai atau lanjutkan run: `catenext epic run start <epic_id>` / `catenext epic run resume <epic_id>`",
      "Pantau status run: `catenext epic run status <epic_id>`",
    ],
    related: ["epic", "run_plan", "run_paused", "run_scope"],
  },
  {
    key: "mcp",
    title: "MCP (Model Context Protocol)",
    category: "glossary",
    summary:
      "Protokol server lokal yang menghubungkan Catenext dengan IDE/agen AI seperti Claude Code, Cursor, atau VS Code.",
    explanation:
      "Catenext menyediakan server MCP lokal (`catenext mcp`) sehingga agen AI di IDE dapat memanggil tool seperti `session_brief`, `create_tasks`, `code_map`, dan `graph_impact` langsung tanpa perlu menyalin output manual.",
    steps: [
      "Pasang/perbarui konfigurasi MCP IDE: `catenext init` atau `catenext sync`",
      "Periksa kesehatan server & konfigurasi IDE: `catenext doctor`",
    ],
    related: ["service_unavailable", "elicitation_unsupported"],
  },
];

const ERROR_ENTRIES: ExplainEntry[] = [
  // --- Task, Epic State, Transitions & Approval ---
  {
    key: "not_found",
    title: "not_found",
    category: "error",
    summary: "Task, epic, dokumen, atau review yang diminta tidak ditemukan di proyek/repo ini.",
    explanation:
      "ID atau nama resource yang diberikan tidak ada di database proyek Catenext saat ini (atau Anda berada di direktori repo/worktree yang berbeda).",
    steps: [
      "Pastikan UUID/ID benar dengan melihat daftar aktif: `catenext board --all` atau `catenext epic list`.",
      "Jika mencari epic/task yang sudah diarsipkan, tambahkan `--include-archived`.",
      "Pastikan Anda menjalankan perintah di dalam direktori proyek atau worktree yang terhubung.",
    ],
    related: ["wrong_repo", "dependency_not_found"],
  },
  {
    key: "already_exists",
    title: "already_exists",
    category: "error",
    summary: "Resource (misalnya dokumen konteks) dengan nama atau slug tersebut sudah ada.",
    explanation:
      "Operasi pembuatan gagal karena entitas dengan pengenal unik yang sama sudah tersimpan di proyek.",
    steps: [
      "Periksa daftar dokumen yang sudah ada: `catenext context list`.",
      "Gunakan nama/slug baru atau perbarui dokumen yang sudah ada alih-alih membuat baru.",
    ],
  },
  {
    key: "invalid_input",
    title: "invalid_input",
    category: "error",
    summary: "Format argumen, UUID, snapshot, atau payload input tidak valid.",
    explanation:
      "Input yang dikirim ke CLI atau service lokal gagal melewati validasi skema (misalnya bukan UUID valid, string terlalu pendek/panjang, kombinasi flag saling bertentangan, atau nama branch tidak sah).",
    steps: [
      "Baca pesan error tepat sebelum `[invalid_input]` untuk melihat field/flag yang salah.",
      "Jalankan `catenext <subcommand> --help` untuk mengecek format argumen yang benar.",
      "Jika memasukkan UUID atau snapshot hash (64-hex), pastikan tidak terpotong atau mengandung spasi.",
    ],
  },
  {
    key: "invalid_transition",
    title: "invalid_transition",
    category: "error",
    summary: "Perpindahan status task/epic tidak diizinkan dari status saat ini.",
    explanation:
      "Setiap task mengikuti alur status tertentu (`DRAFT -> TODO -> IN_PROGRESS -> NEEDS_REVIEW -> DONE`). Anda mencoba melakukan aksi yang hanya sah pada status lain (misalnya menyetujui handoff pada task yang belum `NEEDS_REVIEW`).",
    steps: [
      "Cek status task saat ini: `catenext board --task <task_id>`.",
      "Untuk `DRAFT -> TODO`, gunakan `catenext task approve`. Untuk `NEEDS_REVIEW -> DONE`, gunakan `catenext review approve`.",
      "Jika task masih `IN_PROGRESS`, worker harus menjalankan `catenext done` terlebih dahulu.",
    ],
    related: ["draft", "needs_review", "task_not_claimable"],
  },
  {
    key: "human_approval_required",
    title: "human_approval_required",
    category: "error",
    summary: "Operasi ini memerlukan persetujuan eksplisit manusia (Human Gate).",
    explanation:
      "Transisi `DRAFT -> TODO` atau `NEEDS_REVIEW -> DONE` (atau persetujuan batch/chat tertentu) tidak boleh dilewati secara otomatis tanpa konfirmasi manusia.",
    steps: [
      "Tampilkan ringkasan kartu `APPROVAL NEEDED` (UUID, judul, ringkasan, SHA, bukti verifikasi) kepada manusia.",
      "Tunggu jawaban eksplisit manusia (`1` / `approve`), lalu jalankan perintah approve dengan `--if-snapshot <snapshot>`.",
    ],
    related: ["approval", "snapshot", "chat_approval_disabled"],
  },
  {
    key: "chat_approval_disabled",
    title: "chat_approval_disabled",
    category: "error",
    summary:
      "Persetujuan lewat dialog chat (`request_approval`) tidak aktif pada `approval.mode` saat ini.",
    explanation:
      "Proyek saat ini memakai `approval.mode` bernilai `cli` atau `off`, bukan `chat`, sehingga tool persetujuan interaktif lewat chat ditolak.",
    steps: [
      "Periksa mode saat ini: `catenext approval-mode --get`.",
      "Untuk menyetujui lewat CLI setelah konfirmasi manusia, gunakan `catenext task approve` atau `catenext review approve`.",
      "Jika ingin mengaktifkan mode chat (jika didukung IDE): `catenext approval-mode chat`.",
    ],
    related: ["approval", "elicitation_unsupported"],
  },
  {
    key: "elicitation_unsupported",
    title: "elicitation_unsupported",
    category: "error",
    summary: "Client/IDE MCP saat ini belum mendukung dialog elicitation interaktif.",
    explanation:
      "Host MCP tidak mengumumkan kapabilitas elicitation sehingga Catenext tidak bisa menampilkan tombol persetujuan native di IDE.",
    steps: [
      "Gunakan alur persetujuan chat biasa (opsi 1/2/3) atau ubah mode ke CLI: `catenext approval-mode cli`.",
      "Jalankan `catenext task approve <id> --if-snapshot <snapshot>` atau `catenext review approve <id> --if-snapshot <snapshot>` setelah manusia menyetujui.",
    ],
    related: ["chat_approval_disabled", "approval"],
  },
  {
    key: "elicitation_timeout",
    title: "elicitation_timeout",
    category: "error",
    summary: "Dialog persetujuan/elicitation MCP melewati batas waktu tanpa respons.",
    explanation:
      "Client MCP tidak merespons permintaan elicitation dalam batas waktu yang ditentukan sehingga permintaan dibatalkan.",
    steps: [
      "Periksa status task terbaru dengan `catenext board --task <task_id>`.",
      "Minta persetujuan ulang ke manusia lewat opsi 1/2/3 atau jalankan approve lewat CLI setelah konfirmasi.",
    ],
    related: ["elicitation_unsupported", "approval"],
  },
  {
    key: "verify_command_unapproved",
    title: "verify_command_unapproved",
    category: "error",
    summary: "`verify_command` belum disetujui manusia dalam bentuknya saat ini.",
    explanation:
      "Runner task hanya menjalankan `verify_command` yang sudah disetujui. Perintah ini diubah setelah `approve_plan` terakhir, atau task belum pernah disetujui, sehingga tidak ada langkah yang dijalankan.",
    steps: [
      "Kembalikan task ke DRAFT lewat `manage_task` (`return_to_draft`), lalu minta manusia meninjau dan menyetujui rencana lagi.",
      "Atau kembalikan `verify_command` ke isi yang sudah disetujui sebelum meminta persetujuan baru.",
    ],
    related: ["draft", "approval", "verify_command_unsupported"],
  },
  {
    key: "verify_command_unsupported",
    title: "verify_command_unsupported",
    category: "error",
    summary: "`verify_command` memakai sintaks shell yang tidak didukung runner.",
    explanation:
      "Runner menjalankan perintah tanpa shell. Yang didukung hanya perintah biasa yang digabung dengan `&&`, tanda kutip, dan `cd <dir>` relatif. Pipe, `;`, `||`, redirect, substitusi, glob tanpa kutip, dan variabel ditolak sebelum ada langkah yang dijalankan.",
    steps: [
      "Tulis ulang `verify_command` sebagai perintah sederhana yang digabung `&&`, atau pindahkan logika shell ke script di repo.",
      "Minta persetujuan manusia lagi setelah `verify_command` diubah.",
    ],
    related: ["verify_command_unapproved"],
  },
  {
    key: "aborted",
    title: "aborted",
    category: "error",
    summary: "Run task dihentikan sebelum selesai.",
    explanation:
      "Langkah yang sedang berjalan dihentikan beserta proses anaknya. Langkah yang sudah lulus tetap tersimpan.",
    steps: ["Lanjutkan run yang sama dengan `--resume`."],
    related: ["verify_command_unapproved"],
  },
  {
    key: "run_failed",
    title: "run_failed",
    category: "error",
    summary: "`catenext run --json` berhenti karena kesalahan tak terduga.",
    explanation:
      "Kesalahan terjadi di luar langkah pemeriksaan, misalnya saat membaca file atau menjalankan Git. Ini bukan hasil FAIL dari sebuah langkah.",
    steps: [
      "Baca `error.message`, lalu jalankan `catenext doctor` bila penyebabnya belum jelas.",
      "Lanjutkan run dengan `--resume` setelah penyebabnya diperbaiki.",
    ],
    related: ["aborted"],
  },
  {
    key: "snapshot_changed",
    title: "snapshot_changed",
    category: "error",
    summary:
      "State task berubah sejak kartu persetujuan dibuat sehingga `approval_snapshot` tidak cocok lagi.",
    explanation:
      "Ada perubahan pada task, handoff, atau dependensi di antara waktu `brief`/`board` dibaca dan waktu perintah `approve` dijalankan. Demi keamanan Human Gate, Catenext menolak persetujuan lama.",
    steps: [
      "JANGAN langsung mencoba ulang dengan snapshot lama.",
      "Ambil snapshot terbaru: `catenext board --task <task_id> --json` atau `catenext brief --json`.",
      "Tampilkan kartu terbaru kepada manusia dan minta persetujuan ulang sebelum menjalankan approve lagi.",
    ],
    related: ["snapshot", "stale_approval"],
  },
  {
    key: "stale_approval",
    title: "stale_approval",
    category: "error",
    summary: "Persetujuan sudah usang karena state atau versi rencana berubah sebelum dieksekusi.",
    explanation:
      "Data yang menjadi dasar persetujuan sebelumnya sudah tidak mutakhir lagi (misalnya task diubah atau direvisi).",
    steps: [
      "Periksa kondisi task/run terbaru dengan `catenext board` atau `catenext epic run status <epic_id>`.",
      "Minta persetujuan manusia yang baru berdasarkan state terkini.",
    ],
    related: ["snapshot_changed", "snapshot"],
  },
  {
    key: "task_locked",
    title: "task_locked",
    category: "error",
    summary: "Task sedang dikunci oleh lease aktif sehingga tidak bisa diedit atau dihapus.",
    explanation:
      "Seorang worker sedang memegang lease aktif pada task tersebut (status `IN_PROGRESS` atau di repo lain). Mengubah atau menghapus task saat terkunci akan merusak konsistensi.",
    steps: [
      "Tunggu worker menyelesaikan handoff (`catenext done`) atau memblokir task (`catenext block`).",
      "Jika worker mati dan lease sudah kedaluwarsa, lepaskan kunci: `catenext unlock <task_id>`.",
    ],
    related: ["already_claimed", "lease"],
  },
  {
    key: "task_not_assignable",
    title: "task_not_assignable",
    category: "error",
    summary: "Task tidak dapat di-assign atau direvisi pada status saat ini.",
    explanation:
      "Operasi penugasan ulang atau revisi hanya berlaku pada status tertentu (misalnya `NEEDS_REVIEW` untuk revisi atau `DRAFT`/`TODO` untuk penugasan).",
    steps: [
      "Cek status task: `catenext board --task <task_id>`.",
      "Pastikan task berada pada status yang sesuai sebelum menjalankan `revise` atau `update`.",
    ],
    related: ["invalid_transition", "task_not_claimable"],
  },
  {
    key: "task_not_claimable",
    title: "task_not_claimable",
    category: "error",
    summary: "Task belum siap di-claim (masih `DRAFT`, `DONE`, `CANCELLED`, atau `BLOCKED`).",
    explanation:
      "Hanya task berstatus `TODO` yang boleh di-claim oleh worker. Task `DRAFT` harus disetujui manusia dulu, sedangkan task `BLOCKED` harus dibuka kembali.",
    steps: [
      "Cek status task: `catenext board --task <task_id>`.",
      "Jika masih `DRAFT`, minta manusia menyetujui lalu jalankan `catenext task approve <id> --if-snapshot <snapshot>`.",
      "Gunakan `catenext next --as <alias>` untuk melihat daftar task yang benar-benar siap di-claim.",
    ],
    related: ["draft", "todo", "dependencies_pending"],
  },
  {
    key: "dependencies_pending",
    title: "dependencies_pending",
    category: "error",
    summary:
      "Task belum bisa di-claim karena ada task pendahulu (`dependencies`) yang belum `DONE`.",
    explanation:
      "Task ini bergantung pada satu atau lebih task lain. Catenext menahan claim sampai semua dependensi berstatus `DONE` agar urutan kerja tetap aman.",
    steps: [
      "Lihat dependensi yang masih terbuka lewat `catenext board --task <task_id>`.",
      "Selesaikan dan approve task pendahulu terlebih dahulu, atau pilih task lain lewat `catenext next --as <alias>`.",
    ],
    related: ["todo", "task_not_claimable"],
  },
  {
    key: "dependency_cycle",
    title: "dependency_cycle",
    category: "error",
    summary: "Penambahan dependensi akan membentuk siklus melingkar antar-task.",
    explanation:
      "Task A tidak boleh bergantung pada Task B jika Task B (langsung atau tidak langsung) juga bergantung pada Task A.",
    steps: [
      "Periksa grafik dependensi task di `catenext board`.",
      "Hapus atau balik arah dependensi yang menyebabkan siklus pada daftar `depends_on`.",
    ],
    related: ["dependency_not_found", "has_dependents"],
  },
  {
    key: "dependency_not_found",
    title: "dependency_not_found",
    category: "error",
    summary: "UUID task dependensi tidak ditemukan di proyek ini.",
    explanation:
      "Salah satu ID yang dimasukkan pada `depends_on` tidak cocok dengan task mana pun yang terdaftar di database proyek.",
    steps: [
      "Cek daftar ID task yang valid dengan `catenext board --all --json`.",
      "Perbaiki UUID pada `depends_on` atau buat task pendahulunya terlebih dahulu.",
    ],
    related: ["not_found", "dependency_cycle"],
  },
  {
    key: "has_dependents",
    title: "has_dependents",
    category: "error",
    summary: "Task tidak bisa dihapus karena masih menjadi dependensi bagi task lain.",
    explanation:
      "Ada task lain yang mencantumkan task ini di `depends_on`. Menghapusnya akan memutus grafik ketergantungan.",
    steps: [
      "Perbarui atau hapus dependensi pada task terkait terlebih dahulu.",
      "Atau gunakan `catenext task cancel <task_id>` alih-alih menghapus permanen.",
    ],
    related: ["dependency_cycle", "cancelled"],
  },
  {
    key: "review_not_pending",
    title: "review_not_pending",
    category: "error",
    summary: "Tidak ada review yang sedang menunggu pada task ini.",
    explanation:
      "Task belum berada pada status `NEEDS_REVIEW` atau review sebelumnya sudah diselesaikan.",
    steps: [
      "Periksa status task: `catenext board --task <task_id>`.",
      "Tunggu worker menjalankan `catenext done` untuk mengirim handoff baru.",
    ],
    related: ["needs_review", "handoff"],
  },
  {
    key: "reviewer_required",
    title: "reviewer_required",
    category: "error",
    summary: "Diperlukan identitas reviewer yang valid sebelum review dapat diproses.",
    explanation: "Tahap review membutuhkan aktor/reviewer yang jelas dan tidak boleh kosong.",
    steps: ["Sertakan identitas reviewer (persona atau human) saat mencatat/memproses review."],
    related: ["self_review", "review_not_pending"],
  },
  {
    key: "self_review",
    title: "self_review",
    category: "error",
    summary: "Worker yang mengerjakan task tidak boleh mereview pekerjaannya sendiri.",
    explanation:
      "Untuk menjaga kualitas, persona/aktor yang melakukan claim atau handoff tidak diizinkan bertindak sebagai reviewer atas task yang sama.",
    steps: ["Minta persona lain atau manusia/orchestrator untuk melakukan review dan persetujuan."],
    related: ["reviewer_required", "needs_review"],
  },

  // --- Lease & Concurrency ---
  {
    key: "already_claimed",
    title: "already_claimed",
    category: "error",
    summary: "Task sudah di-claim oleh sesi/worker lain di repo ini.",
    explanation:
      "Task sudah berstatus `IN_PROGRESS` dan memiliki lease aktif yang belum dilepas atau belum kedaluwarsa.",
    steps: [
      "Pilih task lain yang masih tersedia: `catenext next --as <alias>`.",
      "Jika sesi lama sudah mati/terputus dan lease-nya kedaluwarsa, minta orchestrator menjalankan `catenext unlock <task_id>`.",
    ],
    related: ["lease", "task_locked", "lease_expired"],
  },
  {
    key: "no_active_lease",
    title: "no_active_lease",
    category: "error",
    summary: "Task tidak sedang `IN_PROGRESS` dengan lease aktif.",
    explanation:
      "Operasi yang membutuhkan lease aktif (seperti `done`, `block`, `heartbeat`, atau `unlock`) dijalankan pada task yang saat ini tidak sedang dikunci.",
    steps: [
      "Cek status task: `catenext board --task <task_id>`.",
      "Jika task berstatus `TODO`, claim ulang dengan `catenext claim <task_id> --as <alias>`.",
    ],
    related: ["lease", "not_lock_holder"],
  },
  {
    key: "not_lock_holder",
    title: "not_lock_holder",
    category: "error",
    summary: "ID lease (`--lease`) tidak cocok dengan pemegang kunci task saat ini.",
    explanation:
      "Anda memberikan `lease_id` yang salah, sudah kedaluwarsa, atau task sudah diambil alih oleh lease baru.",
    steps: [
      "Periksa `lease_id` yang dikembalikan saat Anda menjalankan `catenext claim`.",
      "Cek pemegang lease aktif lewat `catenext board --task <task_id> --json`.",
    ],
    related: ["lease", "lease_changed", "no_active_lease"],
  },
  {
    key: "lease_changed",
    title: "lease_changed",
    category: "error",
    summary: "Lease pada task berubah di tengah operasi (diperbarui, dilepas, atau diambil alih).",
    explanation:
      "Terjadi race condition: status lease saat operasi dimulai berbeda dengan saat transaksi disimpan ke SQLite.",
    steps: [
      "Baca ulang status task dan lease terbaru lewat `catenext board --task <task_id>`.",
      "Ulangi operasi dengan `lease_id` terbaru jika Anda masih pemegang sahnya.",
    ],
    related: ["lease", "not_lock_holder"],
  },
  {
    key: "lease_expired",
    title: "lease_expired",
    category: "error",
    summary: "Masa berlaku lease (`expires_at`) sudah habis.",
    explanation:
      "Waktu sewa task habis sebelum worker menyelesaikan handoff atau mengirim heartbeat. Lease yang kedaluwarsa dianggap stale.",
    steps: [
      "Minta orchestrator/manusia melepas lease lama: `catenext unlock <task_id>`.",
      "Claim ulang task untuk mendapatkan `lease_id` baru: `catenext claim <task_id> --as <alias> --worktree <path>`.",
    ],
    related: ["lease", "lease_not_stale"],
  },
  {
    key: "lease_not_stale",
    title: "lease_not_stale",
    category: "error",
    summary: "Lease masih aktif dan belum kedaluwarsa sehingga tidak bisa dilepas sebagai stale.",
    explanation:
      "Perintah `release_stale` / `catenext release --stale` menolak melepas lease karena waktu kedaluwarsa belum lewat dan direktori worktree-nya masih ada.",
    steps: [
      "Tunggu hingga lease kedaluwarsa atau minta worker yang memegang lease menjalankan `catenext block` / `catenext done`.",
      "Gunakan `catenext release <task_id> --force` (atau `manage_task` aksi `force_release`) hanya jika Anda yakin sesi worker benar-benar sudah mati.",
    ],
    related: ["lease_expired", "release_stale_forbidden", "force_release_forbidden"],
  },
  {
    key: "release_stale_forbidden",
    title: "release_stale_forbidden",
    category: "error",
    summary: "Operasi `release_stale` hanya boleh dijalankan oleh orchestrator atau manusia.",
    explanation:
      "Subagent worker tidak diizinkan melepas lease stale milik worker lain demi keamanan alur kerja.",
    steps: [
      "Laporkan ke orchestrator/manusia agar mereka menjalankan `catenext release <task_id> --stale`.",
    ],
    related: ["lease_not_stale", "force_release_forbidden", "permission_denied"],
  },
  {
    key: "force_release_forbidden",
    title: "force_release_forbidden",
    category: "error",
    summary: "Operasi `force_release` hanya boleh dijalankan oleh orchestrator atau manusia.",
    explanation:
      "Subagent worker/reviewer tidak diizinkan memaksa lepas lease aktif milik worker lain demi keamanan alur kerja.",
    steps: [
      "Laporkan ke orchestrator/manusia agar mereka menjalankan `catenext release <task_id> --force`.",
    ],
    related: ["lease_not_stale", "release_stale_forbidden", "permission_denied"],
  },
  {
    key: "invalid_timestamp",
    title: "invalid_timestamp",
    category: "error",
    summary: "Format timestamp ISO tidak valid atau waktu tidak konsisten.",
    explanation:
      "Nilai waktu yang diberikan atau tersimpan pada lease/event gagal diparsing sebagai tanggal ISO-8601 yang sah.",
    steps: [
      "Pastikan argumen `--since` atau timestamp menggunakan format ISO valid (misalnya `2026-12-01T20:00:00Z`) atau durasi relatif (`24h`, `7d`).",
    ],
  },
  {
    key: "invalid_config",
    title: "invalid_config",
    category: "error",
    summary: "Konfigurasi `.catenext/config.yaml` tidak lolos validasi skema.",
    explanation:
      "Satu atau lebih field pada `.catenext/config.yaml` (misalnya blok `mcp`, `isolation`, `approval`, atau `lease`) memiliki nilai, tipe, atau nama properti yang tidak dikenali oleh `CatenextConfigSchema`.",
    steps: [
      "Periksa pesan validasi untuk melihat path field yang salah dan nilai yang diperbolehkan.",
      "Gunakan `catenext ui` (tab Pengaturan & Health) untuk pratinjau diff atau `catenext doctor` untuk mendiagnosis masalah konfigurasi.",
    ],
    related: ["invalid_state_file", "isolation"],
  },
  {
    key: "session_busy",
    title: "session_busy",
    category: "error",
    summary: "Sesi agen atau worktree ini sedang memegang tugas aktif lain.",
    explanation:
      "Satu sesi atau worktree tidak boleh menjalankan dua claim aktif secara bersamaan.",
    steps: [
      "Selesaikan (`catenext done`) atau blokir (`catenext block`) task yang sedang aktif di sesi tersebut.",
      "Atau gunakan worktree baru (`--create-worktree`) untuk mengerjakan task terpisah.",
    ],
    related: ["epic_busy", "repo_busy"],
  },
  {
    key: "repo_busy",
    title: "repo_busy",
    category: "error",
    summary: "Operasi lain sedang mengunci repo ini untuk transaksi claim/git.",
    explanation:
      "Ada proses Catenext lain yang sedang memodifikasi worktree atau status claim di repo yang sama.",
    steps: ["Tunggu beberapa detik lalu ulangi perintah Anda."],
    related: ["state_busy", "epic_busy"],
  },
  {
    key: "scope_overlap",
    title: "scope_overlap",
    category: "error",
    summary: "Klaim paralel pada mode `inplace` bentrok karena `scope_files` tumpang tindih.",
    explanation:
      "Pada mode isolasi `inplace` paralel (`max_parallel > 1`), setiap coding task yang aktif bersamaan harus memiliki `scope_files` non-kosong yang saling terpisah (disjoint) agar tidak mengedit file atau direktori yang sama.",
    steps: [
      "Tunggu task aktif yang bentrok selesai (`catenext done`), atau persempit `scope_files` agar tidak tumpang tindih.",
      "Gunakan `catenext worktree status --planned` untuk memeriksa potensi tumpang tindih sebelum delegasi.",
    ],
    related: ["repo_busy", "inplace_no_worktree", "isolation"],
  },
  {
    key: "state_busy",
    title: "state_busy",
    category: "error",
    summary: "Database SQLite state sedang dikunci oleh proses Catenext lain.",
    explanation:
      "Beberapa perintah CLI/MCP mencoba menulis ke `.catenext/state.sqlite` bersamaan dan lock file tidak kunjung bebas sebelum timeout.",
    steps: [
      "Tunggu proses Catenext lain selesai lalu jalankan ulang perintah.",
      "Jika yakin tidak ada proses Catenext yang berjalan dan lock tertinggal, periksa dengan `catenext doctor`.",
    ],
    related: ["repo_busy", "invalid_state_file"],
  },

  // --- Worktree, Git & Isolation ---
  {
    key: "worktree_required",
    title: "worktree_required",
    category: "error",
    summary: "Claim di repo/mode ini wajib menggunakan worktree terpisah.",
    explanation:
      "Dalam mode isolasi `task` (atau pada konfigurasi monorepo), worker dilarang bekerja langsung di checkout utama dan wajib menyertakan `--create-worktree` atau `--worktree`.",
    steps: [
      "Jalankan claim dengan worktree baru: `catenext claim <task_id> --as <alias> --create-worktree --json`",
      "Atau arahkan ke worktree yang sudah ada: `catenext claim <task_id> --as <alias> --worktree <path> --json`",
    ],
    related: ["worktree", "isolation"],
  },
  {
    key: "inplace_no_worktree",
    title: "inplace_no_worktree",
    category: "error",
    summary: "Mode isolasi `inplace` menolak parameter atau flag worktree saat claim.",
    explanation:
      "Saat `.catenext/config.yaml` memakai `isolation.mode: inplace` (atau `--isolation inplace` digunakan), worker bekerja berurutan langsung di checkout root pada branch saat ini tanpa membuat atau melampirkan worktree.",
    steps: [
      "Jalankan claim ulang tanpa `--worktree`, `--create-worktree`, `--branch`, `--path`, atau `--base`.",
      "Atau timpa dengan `--isolation task` bila ingin memakai worktree terpisah untuk task tersebut.",
    ],
    related: ["isolation", "repo_busy", "worktree_required"],
  },
  {
    key: "worktree_create_failed",
    title: "worktree_create_failed",
    category: "error",
    summary: "Gagal membuat direktori Git worktree baru.",
    explanation:
      "Perintah `git worktree add` gagal, biasanya karena path tujuan sudah ada, nama branch sudah dipakai, atau kondisi repo Git sedang bermasalah.",
    steps: [
      "Bersihkan worktree yatim yang tidak terpakai: `catenext worktree prune`.",
      "Pastikan target path belum ada dan `git status` di repo utama bersih.",
      "Coba claim ulang dengan `--create-worktree`.",
    ],
    related: ["worktree", "branch_busy", "setup_failed"],
  },
  {
    key: "worktree_changed",
    title: "worktree_changed",
    category: "error",
    summary:
      "Path, branch, atau identitas checkout worktree berubah dan tidak cocok lagi dengan lease/handoff.",
    explanation:
      "Lokasi worktree dihapus/dipindahkan, atau branch/HEAD di dalamnya diubah secara manual sehingga tidak sesuai lagi dengan yang dicatat Catenext saat `claim` atau `done`.",
    steps: [
      "Pastikan Anda berada di `worktree_path` asli dan berada di branch task yang benar (`git branch --show-current`).",
      "Jangan menjalankan `git checkout` ke branch lain di dalam worktree task.",
      "Jika worktree sudah terlanjur rusak/hilang, minta orchestrator menjalankan `catenext unlock <task_id>` lalu claim ulang.",
    ],
    related: ["branch_mismatch", "handoff_head_mismatch", "worktree"],
  },
  {
    key: "worktree_base_behind_default",
    title: "worktree_base_behind_default",
    category: "error",
    summary: "Branch dasar worktree tertinggal di belakang default branch (`main`).",
    explanation:
      "Peringatan/kode bahwa branch tempat worktree dibuat tidak memiliki commit terbaru dari branch utama, sehingga berisiko konflik saat digabungkan.",
    steps: [
      "Perbarui branch dasar atau rebase/merge perubahan terbaru dari `main` sebelum memulai pekerjaan baru (sesuai kebijakan repo).",
    ],
    related: ["worktree", "integration_conflict"],
  },
  {
    key: "branch_busy",
    title: "branch_busy",
    category: "error",
    summary: "Branch Git target sedang dipakai oleh worktree atau task lain.",
    explanation:
      "Git tidak mengizinkan satu branch yang sama di-checkout di dua worktree berbeda secara bersamaan.",
    steps: [
      "Lihat daftar worktree aktif: `catenext worktree list`.",
      "Gunakan nama branch baru atau bersihkan worktree lama dengan `catenext worktree prune`.",
    ],
    related: ["worktree_create_failed", "reserved_branch"],
  },
  {
    key: "branch_mismatch",
    title: "branch_mismatch",
    category: "error",
    summary: "Branch Git saat ini di worktree berbeda dari branch yang tercatat pada lease.",
    explanation:
      "Saat menjalankan `catenext done`, Catenext mendeteksi `HEAD` worktree berada di branch lain, bukan branch task yang di-claim.",
    steps: [
      "Cek branch saat ini: `git branch --show-current`.",
      "Pindah kembali ke branch task yang tercatat pada lease sebelum menjalankan `catenext done`.",
    ],
    related: ["worktree_changed", "handoff_head_mismatch"],
  },
  {
    key: "reserved_branch",
    title: "reserved_branch",
    category: "error",
    summary:
      "Branch utama/terlindungi (`main`, `master`, atau branch sistem) tidak boleh dipakai untuk kerja task.",
    explanation:
      "Worker tidak boleh melakukan claim atau commit langsung di branch utama atau branch yang direservasi sistem.",
    steps: [
      "Gunakan `--create-worktree` saat claim agar Catenext membuat branch khusus `catenext/<task_id>` secara otomatis.",
    ],
    related: ["worktree_required", "branch_busy"],
  },
  {
    key: "checkout_dirty",
    title: "checkout_dirty",
    category: "error",
    summary: "Checkout atau worktree memiliki perubahan yang belum di-commit atau file untracked.",
    explanation:
      "Operasi isolasi epic (seperti perpindahan branch atau integrasi) menolak berjalan jika ada file termodifikasi/untracked yang berisiko tertimpa atau terbawa ke task lain.",
    steps: [
      "Periksa perubahan yang tersisa: `git status`.",
      "Commit perubahan milik task Anda ke branch task, atau bersihkan file sementara yang tidak diperlukan.",
      "Catatan: jangan gunakan `git stash` karena shared across worktrees.",
    ],
    related: ["git_op_in_progress", "isolation", "epic_busy"],
  },
  {
    key: "git_op_in_progress",
    title: "git_op_in_progress",
    category: "error",
    summary:
      "Operasi Git (merge, rebase, cherry-pick, atau bisect) sedang berlangsung di checkout.",
    explanation:
      "Direktori `.git` masih menyimpan state operasi Git yang belum selesai (`MERGE_HEAD`, `REBASE_HEAD`, dll.), sehingga Catenext tidak dapat memanipulasi branch dengan aman.",
    steps: [
      "Cek status dengan `git status` di direktori worktree terkait.",
      "Selesaikan atau batalkan operasi Git yang menggantung (`git merge --abort` / `git rebase --abort`) sesuai kondisi kerja Anda.",
    ],
    related: ["checkout_dirty", "integration_conflict"],
  },
  {
    key: "git_too_old",
    title: "git_too_old",
    category: "error",
    summary:
      "Versi Git lokal lebih lama dari versi minimum (`2.38.0`) yang dibutuhkan mode isolasi epic.",
    explanation:
      "Integrasi epic menggunakan `git merge-tree --write-tree` tanpa menyentuh working tree, yang baru tersedia mulai Git 2.38.0.",
    steps: [
      "Cek versi Git saat ini: `git --version`.",
      "Perbarui Git ke versi >= 2.38.0 (misalnya `brew upgrade git` di macOS).",
    ],
    related: ["isolation", "integration_conflict"],
  },
  {
    key: "handoff_head_mismatch",
    title: "handoff_head_mismatch",
    category: "error",
    summary: "Commit `HEAD` di branch task tidak cocok dengan SHA yang tercatat saat handoff.",
    explanation:
      "Ada commit tambahan, amend, atau reset pada branch task setelah `catenext done` dijalankan, sehingga SHA yang akan diintegrasikan berbeda dari yang direview.",
    steps: [
      "Jika perlu perubahan tambahan, kembalikan task untuk revisi lewat `catenext revise` lalu lakukan `catenext done` ulang agar SHA terbaru tercatat.",
    ],
    related: ["handoff", "worktree_changed"],
  },
  {
    key: "integration_conflict",
    title: "integration_conflict",
    category: "error",
    summary: "Perubahan task mengalami merge conflict saat digabungkan ke branch integrasi epic.",
    explanation:
      "Saat `review approve` mencoba menggabungkan branch task ke `catenext/epic/<epic>/integration`, ada baris file yang bentrok dengan commit lain di branch integrasi.",
    steps: [
      "Periksa daftar file yang bentrok pada detail error.",
      "Kembalikan task untuk revisi (`catenext revise`), selesaikan konflik terhadap branch integrasi epic, verifikasi ulang, lalu handoff lagi.",
    ],
    related: ["integration_moved", "isolation", "epic"],
  },
  {
    key: "integration_moved",
    title: "integration_moved",
    category: "error",
    summary:
      "Ref branch integrasi epic atau HEAD checkout berubah saat proses integrasi berlangsung.",
    explanation:
      "Terjadi perubahan ref Git eksternal atau bersamaan saat Catenext sedang mengunci dan memperbarui branch integrasi epic.",
    steps: [
      "Periksa status branch integrasi dan `git status` di worktree epic.",
      "Jalankan ulang persetujuan setelah memastikan tidak ada proses Git lain yang berjalan di worktree epic.",
    ],
    related: ["integration_conflict", "epic_busy"],
  },
  {
    key: "setup_failed",
    title: "setup_failed",
    category: "error",
    summary: "Gagal menyiapkan dependensi/lingkungan pada worktree baru.",
    explanation:
      "Langkah otomatis pasca-pembuatan worktree (seperti membaca lockfile atau menjalankan package manager install) gagal atau programnya tidak ditemukan di `PATH`.",
    steps: [
      "Baca detail error untuk melihat program atau lockfile yang bermasalah.",
      "Pastikan `pnpm`/`npm`/`node` tersedia di `PATH` dan lockfile valid, lalu coba install manual di worktree jika perlu.",
    ],
    related: ["worktree_create_failed", "worktree"],
  },
  {
    key: "epic_busy",
    title: "epic_busy",
    category: "error",
    summary: "Worktree atau checkout epic sedang dikunci/dipakai oleh task atau guard lain.",
    explanation:
      "Dalam mode isolasi epic, hanya satu coding task per epic yang boleh aktif menggunakan worktree epic pada satu waktu, atau ada proses pembuatan/integrasi yang sedang berjalan.",
    steps: [
      "Cek task yang sedang `IN_PROGRESS` di epic tersebut lewat `catenext board`.",
      "Tunggu task aktif selesai (`done` + `review approve`), atau tunggu proses pembuatan worktree selesai.",
    ],
    related: ["isolation", "epic", "session_busy"],
  },
  {
    key: "epic_worktree_limit",
    title: "epic_worktree_limit",
    category: "error",
    summary: "Jumlah worktree aktif untuk epic ini sudah mencapai batas maksimum.",
    explanation:
      "Batas pengaman jumlah worktree per epic terlampaui untuk mencegah pemakaian disk/branch berlebih.",
    steps: [
      "Lihat worktree aktif: `catenext worktree list`.",
      "Hapus atau bersihkan worktree lama yang sudah selesai: `catenext worktree prune`.",
    ],
    related: ["epic_cleanup_refused", "worktree"],
  },
  {
    key: "epic_cleanup_refused",
    title: "epic_cleanup_refused",
    category: "error",
    summary: "Pembersihan worktree epic ditolak karena masih ada kondisi yang belum aman.",
    explanation:
      "Worktree epic masih memiliki perubahan belum ter-commit, lease aktif, atau branch yang belum terintegrasi sehingga Catenext menolak menghapusnya demi mencegah kehilangan data.",
    steps: [
      "Pastikan semua task di epic sudah selesai/diarsipkan dan tidak ada perubahan uncommitted di worktree epic.",
      "Jalankan `catenext worktree list` untuk memeriksa statusnya.",
    ],
    related: ["epic_worktree_limit", "checkout_dirty"],
  },

  // --- Epic, Retention & Archive ---
  {
    key: "already_archived",
    title: "already_archived",
    category: "error",
    summary: "Epic atau dokumen sudah berstatus diarsipkan (`archived`).",
    explanation: "Anda mencoba mengarsipkan atau mengedit entitas yang sudah diarsipkan.",
    steps: [
      "Jika ingin mengedit atau mengaktifkannya kembali, pulihkan dulu: `catenext epic restore <epic_id>`.",
    ],
    related: ["not_archived", "epic"],
  },
  {
    key: "not_archived",
    title: "not_archived",
    category: "error",
    summary: "Epic atau dokumen tidak sedang dalam status diarsipkan.",
    explanation:
      "Perintah `restore` hanya berlaku untuk epic atau dokumen yang sebelumnya sudah diarsipkan.",
    steps: ["Periksa status epic lewat `catenext board --include-archived`."],
    related: ["already_archived"],
  },
  {
    key: "empty_epic",
    title: "empty_epic",
    category: "error",
    summary: "Blocker arsip: epic belum memiliki task sama sekali.",
    explanation: "Preview pengarsipan mendeteksi epic ini masih kosong (0 task).",
    steps: [
      "Jika epic tidak jadi dipakai, hapus saja dengan: `catenext epic delete <epic_id>`.",
      "Atau tambahkan task sebelum menyelesaikan dan mengarsipkan epic.",
    ],
    related: ["epic_empty", "epic_has_tasks"],
  },
  {
    key: "epic_empty",
    title: "epic_empty",
    category: "error",
    summary: "Epic kosong (belum punya task) sehingga tidak bisa diarsipkan.",
    explanation:
      "Pengarsipan ditujukan untuk menyimpan ringkasan epic yang sudah dikerjakan. Epic tanpa task sebaiknya dihapus alih-alih diarsipkan.",
    steps: ["Hapus epic kosong dengan: `catenext epic delete <epic_id>`."],
    related: ["empty_epic", "epic"],
  },
  {
    key: "live_leases",
    title: "live_leases",
    category: "error",
    summary: "Blocker arsip: masih ada task di epic ini yang memiliki lease aktif.",
    explanation:
      "Preview pengarsipan menemukan satu atau lebih task masih berstatus `IN_PROGRESS` dengan kunci lease aktif.",
    steps: [
      "Selesaikan atau batalkan task aktif tersebut terlebih dahulu sebelum mengarsipkan epic.",
    ],
    related: ["epic_has_active_lease", "lease"],
  },
  {
    key: "epic_has_active_lease",
    title: "epic_has_active_lease",
    category: "error",
    summary: "Epic tidak bisa diarsipkan karena masih ada task dengan lease aktif.",
    explanation: "Ada worker yang masih memegang lease aktif pada salah satu task di epic ini.",
    steps: [
      "Cek task aktif di `catenext board --epic <epic_id>`.",
      "Selesaikan handoff & approve, atau lepaskan lease stale dengan `catenext unlock <task_id>`.",
    ],
    related: ["live_leases", "epic_tasks_not_done"],
  },
  {
    key: "non_terminal_tasks",
    title: "non_terminal_tasks",
    category: "error",
    summary: "Blocker arsip: masih ada task yang belum berstatus `DONE` atau `CANCELLED`.",
    explanation:
      "Preview pengarsipan menemukan task yang masih `DRAFT`, `TODO`, `IN_PROGRESS`, `NEEDS_REVIEW`, atau `BLOCKED`.",
    steps: [
      "Selesaikan (`DONE`) atau batalkan (`CANCELLED`) seluruh task di epic sebelum mengarsipkan.",
    ],
    related: ["epic_tasks_not_done", "done", "cancelled"],
  },
  {
    key: "epic_tasks_not_done",
    title: "epic_tasks_not_done",
    category: "error",
    summary: "Epic tidak bisa diarsipkan karena masih ada task yang belum `DONE` atau `CANCELLED`.",
    explanation:
      "Semua task di dalam epic harus mencapai status terminal sebelum epic boleh diarsipkan.",
    steps: [
      "Lihat task yang tersisa: `catenext board --epic <epic_id>`.",
      "Selesaikan review atau batalkan task yang tidak terpakai dengan `catenext task cancel <task_id>`.",
    ],
    related: ["non_terminal_tasks", "epic"],
  },
  {
    key: "active_cross_epic_dependencies",
    title: "active_cross_epic_dependencies",
    category: "error",
    summary: "Blocker arsip: masih ada dependensi aktif lintas-epic yang belum selesai.",
    explanation:
      "Preview pengarsipan mendeteksi ada task di epic lain (yang belum selesai) masih bergantung pada task di epic ini.",
    steps: [
      "Selesaikan atau perbarui dependensi pada task di epic lain sebelum mengarsipkan epic ini.",
    ],
    related: ["epic_has_active_dependencies"],
  },
  {
    key: "epic_has_active_dependencies",
    title: "epic_has_active_dependencies",
    category: "error",
    summary:
      "Epic tidak bisa diarsipkan karena masih dirujuk oleh dependensi aktif dari epic lain.",
    explanation:
      "Mengarsipkan epic ini akan memengaruhi visibilitas dependensi task aktif di epic lain.",
    steps: [
      "Periksa detail `blockers` untuk melihat `task_ids` lintas-epic yang bergantung, lalu selesaikan atau lepaskan dependensinya.",
    ],
    related: ["active_cross_epic_dependencies", "has_dependents"],
  },
  {
    key: "epic_has_tasks",
    title: "epic_has_tasks",
    category: "error",
    summary: "Epic tidak dapat dihapus karena masih memiliki task.",
    explanation:
      "`catenext epic delete` hanya diizinkan untuk epic yang benar-benar kosong demi menjaga integritas riwayat task.",
    steps: [
      "Batalkan task yang masih DRAFT/TODO atau selesaikan lalu arsipkan epic: `catenext epic archive <epic_id>`.",
      "Atau hapus task satu per satu jika memang belum pernah dijalankan.",
    ],
    related: ["epic_has_run", "epic_empty"],
  },
  {
    key: "epic_has_run",
    title: "epic_has_run",
    category: "error",
    summary: "Epic tidak dapat dihapus karena memiliki riwayat `epic run`.",
    explanation:
      "Epic yang pernah menjalankan `catenext epic run` menyimpan jejak audit eksekusi sehingga tidak boleh dihapus permanen.",
    steps: ["Gunakan `catenext epic archive <epic_id>` sebagai gantinya jika epic sudah selesai."],
    related: ["epic_has_tasks", "epic_run"],
  },
  {
    key: "epic_summary_version_conflict",
    title: "epic_summary_version_conflict",
    category: "error",
    summary: "Versi ringkasan epic (`expected_version`) tidak cocok dengan versi terbaru.",
    explanation: "Ringkasan epic sudah diperbarui oleh proses lain sejak terakhir kali dibaca.",
    steps: [
      "Baca ulang ringkasan epic terbaru lalu kirim ulang pembaruan dengan `expected_version` terkini.",
    ],
    related: ["document_version_conflict", "epic"],
  },

  // --- Epic Run ---
  {
    key: "run_active",
    title: "run_active",
    category: "error",
    summary: "Ada `epic run` yang sedang aktif berjalan sehingga operasi ini ditolak.",
    explanation:
      "Saat `epic run` berstatus `RUNNING`, klaim manual atau mutasi tertentu dibatasi agar tidak mengganggu orkestrasi otomatis run tersebut.",
    steps: [
      "Pantau run aktif: `catenext epic run status <epic_id>`.",
      "Tunggu run selesai atau jeda/hentikan run sebelum melakukan claim manual.",
    ],
    related: ["epic_run", "run_state"],
  },
  {
    key: "run_capacity",
    title: "run_capacity",
    category: "error",
    summary: "Kapasitas eksekusi paralel untuk `epic run` sudah penuh.",
    explanation:
      "Jumlah task yang berjalan bersamaan dalam `epic run` sudah mencapai batas maksimum yang diizinkan.",
    steps: ["Tunggu salah satu task dalam run selesai sebelum meng-claim task berikutnya."],
    related: ["epic_run", "run_active"],
  },
  {
    key: "run_git",
    title: "run_git",
    category: "error",
    summary: "Perintah Git internal `epic run` gagal atau mendeteksi metadata/SHA tidak valid.",
    explanation:
      "Operasi Git yang dijalankan oleh `epic run` (misalnya membaca diff, commit ID, atau status objek Git) gagal.",
    steps: [
      "Periksa kondisi worktree run dengan `git status` dan pastikan commit ID valid.",
      "Inspeksi dan pulihkan lewat `catenext epic run resume <epic_id>`.",
    ],
    related: ["run_worktree", "run_paused"],
  },
  {
    key: "run_handoff",
    title: "run_handoff",
    category: "error",
    summary: "Gagal memproses handoff dalam konteks `epic run`.",
    explanation:
      "Handoff task di dalam `epic run` tidak memenuhi persyaratan run (misalnya validasi scope atau integrasi gagal).",
    steps: [
      "Periksa detail error yang menyertai `[run_handoff]` dan status run lewat `catenext epic run status <epic_id>`.",
    ],
    related: ["run_scope", "run_review", "handoff"],
  },
  {
    key: "run_paused",
    title: "run_paused",
    category: "error",
    summary: "`epic run` sedang dijeda (`PAUSED`) karena ada masalah yang perlu ditinjau.",
    explanation:
      "Catenext menjeda `epic run` secara otomatis ketika menemukan kondisi yang butuh intervensi (seperti konflik, kegagalan verifikasi, atau drift).",
    steps: ["Inspeksi penyebab jeda dan lanjutkan dengan: `catenext epic run resume <epic_id>`."],
    related: ["epic_run", "run_state"],
  },
  {
    key: "run_plan",
    title: "run_plan",
    category: "error",
    summary:
      "Rencana task untuk `epic run` tidak memenuhi syarat (2–3 task dengan `scope_files` terpisah).",
    explanation:
      "`epic run` lokal mewajibkan tepat 2–3 task yang disetujui dan `scope_files` masing-masing task tidak boleh saling bertumpuk.",
    steps: [
      "Pastikan jumlah task dalam run adalah 2 atau 3.",
      "Pastikan `scope_files` setiap task terpisah (disjoint) tanpa overlap.",
    ],
    related: ["epic_run", "run_scope", "scope_files"],
  },
  {
    key: "run_review",
    title: "run_review",
    category: "error",
    summary: "Tahap review pada `epic run` belum terpenuhi atau ditolak.",
    explanation:
      "Task dalam `epic run` harus melewati pemeriksaan review yang valid sebelum run bisa melanjutkan atau menyelesaikan integrasi.",
    steps: ["Periksa status review task di `catenext board` dan selesaikan review yang tertunda."],
    related: ["reviewer_required", "epic_run"],
  },
  {
    key: "run_risk",
    title: "run_risk",
    category: "error",
    summary: "Scope atau perubahan Git mengandung path berisiko tinggi untuk `epic run` otomatis.",
    explanation:
      "File sensitif (misalnya migrasi DB, skema API inti, atau tipe objek Git berisiko seperti symlink/submodule) terdeteksi sehingga tidak boleh dijalankan otomatis lewat `epic run`.",
    steps: [
      "Gunakan alur perencanaan dan review manual (`catenext claim` + `catenext done` + `catenext review approve`) untuk task berisiko ini.",
    ],
    related: ["epic_run", "run_scope"],
  },
  {
    key: "run_scope",
    title: "run_scope",
    category: "error",
    summary:
      "Perubahan task kosong atau keluar dari daftar `scope_files` yang disetujui di `epic run`.",
    explanation:
      "Worker mengubah file di luar `scope_files` yang ditetapkan, atau tidak ada perubahan sama sekali di dalam scope-nya.",
    steps: [
      "Periksa `git diff --name-only` dan bandingkan dengan `scope_files` task.",
      "Batalkan perubahan di luar scope atau sesuaikan rencana task melalui review manual.",
    ],
    related: ["scope_files", "run_plan", "epic_run"],
  },
  {
    key: "run_state",
    title: "run_state",
    category: "error",
    summary: "Status `epic run` saat ini tidak mengizinkan operasi tersebut.",
    explanation:
      "Operasi mengharapkan `epic run` berada pada status tertentu (misalnya `RUNNING`), tetapi status aktualnya berbeda (misalnya `PAUSED`, `COMPLETED`, atau `FAILED`).",
    steps: [
      "Cek status run: `catenext epic run status <epic_id>`.",
      "Jika berstatus `PAUSED`, jalankan `catenext epic run resume <epic_id>`.",
    ],
    related: ["run_paused", "epic_run"],
  },
  {
    key: "run_worktree",
    title: "run_worktree",
    category: "error",
    summary: "Path worktree integrasi untuk `epic run` tidak ada, tidak absolut, atau tidak valid.",
    explanation:
      "Direktori worktree yang terdaftar untuk `epic run` tidak ditemukan di disk atau path-nya bukan path absolut yang sah.",
    steps: [
      "Periksa path worktree dengan `catenext worktree list`.",
      "Pulihkan atau inspeksi run lewat `catenext epic run resume <epic_id>`.",
    ],
    related: ["run_git", "worktree"],
  },

  // --- Persona, Permission & Repo ---
  {
    key: "permission_denied",
    title: "permission_denied",
    category: "error",
    summary: "Persona atau peran saat ini tidak memiliki izin untuk menjalankan operasi ini.",
    explanation:
      "Operasi dibatasi oleh aturan izin peran (misalnya hanya orchestrator/manusia yang boleh mengubah persona, mengedit dokumen tertentu, atau menjalankan aksi administratif).",
    steps: [
      "Pastikan perintah dijalankan dengan peran yang tepat (orchestrator/manusia untuk manajemen, worker untuk eksekusi task).",
      "Cek aturan peran di `.catenext/config.yaml` atau `AGENTS.md`.",
    ],
    related: ["persona", "orchestrator"],
  },
  {
    key: "persona_not_found",
    title: "persona_not_found",
    category: "error",
    summary: "Alias persona tidak terdaftar di proyek ini.",
    explanation:
      "Alias yang diberikan pada `--as <alias>` atau konfigurasi task tidak ada di daftar persona proyek.",
    steps: [
      "Lihat daftar persona yang tersedia: `catenext persona list`.",
      "Gunakan alias yang valid atau tambahkan persona baru lewat `catenext persona add` / `catenext init --reconfigure`.",
    ],
    related: ["persona", "persona_mismatch"],
  },
  {
    key: "persona_mismatch",
    title: "persona_mismatch",
    category: "error",
    summary: "Task ditugaskan ke persona lain, bukan alias yang mencoba melakukan claim.",
    explanation:
      "Task memiliki field `persona`/`role` khusus dan Anda menjalankan `catenext claim --as <alias>` dengan alias yang berbeda.",
    steps: [
      "Cek pemilik task di `catenext board --task <task_id>`.",
      "Claim menggunakan alias persona yang sesuai, atau cari task untuk alias Anda: `catenext next --as <alias>`.",
    ],
    related: ["persona", "persona_not_found"],
  },
  {
    key: "persona_repo_mismatch",
    title: "persona_repo_mismatch",
    category: "error",
    summary: "Persona tidak memiliki cakupan/akses untuk repo target task.",
    explanation:
      "Pada proyek multi-repo/monorepo, persona yang ditugaskan tidak terdaftar untuk bekerja di repo tempat task tersebut berada.",
    steps: [
      "Periksa konfigurasi repo pada persona di `catenext persona list`.",
      "Tugaskan task ke persona yang memang membawahi repo target.",
    ],
    related: ["wrong_repo", "persona"],
  },
  {
    key: "persona_in_use",
    title: "persona_in_use",
    category: "error",
    summary: "Persona tidak bisa dihapus karena masih dipakai oleh task di proyek.",
    explanation: "Masih ada task yang merujuk ke alias persona ini sehingga penghapusan ditolak.",
    steps: [
      "Pindahkan atau selesaikan task milik persona ini terlebih dahulu sebelum menghapusnya.",
    ],
    related: ["persona_owns_roots", "persona"],
  },
  {
    key: "persona_owns_roots",
    title: "persona_owns_roots",
    category: "error",
    summary: "Persona tidak bisa dihapus karena masih memiliki folder di `folder_map`.",
    explanation:
      "Konfigurasi `.catenext/config.yaml` masih memetakan satu atau lebih folder ke persona ini.",
    steps: [
      "Perbarui `folder_map` melalui `catenext init --reconfigure`, lalu hapus persona.",
      "Validasi ulang dengan `catenext validate`.",
    ],
    related: ["persona_in_use", "persona"],
  },
  {
    key: "wrong_repo",
    title: "wrong_repo",
    category: "error",
    summary: "Task, run, atau resource berasal dari repo yang berbeda dengan repo aktif.",
    explanation:
      "Anda mencoba mengakses atau mengoperasikan resource milik repo lain dari konteks repo yang berbeda.",
    steps: [
      "Pindah ke direktori/worktree repo yang sesuai dengan task tersebut.",
      "Cek kolom `repo` task di `catenext board --task <task_id>`.",
    ],
    related: ["not_found", "persona_repo_mismatch"],
  },

  // --- Documents, DB & State ---
  {
    key: "document_limit",
    title: "document_limit",
    category: "error",
    summary: "Jumlah dokumen konteks proyek sudah mencapai batas maksimum.",
    explanation:
      "Catenext membatasi jumlah dokumen yang disimpan di state lokal agar konteks tetap ringkas.",
    steps: [
      "Lihat daftar dokumen: `catenext context list`.",
      "Arsipkan atau perbarui dokumen yang sudah ada alih-alih membuat dokumen baru.",
    ],
    related: ["document_too_large", "sync_board"],
  },
  {
    key: "document_too_large",
    title: "document_too_large",
    category: "error",
    summary: "Ukuran konten dokumen melebihi batas maksimum yang diizinkan.",
    explanation: "Dokumen proyek terlalu besar sehingga berisiko membengkakkan konteks agen.",
    steps: [
      "Ringkas isi dokumen atau pecah menjadi bagian yang lebih terfokus.",
      "Gunakan `catenext context search` atau `archive` untuk memindahkan catatan lama.",
    ],
    related: ["document_limit", "invalid_section_content"],
  },
  {
    key: "document_version_conflict",
    title: "document_version_conflict",
    category: "error",
    summary:
      "Versi dokumen (`expected_version`) tidak cocok karena dokumen sudah diubah proses lain.",
    explanation:
      "Optimistic concurrency check gagal: seseorang atau agen lain baru saja mengedit dokumen ini.",
    steps: [
      "Baca ulang dokumen terbaru: `catenext context show <doc_id>`.",
      "Gabungkan perubahan Anda dengan versi terbaru dan kirim ulang.",
    ],
    related: ["epic_summary_version_conflict", "sync_board"],
  },
  {
    key: "invalid_section_content",
    title: "invalid_section_content",
    category: "error",
    summary: "Isi section dokumen tidak valid (kosong atau format heading/operasi salah).",
    explanation:
      "Patch atau pembaruan section pada dokumen proyek gagal divalidasi (misalnya konten kosong atau tidak sesuai operasi `append`/`replace`).",
    steps: [
      "Periksa struktur heading dokumen dengan `catenext context show <doc_id> --outline`.",
      "Pastikan parameter `section` dan `content` valid.",
    ],
    related: ["document_too_large"],
  },
  {
    key: "corrupt_state",
    title: "corrupt_state",
    category: "error",
    summary: "State database SQLite atau jurnal `epic run` tidak konsisten atau rusak.",
    explanation:
      "Pemeriksaan integritas mendeteksi ketidaksesuaian pada data SQLite lokal, versi skema, atau jurnal run.",
    steps: [
      "Jalankan diagnostik proyek: `catenext doctor`.",
      "Jika perlu, pulihkan file state dari backup di `.catenext/` sebelum melanjutkan.",
    ],
    related: ["unsupported_schema", "invalid_state_file"],
  },
  {
    key: "invalid_state_file",
    title: "invalid_state_file",
    category: "error",
    summary: "File state atau lock file tidak valid (misalnya berupa symlink, bukan file biasa).",
    explanation:
      "Demi keamanan, Catenext menolak membaca atau menulis file lock/state jika path-nya berupa symlink atau tipe file tidak biasa.",
    steps: [
      "Periksa file di direktori `.catenext/` dan pastikan tidak ada symlink mencurigakan pada lock/state file.",
      "Jalankan `catenext doctor` untuk memverifikasi konfigurasi state.",
    ],
    related: ["state_busy", "corrupt_state"],
  },
  {
    key: "unsupported_schema",
    title: "unsupported_schema",
    category: "error",
    summary: "Versi skema database SQLite proyek tidak didukung oleh versi CLI Catenext ini.",
    explanation:
      "Database `.catenext/state.sqlite` dibuat oleh versi Catenext yang lebih baru atau tidak kompatibel dengan CLI yang sedang terpasang.",
    steps: [
      "Perbarui CLI Catenext ke versi terbaru (`pnpm install` / `npm update -g catenext`).",
      "Cek versi CLI dengan `catenext --version` dan jalankan `catenext doctor`.",
    ],
    related: ["corrupt_state"],
  },

  // --- MCP & Embeddings / Search ---
  {
    key: "service_unavailable",
    title: "service_unavailable",
    category: "error",
    summary: "Layanan lokal atau host MCP sedang tidak tersedia.",
    explanation:
      "Pemanggilan ke service lokal atau host MCP gagal karena instance belum siap atau sudah dimatikan.",
    steps: [
      "Jalankan `catenext doctor` untuk memastikan database dan server MCP sehat.",
      "Restart server MCP di IDE Anda jika diperlukan.",
    ],
    related: ["mcp", "transport_closed"],
  },
  {
    key: "transport_closed",
    title: "transport_closed",
    category: "error",
    summary: "Koneksi transport MCP (stdio) tertutup sebelum permintaan selesai.",
    explanation:
      "Stream komunikasi antara server MCP Catenext dan client IDE terputus di tengah jalan.",
    steps: [
      "Muat ulang (reload) koneksi MCP di IDE Anda.",
      "Jalankan `catenext doctor` untuk memastikan binary/build CLI (`dist/index.js`) tersedia.",
    ],
    related: ["mcp", "service_unavailable"],
  },
  {
    key: "too_many_pending_requests",
    title: "too_many_pending_requests",
    category: "error",
    summary: "Terlalu banyak permintaan MCP yang masih menggantung secara bersamaan.",
    explanation: "Antrean request keluar dari server MCP ke client mencapai batas aman.",
    steps: ["Tunggu permintaan sebelumnya selesai atau batalkan dialog yang masih terbuka di IDE."],
    related: ["mcp", "elicitation_timeout"],
  },
  {
    key: "client_error",
    title: "client_error",
    category: "error",
    summary: "Client MCP (IDE) mengembalikan error saat memproses permintaan.",
    explanation: "Client IDE menolak atau gagal mengeksekusi permintaan dari server MCP Catenext.",
    steps: [
      "Periksa log MCP di IDE Anda dan jalankan `catenext doctor`.",
      "Gunakan perintah CLI langsung sebagai fallback jika fitur IDE bermasalah.",
    ],
    related: ["mcp", "elicitation_unsupported"],
  },
  {
    key: "invalid_endpoint",
    title: "invalid_endpoint",
    category: "error",
    summary: "URL endpoint provider embedding tidak valid.",
    explanation:
      "Alamat server embedding (misalnya Ollama/OpenAI/Gemini custom endpoint) bukan URL HTTP/HTTPS yang valid.",
    steps: [
      "Periksa konfigurasi endpoint embedding di `.catenext/config.yaml` atau environment variable terkait.",
    ],
    related: ["network_error", "provider_error"],
  },
  {
    key: "missing_api_key",
    title: "missing_api_key",
    category: "error",
    summary: "API key untuk provider embedding belum disetel di environment.",
    explanation:
      "Fitur pencarian semantik menggunakan provider cloud (seperti Gemini atau OpenAI) tetapi environment variable API key-nya kosong.",
    steps: [
      "Setel environment variable API key yang dibutuhkan di shell/env Anda (misalnya `GEMINI_API_KEY` atau `OPENAI_API_KEY`).",
      "Atau gunakan provider lokal seperti `ollama` jika tidak ingin memakai API key cloud.",
    ],
    related: ["provider_error", "invalid_endpoint"],
  },
  {
    key: "timeout",
    title: "timeout",
    category: "error",
    summary: "Permintaan ke provider embedding melewati batas waktu.",
    explanation: "Server embedding tidak merespons dalam waktu yang ditentukan.",
    steps: [
      "Pastikan layanan embedding (misalnya Ollama lokal) sedang berjalan dan tidak kelebihan beban.",
      "Coba jalankan ulang perintah indexing/pencarian.",
    ],
    related: ["network_error", "provider_error"],
  },
  {
    key: "network_error",
    title: "network_error",
    category: "error",
    summary: "Gagal terhubung ke server provider embedding karena masalah jaringan.",
    explanation: "Koneksi TCP/HTTP ke endpoint embedding ditolak atau terputus.",
    steps: [
      "Jika memakai Ollama lokal, pastikan daemon Ollama aktif (`http://127.0.0.1:11434`).",
      "Jika memakai API cloud, periksa koneksi internet dan konfigurasi proxy.",
    ],
    related: ["timeout", "invalid_endpoint"],
  },
  {
    key: "provider_error",
    title: "provider_error",
    category: "error",
    summary: "Provider embedding mengembalikan respons error HTTP.",
    explanation:
      "Endpoint embedding merespons dengan status non-2xx (misalnya 401 Unauthorized, 404 model tidak ditemukan, atau 429 rate limit).",
    steps: [
      "Periksa status HTTP pada pesan error: cek API key (401), nama model (404), atau kuota/rate limit (429).",
    ],
    related: ["missing_api_key", "invalid_response"],
  },
  {
    key: "invalid_response",
    title: "invalid_response",
    category: "error",
    summary: "Respons dari provider embedding tidak sesuai format yang diharapkan.",
    explanation:
      "Body JSON atau array vektor embedding yang dikembalikan server tidak valid atau kosong.",
    steps: [
      "Pastikan model yang dipilih adalah model embedding (bukan model chat biasa) dan endpoint kompatibel.",
    ],
    related: ["provider_error"],
  },
  {
    key: "git_missing",
    title: "git_missing",
    category: "error",
    summary: "Biner `git` tidak ditemukan di `PATH` sistem.",
    explanation:
      "Operasi Git seperti `test_scoped` atau pengecekan worktree membutuhkan biner `git` yang tersedia di `PATH`, tetapi executable `git` tidak ditemukan.",
    steps: [
      "Pastikan Git sudah terpasang dan dapat dipanggil lewat `git --version`.",
      "Periksa variabel lingkungan `PATH` pada shell atau sesi IDE Anda.",
    ],
    related: ["worktree", "git_error"],
  },
  {
    key: "stale_commit",
    title: "stale_commit",
    category: "error",
    summary: "SHA commit handoff sudah berubah sejak review atau kartu approval dibuat.",
    explanation:
      "Branch atau SHA handoff task telah bergeser dari commit yang awalnya tercatat saat `review test-scoped` atau sesi review dimulai, sehingga hasil review/tes lama tidak lagi valid untuk commit terbaru.",
    steps: [
      "Muat ulang kartu review terbaru lewat `catenext brief --json` atau `catenext review test-scoped <task_id>`.",
      "Pastikan manusia mereview SHA commit dan bukti verifikasi terbaru sebelum menyetujui.",
    ],
    related: ["snapshot_changed", "handoff", "needs_review"],
  },
  {
    key: "invalid_path",
    title: "invalid_path",
    category: "error",
    summary: "Path file yang diminta tidak valid atau keluar dari batas root repositori.",
    explanation:
      "Tool read-only seperti `read_symbol` menolak path absolut, path traversal (`../`), atau symlink yang mengarah ke luar direktori root workspace aktif demi keamanan.",
    steps: [
      "Gunakan path relatif di dalam root repositori (misalnya `src/service/tasks.ts`).",
      "Pastikan file target bukan symlink yang keluar dari root workspace.",
    ],
    related: ["scope_files"],
  },
  {
    key: "verify_command_conflict",
    title: "verify_command_conflict",
    category: "error",
    summary:
      "Klaim paralel mode `inplace` ditolak karena `verify_command` bentrok pada resource bersama.",
    explanation:
      "Pada mode `isolation.mode: inplace`, dua task paralel berbagi satu checkout root. Perintah `verify_command` yang memutasi dependency/lockfile (`pnpm install`, `npm ci`, `yarn install`) atau skema database (`prisma migrate`, `db:push`, `drizzle-kit push`) dapat merusak sesi worker lain.",
    steps: [
      "Jalankan task tersebut secara sekuensial setelah task paralel aktif selesai.",
      "Atau pindah ke `isolation.mode: epic` (worktree terpisah) lewat `catenext init --reconfigure isolation`.",
    ],
    related: ["verify_command", "scope_overlap", "worktree"],
  },
];

export const EXPLAIN_ENTRIES: readonly ExplainEntry[] = [...GLOSSARY_ENTRIES, ...ERROR_ENTRIES];

/** Normalize user input (strip brackets, lowercase, replace hyphens/spaces with underscores). */
export function normalizeExplainTopic(raw: string): string {
  return raw
    .trim()
    .replace(/^\[+|\]+$/g, "")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

const ENTRY_INDEX = new Map<string, ExplainEntry>();
for (const entry of EXPLAIN_ENTRIES) {
  ENTRY_INDEX.set(normalizeExplainTopic(entry.key), entry);
  for (const alias of entry.aliases ?? []) {
    ENTRY_INDEX.set(normalizeExplainTopic(alias), entry);
  }
}

/** Look up an exact explain entry by key or alias (case/hyphen/bracket insensitive). */
export function findExplainEntry(topic: string): ExplainEntry | undefined {
  const norm = normalizeExplainTopic(topic);
  if (!norm) return undefined;
  return ENTRY_INDEX.get(norm);
}

/** Suggest close topic keys when an exact lookup fails. */
export function suggestExplainTopics(topic: string, limit = 5): string[] {
  const norm = normalizeExplainTopic(topic);
  if (!norm) return [];

  const scored: Array<{ key: string; score: number }> = [];
  for (const entry of EXPLAIN_ENTRIES) {
    const k = normalizeExplainTopic(entry.key);
    let score = 0;
    if (k.startsWith(norm) || norm.startsWith(k)) {
      score = 100 - Math.abs(k.length - norm.length);
    } else if (k.includes(norm) || norm.includes(k)) {
      score = 70 - Math.abs(k.length - norm.length);
    } else {
      const dist = levenshtein(norm, k);
      const maxLen = Math.max(norm.length, k.length);
      if (dist <= Math.max(2, Math.floor(maxLen * 0.4))) {
        score = 50 - dist * 5;
      }
    }
    if (score > 0) scored.push({ key: entry.key, score });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map((item) => item.key);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0] ?? 0;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j] ?? 0;
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j] ?? 0, dp[j - 1] ?? 0);
      }
      prev = temp;
    }
  }
  return dp[n] ?? 0;
}
