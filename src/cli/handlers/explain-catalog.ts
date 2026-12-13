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
      "Epic adalah unit perencanaan tingkat atas di Catenext yang berisi kumpulan task saling terkait. Hasil setiap task dicatat sebagai branch dan SHA; landing ke default branch tetap butuh permintaan manusia terpisah.",
    steps: [
      'Buat epic baru: `catenext epic create --title "..." --description "..."`',
      "Lihat daftar & progres epic: `catenext board`",
      "Arsipkan epic yang semua task-nya sudah DONE/CANCELLED: `catenext epic archive <epic_id>`",
      "Hapus epic kosong (tanpa task): `catenext epic delete <epic_id>`",
    ],
    related: ["isolation"],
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
    summary:
      "Laporan hasil subagent (branch, SHA, file, bukti verifikasi) yang dicatat orchestrator.",
    explanation:
      "Subagent tidak memanggil Catenext. Ia membalas orchestrator dengan blok REPORT (BRANCH, SHA, FILES, VERIFY, NOTES). Orchestrator memeriksa SHA dan bukti verifikasi, lalu mencatatnya lewat `catenext task record`; status task berubah menjadi `NEEDS_REVIEW` dan menunggu persetujuan manusia.",
    steps: [
      "Kirim brief: `catenext task brief <task_id>` ke subagent setelah `catenext task start <task_id>`.",
      'Catat laporan: `catenext task record <task_id> --commit <sha> --branch <branch> --verify "pnpm test: 42 passed" --notes "ringkasan"`',
      "Tampilkan kartu APPROVAL NEEDED dari `catenext brief` ke manusia.",
    ],
    related: ["needs_review", "snapshot", "done"],
  },
  {
    key: "draft",
    title: "DRAFT (Status Task)",
    category: "glossary",
    summary: "Status awal task baru yang masih berupa rancangan dan menunggu persetujuan manusia.",
    explanation:
      "Task berstatus `DRAFT` baru dibuat oleh perencana/orchestrator dan belum boleh didelegasikan ke subagent. Perubahan dari `DRAFT` ke `TODO` adalah gerbang persetujuan manusia (Human Gate).",
    steps: [
      "Periksa detail task draft lewat `catenext board --status DRAFT` atau `catenext brief --json`.",
      "Setelah manusia menyetujui (`1` / `approve`), jalankan: `catenext task approve <id> --if-snapshot <snapshot> --json`",
      "Setelah berstatus `TODO` (dan dependensi terpenuhi), orchestrator boleh mendelegasikannya: `catenext task start <id>`.",
    ],
    related: ["todo", "snapshot", "approval"],
  },
  {
    key: "needs_review",
    title: "NEEDS_REVIEW (Status Task)",
    category: "glossary",
    summary:
      "Status task setelah worker melakukan handoff dan menunggu review/persetujuan manusia.",
    explanation:
      "`NEEDS_REVIEW` menandakan orchestrator sudah mencatat laporan subagent (`catenext task record`) dengan commit dan bukti verifikasi. Task pada status ini menunggu pemeriksaan akhir dan persetujuan eksplisit manusia untuk menjadi `DONE`, atau dikembalikan lewat `catenext revise` jika perlu perbaikan.",
    steps: [
      "Lihat task yang menunggu review: `catenext board --status NEEDS_REVIEW`",
      "Setujui setelah konfirmasi manusia: `catenext review approve <id> --if-snapshot <snapshot> --json`",
      'Atau minta revisi ke worker: `catenext revise <id> --feedback "alasan revisi"`',
    ],
    related: ["handoff", "done", "snapshot", "approval"],
  },
  {
    key: "isolation",
    title: "Isolation (host-managed)",
    category: "glossary",
    aliases: ["isolation_mode"],
    summary:
      "Isolasi Git diurus host (worktree IDE atau checkout aktif); Catenext tidak membuat worktree.",
    explanation:
      "Sejak v1 Catenext tidak lagi mengelola worktree, lease, atau branch integrasi epic. Orchestrator memilih tempat kerja subagent (checkout aktif atau worktree dari IDE seperti Claude Code `isolation: worktree`), lalu mencatat branch dan SHA hasil kerja lewat `catenext task record`. Kunci `isolation` lama di `.catenext/config.yaml` diabaikan.",
    steps: [
      "Kerja paralel: pakai isolasi worktree dari IDE, satu pemilik per file per gelombang.",
      "Kerja berurutan: subagent bekerja di checkout aktif pada branch yang diberikan orchestrator.",
    ],
    related: ["orchestrator", "handoff"],
  },
  {
    key: "delegation",
    title: "Delegation (task start → brief → record)",
    category: "glossary",
    aliases: ["delegate", "worktree", "lease", "claim"],
    summary:
      "Orchestrator menandai task IN_PROGRESS (`task start`), mengirim brief ke subagent, lalu mencatat REPORT-nya (`task record`).",
    explanation:
      "Hanya orchestrator yang memanggil Catenext. `catenext task start <id>` mencatat persona dan repo yang mengerjakan task; `catenext task brief <id>` menyusun paket eksekusi lengkap untuk subagent; `catenext task record <id>` menyimpan branch, SHA, dan VERIFY dari REPORT subagent (task -> NEEDS_REVIEW). Tidak ada lease, claim, atau worktree yang dikelola Catenext; worktree (bila ada) milik host/IDE.",
    steps: [
      "Mulai: `catenext task start <id> --as <alias>` lalu kirim `catenext task brief <id>` apa adanya.",
      'Selesai: `catenext task record <id> --commit <sha> --branch <b> --verify "<cmd: output>"`.',
      'Batal atau terhambat: `catenext task reset <id>` atau `catenext task block <id> --category <c> --reason "..."`.',
    ],
    related: ["isolation", "handoff", "in_progress"],
  },
  {
    key: "todo",
    title: "TODO (Status Task)",
    category: "glossary",
    summary:
      "Status task yang sudah disetujui manusia dan siap didelegasikan jika dependensinya selesai.",
    explanation:
      "Task berstatus `TODO` telah melewati persetujuan rencana (`DRAFT -> TODO`). Jika semua task pendahulunya (`dependencies`) sudah `DONE`, task ini siap didelegasikan orchestrator.",
    steps: [
      "Lihat task siap kerja: `catenext brief` (baris `ready`).",
      "Delegasikan: `catenext task start <task_id>`, lalu kirim `catenext task brief <task_id>` ke subagent.",
    ],
    related: ["draft", "in_progress", "dependencies_pending"],
  },
  {
    key: "in_progress",
    title: "IN_PROGRESS",
    category: "glossary",
    summary: "Task sedang didelegasikan orchestrator ke subagent.",
    explanation:
      "`IN_PROGRESS` berarti orchestrator sudah menjalankan `catenext task start` dan mengirim brief ke subagent. Tidak ada lease atau batas waktu: task tetap di sini sampai orchestrator mencatat laporan (`task record`), menandai hambatan (`task block`), atau membatalkan delegasi (`task reset`).",
    steps: [
      'Laporan masuk: `catenext task record <task_id> --commit <sha> --branch <branch> --verify "..." --notes "..."`',
      'Subagent terhambat: `catenext task block <task_id> --category <c> --reason "..."`',
      "Batalkan delegasi: `catenext task reset <task_id>`",
    ],
    related: ["handoff", "blocked"],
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
      'Subagent membalas ASK; orchestrator mencatat: `catenext task block <task_id> --category <c> --reason "..."`',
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
      "Delegasikan task ke persona: `catenext task start <task_id> --as dx`",
    ],
    related: ["orchestrator", "persona_not_found"],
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
    related: ["verify_command"],
  },
  {
    key: "verify_command",
    title: "verify_command",
    category: "glossary",
    summary: "Perintah pengujian/pengecekan wajib yang dijalankan worker sebelum handoff.",
    explanation:
      "`verify_command` mendefinisikan perintah konkret (misalnya `pnpm --filter catenext test` atau tes terfokus) yang harus lulus setelah perubahan terakhir sebelum subagent mengirim REPORT.",
    steps: [
      "Subagent menjalankan `verify_command` di checkout kerjanya.",
      'Orchestrator mencatat ringkasan hasilnya pada `--verify "..."` saat `catenext task record`.',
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
      "Jika task masih `IN_PROGRESS`, catat laporan subagent dulu: `catenext task record`.",
    ],
    related: ["draft", "needs_review"],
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
    related: ["snapshot"],
  },
  {
    key: "task_locked",
    title: "task_locked",
    category: "error",
    summary: "Task sedang didelegasikan (IN_PROGRESS) sehingga tidak bisa diedit atau dibatalkan.",
    explanation:
      "Mengubah repo target atau membatalkan task yang sedang dikerjakan subagent akan merusak konsistensi hasil kerjanya.",
    steps: [
      "Catat laporan subagent (`catenext task record`) atau tandai hambatan (`catenext task block`).",
      "Jika delegasi ditinggalkan: `catenext task reset <task_id>`, lalu ulangi perubahan.",
    ],
    related: ["in_progress"],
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
    related: ["invalid_transition"],
  },
  {
    key: "dependencies_pending",
    title: "dependencies_pending",
    category: "error",
    summary:
      "Task belum bisa didelegasikan karena ada task pendahulu (`dependencies`) yang belum `DONE`.",
    explanation:
      "Task ini bergantung pada satu atau lebih task lain. Catenext menahan `task start` sampai semua dependensi berstatus `DONE` agar urutan kerja tetap aman.",
    steps: [
      "Lihat dependensi yang masih terbuka lewat `catenext board --task <task_id>`.",
      "Selesaikan dan approve task pendahulu terlebih dahulu, atau pilih task lain dari baris `ready` di `catenext brief`.",
    ],
    related: ["todo"],
  },
  {
    key: "task_not_startable",
    title: "task_not_startable",
    category: "error",
    summary:
      "Task tidak bisa didelegasikan dari status saat ini (hanya TODO atau REVISION_REQUESTED).",
    explanation:
      "`task start` hanya menerima task berstatus TODO atau REVISION_REQUESTED. DRAFT perlu approval rencana dulu; IN_PROGRESS sudah didelegasikan; NEEDS_REVIEW/DONE menunggu atau sudah melewati review.",
    steps: [
      "Cek status lewat `catenext board --task <task_id>`.",
      "DRAFT: presentasikan kartu approval ke manusia. IN_PROGRESS: tunggu REPORT, atau `catenext task reset <task_id>` bila delegasi batal.",
    ],
    related: ["delegation", "todo", "draft"],
  },
  {
    key: "task_stale",
    title: "task_stale",
    category: "error",
    summary: "Task ditandai stale karena dependensinya berubah; tinjau ulang sebelum delegasi.",
    explanation:
      "Saat task pendahulu direvisi atau dibatalkan, task turunan bisa ditandai stale agar instruksinya tidak dikerjakan dengan asumsi lama.",
    steps: [
      "Baca handoff dependensi terbaru di `catenext task brief <task_id>`.",
      "Perbarui instruksi atau scope lewat `catenext task update`, lalu delegasikan lagi.",
    ],
    related: ["delegation", "dependencies_pending"],
  },
  {
    key: "epic_has_active_lease",
    title: "epic_has_active_lease",
    category: "error",
    aliases: ["live_leases", "epic_has_active_delegation"],
    summary:
      "Epic masih punya task yang sedang didelegasikan (IN_PROGRESS), jadi belum bisa diarsipkan.",
    explanation:
      "Pengarsipan menolak epic dengan delegasi aktif supaya REPORT subagent yang masih berjalan tidak hilang. Nama kode dipertahankan untuk kompatibilitas.",
    steps: [
      "Catat REPORT lewat `catenext task record`, atau `catenext task block` / `catenext task reset`.",
      "Ulangi pengarsipan setelah tidak ada task IN_PROGRESS.",
    ],
    related: ["delegation", "in_progress"],
  },
  {
    key: "epic_has_run",
    title: "epic_has_run",
    category: "error",
    summary: "Epic punya riwayat epic run lama sehingga tidak bisa dihapus.",
    explanation:
      "Data `epic run` dari versi lama masih tersimpan dan direferensikan epic ini. Penghapusan ditolak agar riwayat tidak rusak.",
    steps: ["Arsipkan epic (`catenext epic archive <epic_id>`) alih-alih menghapusnya."],
    related: ["epic"],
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
      "Tunggu laporan subagent, lalu catat dengan `catenext task record`.",
    ],
    related: ["needs_review", "handoff"],
  },

  // --- Lease & Concurrency ---
  {
    key: "invalid_config",
    title: "invalid_config",
    category: "error",
    summary: "Konfigurasi `.catenext/config.yaml` tidak lolos validasi skema.",
    explanation:
      "Satu atau lebih field pada `.catenext/config.yaml` (misalnya blok `mcp` atau `approval`) memiliki nilai, tipe, atau nama properti yang tidak dikenali oleh `CatenextConfigSchema`.",
    steps: [
      "Periksa pesan validasi untuk melihat path field yang salah dan nilai yang diperbolehkan.",
      "Gunakan `catenext ui` (tab Pengaturan & Health) untuk pratinjau diff atau `catenext doctor` untuk mendiagnosis masalah konfigurasi.",
    ],
    related: ["invalid_state_file", "isolation"],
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
    related: ["invalid_state_file"],
  },

  // --- Worktree, Git & Isolation ---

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
    related: ["epic_empty"],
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
    related: ["persona"],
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
