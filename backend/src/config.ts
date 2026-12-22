import { Role } from './roles';
import { configuredStandFormHtml } from './stand/form-html';

/** NanoGPT OpenAI-compatible root. No trailing slash and no /chat/completions. Not read from env. */
export const NANO_GPT_BASE_URL = 'https://api.nano-gpt.com/api/v1';
/** NanoGPT model id for Qwen. Not read from env. */
export const NANO_GPT_QWEN_MODEL = 'qwen/qwen4-max:thinking';
/** NanoGPT model id for Grok. Not read from env. */
export const NANO_GPT_GROK_MODEL = 'x-ai/grok-4.7';

export interface AppConfig {
  storage: 'neon' | 'memory';
  databaseUrl: string;
  aioToken: string;
  aioBaseUrl: string;
  aioStorageHosts: string[];
  /** AIO campaign used only to mint a Landing Preview Link. Empty skips the call. */
  aioPreviewCampaignUuid: string;
  /** AIO source used only to mint a Landing Preview Link. Empty skips the call. */
  aioPreviewSourceUuid: string;
  /** AIO domain used only to mint a Landing Preview Link. Empty skips the call. */
  aioPreviewDomainUuid: string;
  /** Sent as x-tenant-id only on the link-generator call. Empty omits the header. */
  aioTenantId: string;
  /** Keitaro Admin API key. Empty leaves the AIO flow running and refuses Keitaro checks. */
  ktApiKey: string;
  /** Tracker origin, without a trailing slash. */
  ktBaseUrl: string;
  tlLogin: string;
  tlPassword: string;
  workDir: string;
  port: number;
  publicBaseUrl: string;
  frontendOrigin: string[];
  standFormHtml: string;
  standBrandName: string;
  standCdnBase: string;
  catalogAutoRefresh: boolean;
  aioNotifyPollMs: number;
  aioNotifyPollsPerAttempt: number;
  aiMode: 'stub' | 'real';
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
  /** Reads frames. Vision-category verdicts use aiVisionModel; text verdicts stay on aiModel. */
  aiVisionModel: string;
  /** Grok Build slug for both text and frames. GROK_MODEL overrides the default grok-4.7. */
  grokModel: string;
  /** Qwen Cloud key. Empty hides the Qwen profile. Never copied from the DeepSeek key. */
  qwenApiKey: string;
  /** OpenAI-compatible root, without /chat/completions. */
  qwenBaseUrl: string;
  /** One id for text and frames. QWEN_MODEL overrides qwen3.7-plus. */
  qwenModel: string;
  /** NanoGPT key from NANO_GPT_API_KEY. Empty is valid. Never copied from DeepSeek or Qwen. */
  nanoGptApiKey: string;
  /** Hardcoded NanoGPT root. Env cannot override it. */
  nanoGptBaseUrl: string;
  /** Hardcoded NanoGPT Qwen model id. Env cannot override it. */
  nanoGptQwenModel: string;
  /** Hardcoded NanoGPT Grok model id. Env cannot override it. */
  nanoGptGrokModel: string;
  lighthouseMode: 'stub' | 'real';
  lighthouseChromePath: string;
  lighthouseNoSandbox: boolean;
  visualMode: 'stub' | 'real';
  visualChromePath: string;
  bcryptRounds: number;
  poolMax: number;
  /** HMAC key for the env team-lead password fingerprint. Not stored in sessions. */
  fingerprintKey: string;
}

export interface SessionUser {
  login: string;
  role: Role;
  source: 'environment' | 'neon';
}

export function secretList(config: AppConfig): string[] {
  return [config.aioToken, config.tlPassword, config.tlLogin, config.aiApiKey, config.qwenApiKey, config.nanoGptApiKey, config.databaseUrl, config.aioTenantId, config.fingerprintKey, config.ktApiKey].filter(
    (value) => typeof value === 'string' && value.length >= 8,
  );
}

