import type { z } from "zod";
import type { RoleSchema } from "./common.js";

/**
 * Template epic siap pakai untuk onboarding (Aha! Moment: 1 epic -> 3 task berdependensi).
 * Task dibuat sebagai DRAFT agar pengguna langsung mengalami langkah "Setujui rencana".
 */
export interface EpicTemplateTask {
  /** Referensi lokal untuk depends_on. */
  ref: string;
  title: string;
  prompt_instruction: string;
  role?: z.infer<typeof RoleSchema>;
  depends_on: string[];
}

export interface EpicTemplate {
  id: string;
  name: string;
  summary: string;
  epic: { title: string; description: string };
  tasks: EpicTemplateTask[];
}

export const EPIC_TEMPLATES: EpicTemplate[] = [
  {
    id: "fitur-login",
    name: "Fitur login",
    summary: "Backend auth, form login, lalu tes E2E. Contoh estafet backend -> UI -> QA.",
    epic: {
      title: "Fitur login email + password",
      description:
        "Pengguna bisa mendaftar, login, dan logout dengan email + password.\n\nSelesai bila: password di-hash, sesi bertahan setelah reload, pesan error jelas, dan alur utama punya tes.",
    },
    tasks: [
      {
        ref: "api",
        title: "Skema user & endpoint auth",
        role: "backend",
        depends_on: [],
        prompt_instruction:
          "Buat tabel/model user (email unik, hash password) dan endpoint daftar, login, logout, serta 'me'. Pakai library hashing standar di stack ini. Tulis tes unit untuk validasi input dan password salah. Di handoff, catat path route, bentuk respons, dan cara sesi disimpan (cookie/token).",
      },
      {
        ref: "ui",
        title: "Form login & state sesi di UI",
        role: "ui",
        depends_on: ["api"],
        prompt_instruction:
          "Baca handoff task backend untuk path & bentuk respons. Buat halaman daftar dan login, tampilkan error dari API, simpan state sesi, dan arahkan pengguna yang belum login ke halaman login. Jangan mengubah kontrak API; bila perlu perubahan, laporkan lewat report_blocker.",
      },
      {
        ref: "e2e",
        title: "Tes E2E alur login",
        role: "testing",
        depends_on: ["api", "ui"],
        prompt_instruction:
          "Tulis tes end-to-end: daftar -> logout -> login -> reload tetap login -> password salah menampilkan error. Gunakan runner tes yang sudah ada di repo bila ada. Di handoff, tulis perintah persis untuk menjalankan tes ini.",
      },
    ],
  },
  {
    id: "crud-api",
    name: "Resource CRUD + dokumentasi",
    summary: "Model & migrasi, endpoint CRUD dengan validasi, lalu dokumentasi & tes integrasi.",
    epic: {
      title: "Resource CRUD baru",
      description:
        "Tambah satu resource (ganti nama 'item' sesuai kebutuhan) dengan operasi buat, baca, ubah, hapus.\n\nSelesai bila: migrasi bisa dijalankan ulang, input divalidasi, daftar mendukung paginasi, dan endpoint terdokumentasi.",
    },
    tasks: [
      {
        ref: "model",
        title: "Model & migrasi resource",
        role: "backend",
        depends_on: [],
        prompt_instruction:
          "Buat model dan migrasi untuk resource 'item' (id, nama, deskripsi, timestamps). Ikuti konvensi ORM/migrasi yang sudah ada. Di handoff, catat nama tabel, kolom, dan perintah migrasi.",
      },
      {
        ref: "endpoints",
        title: "Endpoint CRUD dengan validasi",
        role: "backend",
        depends_on: ["model"],
        prompt_instruction:
          "Buat endpoint list (paginasi cursor), detail, create, update, delete untuk 'item' dengan validasi input dan kode status yang tepat (400/404/409). Tambahkan tes unit untuk validasi.",
      },
      {
        ref: "docs",
        title: "Dokumentasi & tes integrasi",
        role: "testing",
        depends_on: ["endpoints"],
        prompt_instruction:
          "Dokumentasikan setiap endpoint (contoh request/response) di README atau file docs yang ada, dan tulis tes integrasi untuk alur buat -> ubah -> hapus. Simpan konvensi penting sebagai skill repo lewat save_repo_skill.",
      },
    ],
  },
  {
    id: "rbac-permission",
    name: "Sistem permission & role (RBAC)",
    summary: "Skema role/permission, guard otorisasi di API, lalu UI manajemen akses.",
    epic: {
      title: "Role & permission access control",
      description:
        "Tambahkan kontrol akses berbasis role dan permission pada resource utama.\n\nSelesai bila: permission terdefinisi jelas, endpoint terlindungi guard (403 untuk non-authorized), dan ada tes akses positif/negatif.",
    },
    tasks: [
      {
        ref: "schema",
        title: "Skema role, permission & seeding",
        role: "backend",
        depends_on: [],
        prompt_instruction:
          "Buat skema/konstanta role dan permission serta mekanisme seeding/default mapping. Pastikan migrasi dan seeder idempoten. Catat daftar permission dan role di handoff.",
      },
      {
        ref: "guard",
        title: "Middleware guard & tes otorisasi API",
        role: "backend",
        depends_on: ["schema"],
        prompt_instruction:
          "Pasang middleware/guard otorisasi pada endpoint target untuk memeriksa permission user. Kembalikan 401/403 yang konsisten dan tulis tes untuk skenario authorized maupun unauthorized.",
      },
      {
        ref: "ui",
        title: "UI manajemen role & guard akses",
        role: "ui",
        depends_on: ["guard"],
        prompt_instruction:
          "Tambahkan tampilan pengaturan role/permission atau sembunyikan aksi yang tidak diizinkan berdasarkan permission user dari API. Pastikan state error 403 ditangani rapi.",
      },
    ],
  },
  {
    id: "halaman-fitur",
    name: "Halaman fitur baru end-to-end",
    summary: "Endpoint data di backend, komponen halaman + state di UI, dan tes integrasi.",
    epic: {
      title: "Halaman fitur baru",
      description:
        "Bangun satu halaman fitur lengkap dari endpoint data hingga komponen UI dan tes.\n\nSelesai bila: data tampil dengan loading/empty/error state, aksi utama berfungsi, dan alur halaman teruji.",
    },
    tasks: [
      {
        ref: "api",
        title: "Endpoint data & kontrak respons halaman",
        role: "backend",
        depends_on: [],
        prompt_instruction:
          "Siapkan endpoint API yang dibutuhkan halaman (query filter/paginasi dan mutasi utama). Validasi input, pastikan status kode tepat, dan catat kontrak request/response di handoff.",
      },
      {
        ref: "page",
        title: "Komponen halaman, state & navigasi",
        role: "ui",
        depends_on: ["api"],
        prompt_instruction:
          "Implementasikan komponen halaman sesuai kontrak API backend. Tangani loading, empty, dan error state, serta hubungkan route/navigasi. Gunakan komponen desain sistem yang sudah ada.",
      },
      {
        ref: "test",
        title: "Tes komponen & integrasi alur halaman",
        role: "testing",
        depends_on: ["api", "page"],
        prompt_instruction:
          "Tulis tes untuk render halaman, loading/error state, dan interaksi utama pengguna (submit/filter/navigasi). Catat perintah verifikasi di handoff.",
      },
    ],
  },
  {
    id: "migrasi-skema",
    name: "Migrasi skema & backfill data",
    summary:
      "Migration database aman, penyesuaian query/service + backfill, dan verifikasi rollback.",
    epic: {
      title: "Migrasi skema database & backfill",
      description:
        "Ubah skema database secara aman tanpa merusak data eksisting.\n\nSelesai bila: migration forward & rollback berjalan bersih, script backfill idempoten, dan query/service terkait sudah diperbarui serta teruji.",
    },
    tasks: [
      {
        ref: "migration",
        title: "File migration & skema baru",
        role: "backend",
        depends_on: [],
        prompt_instruction:
          "Buat file migration untuk perubahan skema (tabel/kolom/indeks/constraint) mengikuti konvensi repo. Pastikan up dan down/rollback aman. Catat nama tabel/kolom baru di handoff.",
      },
      {
        ref: "backfill",
        title: "Backfill data & penyesuaian service",
        role: "backend",
        depends_on: ["migration"],
        prompt_instruction:
          "Perbarui model, query, dan service agar kompatibel dengan skema baru, dan buat script backfill yang idempoten untuk data lama. Tambahkan tes unit untuk mapping/validasi baru.",
      },
      {
        ref: "verify",
        title: "Tes migrasi, idempotensi & rollback",
        role: "testing",
        depends_on: ["backfill"],
        prompt_instruction:
          "Verifikasi migration pada database bersih maupun berisi data dummy, uji idempotensi backfill, dan pastikan suite tes penuh lulus tanpa regresi.",
      },
    ],
  },
];

