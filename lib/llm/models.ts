/**
 * Sumber tunggal nama model 9Router.
 *
 * Override env dibaca saat model digunakan.
 *
 * Model Bull & Neutral di SYNDICATE memakai nilai hasil keputusan pemilik:
 *   MODEL_BULL    = ag/gemini-3.8-flash-high
 *   MODEL_NEUTRAL = bai/glm-5.3-flash
 */

function envModel(namaEnv: string, defaultValue: string): string {
  const nilai = process.env[namaEnv];
  return nilai && nilai.trim().length > 0 ? nilai.trim() : defaultValue;
}

/** Default yang dipakai `lib/syndicate-orchestrator.ts` (jalur debat 5-agent). */
export const SYNDICATE = {
  get MODEL_DEFAULT() {
    return envModel("NINE_ROUTER_MODEL", "bai/glm-5.3-flash");
  },
  get MODEL_BULL() {
    return envModel("MODEL_BULL", "ag/gemini-3.8-flash-high");
  },
  get MODEL_NEUTRAL() {
    return envModel("MODEL_NEUTRAL", "bai/glm-5.3-flash");
  },
  get MODEL_BEAR() {
    return envModel("MODEL_BEAR", "bai/deepseek-v4.1-flash");
  },
  get MODEL_JUDGEMENT_1() {
    return envModel("MODEL_JUDGEMENT_1", "ag/gemini-3.8-flash-high");
  },
  get MODEL_JUDGEMENT_2() {
    return envModel("MODEL_JUDGEMENT_2", "bai/qwen3.8-flash");
  },
} as const;

/**
 * Default yang dipakai `lib/agent/llm.ts` (failover model editorial).
 * Konstanta AGENT_ROUTE dan BETTING dihapus pada cleanup PLAN-D (nol importer
 * sejak route dijadikan shell planner loop).
 */
export const EDITORIAL = {
  get MODEL_DEFAULT() {
    return envModel("NINE_ROUTER_MODEL", "ag/gemini-3.8-flash");
  },
} as const;

/** Default yang dipakai `lib/stats-fetcher-agent.ts` (pemilih endpoint). */
export const STATS_FETCHER = {
  get MODEL_DISPATCHER() {
    return envModel("MODEL_FETCHER_DISPATCHER", "bai/qwen3.8-27b");
  },
} as const;

/** Default yang dipakai `lib/agent/planner.ts` (planner agent loop). */
export const PLANNER = {
  get MODEL_PLANNER() {
    return envModel("MODEL_PLANNER", "bai/mimo-v2.6-pro");
  },
} as const;

export class EnvironmentConfigurationError extends Error {}

/**
 * Kredensial wajib dari environment.
 *
 * Fallback hardcode sengaja TIDAK ada: kunci yang tertanam di kode akan tersimpan
 * permanen di riwayat git, dan kegagalan konfigurasi harus terlihat jelas daripada
 * diam-diam memakai kunci yang sudah bocor. Error menyebut nama env yang kurang.
 */
export function requireEnv(namaEnv: string): string {
  const nilai = process.env[namaEnv];
  if (!nilai || nilai.trim().length === 0) {
    throw new EnvironmentConfigurationError(
      `[Konfigurasi] Environment variable '${namaEnv}' belum diisi. ` +
        `Isi di .env.local (lihat .env.example).`
    );
  }
  return nilai.trim();
}

/** Konfigurasi bersama untuk klien SDK dan fetch langsung. */
export function getNineRouterConfig(): { baseURL: string; apiKey: string } {
  const baseURL = requireEnv("NINE_ROUTER_BASE_URL");
  const url = URL.parse(baseURL);
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new EnvironmentConfigurationError(
      "[Konfigurasi] NINE_ROUTER_BASE_URL harus berupa URL dasar HTTP atau HTTPS tanpa kredensial, query, atau fragmen."
    );
  }

  const apiKey = requireEnv("NINE_ROUTER_API_KEY");
  if (!/^[\x21-\x7E]+$/.test(apiKey)) {
    throw new EnvironmentConfigurationError(
      "[Konfigurasi] NINE_ROUTER_API_KEY harus berupa token ASCII tanpa spasi."
    );
  }

  return { baseURL: url.href.replace(/\/+$/, ""), apiKey };
}