/** False when any of the three preview UUIDs is missing. Link generation must not run. */
export function previewLinkConfigured(config: AppConfig): boolean {
  return (
    config.aioPreviewCampaignUuid.length > 0 &&
    config.aioPreviewSourceUuid.length > 0 &&
    config.aioPreviewDomainUuid.length > 0
  );
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const storage = env.STORAGE === 'memory' ? 'memory' : 'neon';
  const tlLogin = env.TL_LOGIN ?? '';
  const tlPassword = env.TL_PASSWORD ?? '';
  const aioToken = unwrapEnv(env.AIO_TOKEN);
  const databaseUrl = env.DATABASE_URL ?? '';
  if (!tlLogin || !tlPassword) {
    throw new Error('TL_LOGIN and TL_PASSWORD are required');
  }
  if (!aioToken) {
    throw new Error('AIO_TOKEN is required');
  }
  if (storage === 'neon' && !databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  const port = Number(env.PORT ?? 3000);
  const publicBaseUrl = (env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${Number.isFinite(port) ? port : 3000}`).replace(
    /\/$/,
    '',
  );
  const frontendOrigin = parseFrontendOrigin(env.FRONTEND_ORIGIN);
  if (frontendOrigin.length === 0 && !isLoopbackUrl(publicBaseUrl)) {
    throw new Error('FRONTEND_ORIGIN is required');
  }
  const fingerprintKey = unwrapEnv(env.FINGERPRINT_KEY);
  if (!fingerprintKey) {
    throw new Error('FINGERPRINT_KEY is required');
  }
  if (env.AI_MODE === 'real' && !(unwrapEnv(env.DEEPSEEK_API_KEY) || unwrapEnv(env.AI_API_KEY))) {
    throw new Error('DEEPSEEK_API_KEY is required');
  }
  const lighthouseChromePath = unwrapEnv(env.LIGHTHOUSE_CHROME_PATH);
  const visualChromePath = unwrapEnv(env.VISUAL_CHROME_PATH);
  const chromePath = unwrapEnv(env.CHROME_PATH);
  return {
    storage,
    databaseUrl,
    aioToken,
    aioBaseUrl: (unwrapEnv(env.AIO_BASE_URL) || 'https://app.aio.tech').replace(/\/$/, ''),
    aioStorageHosts: parseFrontendOrigin(env.AIO_STORAGE_HOSTS),
    aioPreviewCampaignUuid: unwrapEnv(env.AIO_PREVIEW_CAMPAIGN_UUID),
    aioPreviewSourceUuid: unwrapEnv(env.AIO_PREVIEW_SOURCE_UUID),
    aioPreviewDomainUuid: unwrapEnv(env.AIO_PREVIEW_DOMAIN_UUID),
    aioTenantId: unwrapEnv(env.AIO_TENANT_ID),
    ktApiKey: unwrapEnv(env.KT_API_KEY),
    ktBaseUrl: (unwrapEnv(env.KT_BASE_URL) || 'https://admin.keitaro.erp').replace(/\/$/, ''),
    tlLogin,
    tlPassword,
    workDir: resolveWorkDir(env),
    port: Number.isFinite(port) ? port : 3000,
    publicBaseUrl,
    frontendOrigin,
    standFormHtml: configuredStandFormHtml(env.STAND_FORM_HTML),
    standBrandName: env.STAND_BRAND_NAME ?? 'Brand',
    standCdnBase: env.STAND_CDN_BASE ?? '',
    catalogAutoRefresh: env.CATALOG_AUTO_REFRESH !== '0',
    aioNotifyPollMs: positiveInt(env.AIO_NOTIFY_POLL_MS, 2000),
    aioNotifyPollsPerAttempt: positiveInt(env.AIO_NOTIFY_POLLS_PER_ATTEMPT, 5),
    aiMode: env.AI_MODE === 'real' ? 'real' : 'stub',
    aiBaseUrl: (unwrapEnv(env.AI_BASE_URL) || 'https://api.deepseek.com').replace(/\/$/, ''),
    aiApiKey: unwrapEnv(env.DEEPSEEK_API_KEY) || unwrapEnv(env.AI_API_KEY),
    aiModel: unwrapEnv(env.AI_MODEL) || 'deepseek-v4-pro',
    aiVisionModel: unwrapEnv(env.AI_VISION_MODEL) || 'deepseek-flash',
    grokModel: unwrapEnv(env.GROK_MODEL) || 'grok-4.7',
    qwenApiKey: unwrapEnv(env.QWEN_API_KEY),
    qwenBaseUrl: (unwrapEnv(env.QWEN_API_BASE) || 'https://us-east-1.maas.qwencloudapi.com/compatible-mode/v1').replace(
      /\/$/,
      '',
    ),
    qwenModel: unwrapEnv(env.QWEN_MODEL) || 'qwen3.7-plus',
    nanoGptApiKey: unwrapEnv(env.NANO_GPT_API_KEY),
    nanoGptBaseUrl: NANO_GPT_BASE_URL,
    nanoGptQwenModel: NANO_GPT_QWEN_MODEL,
    nanoGptGrokModel: NANO_GPT_GROK_MODEL,
    lighthouseMode: env.LIGHTHOUSE_MODE === 'real' ? 'real' : 'stub',
    lighthouseChromePath: lighthouseChromePath || visualChromePath || chromePath,
    lighthouseNoSandbox: env.LIGHTHOUSE_NO_SANDBOX === '1',
    visualMode: env.VISUAL_MODE === 'real' ? 'real' : 'stub',
    visualChromePath: visualChromePath || lighthouseChromePath || chromePath,
    bcryptRounds: positiveInt(env.BCRYPT_ROUNDS, 10),
    poolMax: 10,
    fingerprintKey,
  };
}

function resolveWorkDir(env: NodeJS.ProcessEnv): string {
  return env.WORK_DIR?.trim() || './data/workdir';
}

export function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function parseFrontendOrigin(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin.length > 0);
}

function unwrapEnv(value: string | undefined): string {
  let text = (value ?? '').trim();
  if (text.length >= 2) {
    const quote = text[0];
    if ((quote === '"' || quote === "'") && text.endsWith(quote)) text = text.slice(1, -1).trim();
  }
  return text;
}

/**
 * Public TLS ends at nginx. The Node process stays on loopback.
 * QA_LISTEN_ALL=1 is only for the compose service: the published port stays on
 * 127.0.0.1, and the process must accept the Docker proxy on 0.0.0.0.
 * LISTEN_HOST cannot open every interface.
 */
export function listenHost(env: NodeJS.ProcessEnv): string {
  if (unwrapEnv(env.QA_LISTEN_ALL) === '1') return '0.0.0.0';
  const host = unwrapEnv(env.LISTEN_HOST);
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1') return '127.0.0.1';
  throw new Error('LISTEN_HOST must be 127.0.0.1');
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}