export function findEpicTemplate(id: string): EpicTemplate | undefined {
  return EPIC_TEMPLATES.find((t) => t.id === id);
}

// ---------------------------------------------------------------------------
// Routine task templates (stack-aware)
// ---------------------------------------------------------------------------

export interface TaskTemplateProfile {
  prompt_instruction: string;
  scope_files: string[];
  verify_command: string;
}

export interface TaskTemplate {
  id: string;
  aliases?: string[];
  name: string;
  summary: string;
  default_title: string;
  role: z.infer<typeof RoleSchema>;
  profiles: Record<string, TaskTemplateProfile> & {
    generic: TaskTemplateProfile;
  };
}

export interface ResolveTaskTemplateContext {
  stack?: readonly string[];
  commands?: {
    test?: readonly string[];
    test_scoped?: readonly string[];
    build?: readonly string[];
    lint?: readonly string[];
  };
  title?: string;
}

export interface ResolvedTaskTemplate {
  template_id: string;
  stack_key: string;
  ref: string;
  title: string;
  prompt_instruction: string;
  scope_files: string[];
  verify_command: string;
  role: z.infer<typeof RoleSchema>;
}

export const TASK_TEMPLATES: TaskTemplate[] = [
  {
    id: "migration",
    aliases: ["new-migration", "migrasi-baru"],
    name: "Migration baru",
    summary: "Buat file migration database + penyesuaian skema/model dan tes migrasi.",
    default_title: "Tambah migration database baru",
    role: "backend",
    profiles: {
      prisma: {
        prompt_instruction:
          "Perbarui schema.prisma untuk perubahan tabel/kolom/indeks, buat migration baru lewat Prisma Migrate, dan periksa SQL yang dihasilkan. Pastikan migration aman untuk data eksisting dan tambahkan tes untuk model/query baru.",
        scope_files: ["prisma/schema.prisma", "prisma/migrations/"],
        verify_command: "npm test",
      },
      drizzle: {
        prompt_instruction:
          "Perbarui definisi skema Drizzle, generate file migration SQL baru, dan verifikasi indeks/foreign key. Tambahkan tes integrasi atau unit untuk query skema baru.",
        scope_files: ["src/db/schema.ts", "drizzle/"],
        verify_command: "npm test",
      },
      laravel: {
        prompt_instruction:
          "Buat migration Laravel baru (up dan down lengkap), perbarui Model ($fillable/$casts/relasi) bila perlu, dan tulis feature test untuk memastikan migrasi dan model berjalan bersih.",
        scope_files: ["database/migrations/", "app/Models/", "tests/Feature/"],
        verify_command: "php artisan test",
      },
      go: {
        prompt_instruction:
          "Buat file migration up/down SQL baru sesuai runner migrasi repo, perbarui struct/repository terkait, dan tambahkan tes database untuk memverifikasi skema & query baru.",
        scope_files: ["migrations/", "internal/db/", "internal/repository/"],
        verify_command: "go test ./...",
      },
      python: {
        prompt_instruction:
          "Buat revisi migration baru (mis. Alembic/Django) beserta upgrade & downgrade yang bersih, perbarui definisi model, dan tambahkan tes untuk skema baru.",
        scope_files: ["alembic/versions/", "app/models/", "tests/"],
        verify_command: "pytest",
      },
      rust: {
        prompt_instruction:
          "Buat file migration SQL baru (up/down), perbarui struct/query database, dan tambahkan tes untuk memverifikasi migrasi serta query terkait.",
        scope_files: ["migrations/", "src/db/", "tests/"],
        verify_command: "cargo test",
      },
      node: {
        prompt_instruction:
          "Buat file migration database baru (up/down) mengikuti konvensi repo, perbarui skema/model terkait, dan tulis tes untuk memverifikasi perubahan skema.",
        scope_files: ["src/db/migrations/", "src/db/schema.ts"],
        verify_command: "npm test",
      },
      generic: {
        prompt_instruction:
          "Buat migration database baru (up dan rollback/down) mengikuti konvensi repo, perbarui definisi model/skema terkait, dan tambahkan tes verifikasi.",
        scope_files: ["migrations/", "src/db/", "tests/"],
        verify_command: "npm test",
      },
    },
  },
  {
    id: "crud-endpoint",
    aliases: ["crud", "new-crud"],
    name: "CRUD endpoint",
    summary: "Tambah endpoint list, detail, create, update, delete beserta validasi & tes.",
    default_title: "Tambah CRUD endpoint resource",
    role: "backend",
    profiles: {
      laravel: {
        prompt_instruction:
          "Daftarkan route API resource, buat Controller + FormRequest validasi + Resource serializer, tangani status kode 400/404/422, dan tulis feature test untuk alur CRUD lengkap.",
        scope_files: [
          "routes/api.php",
          "app/Http/Controllers/",
          "app/Http/Requests/",
          "tests/Feature/",
        ],
        verify_command: "php artisan test",
      },
      go: {
        prompt_instruction:
          "Buat handler, service, dan repository untuk operasi list (paginasi), get, create, update, dan delete. Validasi payload request, kembalikan status HTTP yang tepat (400/404/409), dan tulis unit/handler test.",
        scope_files: ["internal/handler/", "internal/service/", "internal/repository/"],
        verify_command: "go test ./...",
      },
      python: {
        prompt_instruction:
          "Buat router endpoint CRUD (list dengan paginasi, detail, create, update, delete), skema validasi input/output, dan service layer. Tambahkan tes endpoint untuk kasus sukses dan error validasi.",
        scope_files: ["app/routers/", "app/schemas/", "app/services/", "tests/"],
        verify_command: "pytest",
      },
      rust: {
        prompt_instruction:
          "Tambahkan route dan handler CRUD (list, detail, create, update, delete) dengan validasi payload dan error mapping HTTP yang jelas. Sertakan tes integrasi/unit.",
        scope_files: ["src/routes/", "src/handlers/", "src/models/", "tests/"],
        verify_command: "cargo test",
      },
      nextjs: {
        prompt_instruction:
          "Buat Route Handler Next.js (GET/POST/PATCH/DELETE) dengan validasi skema input, error response terstruktur (400/404), dan tes unit untuk handler serta validasi.",
        scope_files: ["app/api/", "src/lib/", "src/types/"],
        verify_command: "npm test",
      },
      nestjs: {
        prompt_instruction:
          "Buat Controller, Service, dan DTO validasi untuk endpoint CRUD (list, detail, create, update, delete). Pastikan status kode tepat dan tambahkan spec unit test.",
        scope_files: ["src/modules/", "src/dto/", "src/controllers/"],
        verify_command: "npm test",
      },
      node: {
        prompt_instruction:
          "Buat route, controller/handler, dan service untuk operasi CRUD (list dengan paginasi, detail, create, update, delete) dengan validasi input dan status kode tepat (400/404/409). Tambahkan tes unit.",
        scope_files: ["src/routes/", "src/controllers/", "src/services/"],
        verify_command: "npm test",
      },
      generic: {
        prompt_instruction:
          "Implementasikan endpoint CRUD (list, detail, create, update, delete) dengan validasi input, paginasi daftar, dan kode status HTTP yang tepat. Tambahkan tes unit dan integrasi.",
        scope_files: ["src/routes/", "src/handlers/", "tests/"],
        verify_command: "npm test",
      },
    },
  },
  {
    id: "permission",
    aliases: ["new-permission", "permission-baru"],
    name: "Permission baru",
    summary: "Tambah definisi permission, guard/middleware otorisasi, dan tes akses.",
    default_title: "Tambah permission & guard akses baru",
    role: "backend",
    profiles: {
      laravel: {
        prompt_instruction:
          "Definisikan permission baru di Policy/Gate dan seeder, pasang middleware otorisasi pada route terkait, dan tulis feature test untuk role yang diizinkan vs ditolak (403).",
        scope_files: [
          "app/Policies/",
          "app/Http/Middleware/",
          "database/seeders/",
          "tests/Feature/",
        ],
        verify_command: "php artisan test",
      },
      go: {
        prompt_instruction:
          "Tambahkan konstanta permission baru, perbarui middleware/policy checker untuk memvalidasi klaim/role user, terapkan pada route target, dan tulis tes untuk akses valid maupun 403 Forbidden.",
        scope_files: ["internal/auth/", "internal/middleware/", "internal/handler/"],
        verify_command: "go test ./...",
      },
      python: {
        prompt_instruction:
          "Tambahkan definisi permission baru dan dependency/decorator otorisasi pada endpoint target. Pastikan response 401/403 konsisten dan tulis tes akses positif serta negatif.",
        scope_files: ["app/auth/", "app/dependencies/", "tests/"],
        verify_command: "pytest",
      },
      rust: {
        prompt_instruction:
          "Tambahkan permission baru di modul auth, perbarui extractor/middleware guard untuk memeriksa permission, pasang di route target, dan tulis tes akses diizinkan vs ditolak.",
        scope_files: ["src/auth/", "src/middleware/", "tests/"],
        verify_command: "cargo test",
      },
      nextjs: {
        prompt_instruction:
          "Tambahkan definisi permission baru dan helper/guard otorisasi untuk Route Handler atau Server Action, pastikan mengembalikan 401/403 saat tidak berhak, dan tambahkan tes unit.",
        scope_files: ["src/lib/auth.ts", "src/middleware.ts", "app/api/"],
        verify_command: "npm test",
      },
      nestjs: {
        prompt_instruction:
          "Tambahkan permission baru, decorator/metadata role-permission, dan Guard NestJS pada controller/endpoint target. Tulis unit test untuk guard (allow/deny).",
        scope_files: ["src/auth/guards/", "src/auth/decorators/", "src/auth/"],
        verify_command: "npm test",
      },
      node: {
        prompt_instruction:
          "Tambahkan definisi permission baru dan middleware guard otorisasi pada route target. Kembalikan 401/403 yang konsisten dan tulis tes untuk skenario authorized serta unauthorized.",
        scope_files: ["src/auth/permissions.ts", "src/middleware/auth.ts", "src/routes/"],
        verify_command: "npm test",
      },
      generic: {
        prompt_instruction:
          "Definisikan permission baru, pasang guard/middleware otorisasi pada endpoint/aksi terkait, dan tulis tes untuk kasus diizinkan dan ditolak (403).",
        scope_files: ["src/auth/", "src/middleware/", "tests/"],
        verify_command: "npm test",
      },
    },
  },
  {
    id: "page-component",
    aliases: ["komponen-halaman", "component"],
    name: "Komponen halaman",
    summary: "Buat komponen halaman UI dengan loading/error state, integrasi data, dan tes.",
    default_title: "Tambah komponen halaman baru",
    role: "ui",
    profiles: {
      nextjs: {
        prompt_instruction:
          "Buat komponen halaman di App Router beserta sub-komponen UI, tangani loading/empty/error state, sambungkan ke data/API, dan tulis tes komponen untuk render serta interaksi utama.",
        scope_files: ["app/", "src/components/", "src/lib/"],
        verify_command: "npm test",
      },
      react: {
        prompt_instruction:
          "Buat komponen halaman React dan komponen pendukung, tangani loading/empty/error state serta navigasi/form, dan tambahkan tes komponen untuk state utama.",
        scope_files: ["src/pages/", "src/components/", "src/hooks/"],
        verify_command: "npm test",
      },
      vue: {
        prompt_instruction:
          "Buat komponen halaman Vue dan composable/helper terkait, tangani loading/empty/error state, daftarkan route bila perlu, dan tulis tes komponen.",
        scope_files: ["src/pages/", "src/components/", "src/composables/"],
        verify_command: "npm test",
      },
      svelte: {
        prompt_instruction:
          "Buat halaman SvelteKit/Svelte beserta komponen pendukung, tangani loading/error state dan form/aksi utama, dan tambahkan tes komponen.",
        scope_files: ["src/routes/", "src/lib/components/"],
        verify_command: "npm test",
      },
      laravel: {
        prompt_instruction:
          "Buat view/komponen halaman (Blade/Inertia/Livewire sesuai konvensi repo), daftarkan route web bila perlu, tangani validation/empty state, dan tulis feature/UI test.",
        scope_files: ["resources/views/", "resources/js/components/", "routes/web.php"],
        verify_command: "php artisan test",
      },
      android: {
        prompt_instruction:
          "Buat screen/komponen UI (Compose/Fragment sesuai konvensi repo) beserta ViewModel state (loading, content, error) dan tulis UI/unit test untuk state screen.",
        scope_files: ["app/src/main/java/", "app/src/main/res/"],
        verify_command: "./gradlew test",
      },
      node: {
        prompt_instruction:
          "Buat komponen halaman dan sub-komponen UI, tangani loading/empty/error state serta interaksi utama, dan tulis tes komponen.",
        scope_files: ["src/pages/", "src/components/"],
        verify_command: "npm test",
      },
      generic: {
        prompt_instruction:
          "Buat komponen halaman baru dengan loading, empty, dan error state yang jelas, hubungkan ke sumber data/route, dan tambahkan tes render serta interaksi.",
        scope_files: ["src/pages/", "src/components/", "tests/"],
        verify_command: "npm test",
      },
    },
  },
];

const STACK_PRIORITY_BY_TEMPLATE: Record<string, readonly string[]> = {
  migration: ["prisma", "drizzle", "laravel", "php", "go", "python", "rust", "node", "typescript"],
  "crud-endpoint": [
    "laravel",
    "php",
    "go",
    "python",
    "rust",
    "nextjs",
    "nestjs",
    "hono",
    "express",
    "node",
    "typescript",
  ],
  permission: [
    "laravel",
    "php",
    "go",
    "python",
    "rust",
    "nextjs",
    "nestjs",
    "hono",
    "express",
    "node",
    "typescript",
  ],
  "page-component": [
    "nextjs",
    "react",
    "vue",
    "svelte",
    "laravel",
    "php",
    "android",
    "node",
    "typescript",
  ],
};

function normalizeStackProfileKey(raw: string): string {
  if (raw === "php") return "laravel";
  if (raw === "typescript" || raw === "hono" || raw === "express") return "node";
  return raw;
}

export function findTaskTemplate(idOrAlias: string): TaskTemplate | undefined {
  const key = idOrAlias.trim().toLowerCase();
  return TASK_TEMPLATES.find((t) => t.id === key || t.aliases?.includes(key));
}

export function resolveTaskTemplate(
  idOrAlias: string,
  context: ResolveTaskTemplateContext = {},
): ResolvedTaskTemplate | undefined {
  const tpl = findTaskTemplate(idOrAlias);
  if (!tpl) return undefined;

  const stackSet = new Set(
    (context.stack ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  const candidates = STACK_PRIORITY_BY_TEMPLATE[tpl.id] ?? [];
  let stackKey = "generic";
  for (const candidate of candidates) {
    if (stackSet.has(candidate)) {
      const normalized = normalizeStackProfileKey(candidate);
      if (tpl.profiles[normalized]) {
        stackKey = normalized;
        break;
      }
    }
  }

  const profile = tpl.profiles[stackKey] ?? tpl.profiles.generic;
  const configuredVerify =
    context.commands?.test_scoped?.join(" ").trim() ||
    context.commands?.test?.join(" ").trim() ||
    context.commands?.build?.join(" ").trim() ||
    "";
  const verifyCommand = (configuredVerify || profile.verify_command).slice(0, 300);

  return {
    template_id: tpl.id,
    stack_key: stackKey,
    ref: tpl.id,
    title: context.title?.trim() || tpl.default_title,
    prompt_instruction: profile.prompt_instruction,
    scope_files: [...profile.scope_files],
    verify_command: verifyCommand,
    role: tpl.role,
  };
}
