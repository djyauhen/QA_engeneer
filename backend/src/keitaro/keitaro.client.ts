import http from 'http';
import https from 'https';
import { Readable } from 'stream';
import tls from 'tls';
import { AppConfig } from '../config';
import { MAX_DOWNLOAD_BYTES } from '../aio/aio.client';
import { ERP_MESH_ROOT_CA } from './erp-mesh-root-ca';
import { KeitaroKind } from './map';

const DOWNLOAD_TIMEOUT_MS = 60_000;

export class KeitaroError extends Error {
  readonly status: number | null;
  readonly permanent: boolean;

  constructor(message: string, status: number | null = null, permanent = false) {
    super(message);
    this.name = 'KeitaroError';
    this.status = status;
    this.permanent = permanent;
  }
}

export class KeitaroUnconfiguredError extends KeitaroError {
  constructor() {
    super('Ключ Кейтаро не задан', null, true);
    this.name = 'KeitaroUnconfiguredError';
  }
}

export abstract class KeitaroClient {
  abstract listLandings(): Promise<unknown[]>;
  abstract listOffers(): Promise<unknown[]>;
  abstract download(kind: KeitaroKind, id: number, signal?: AbortSignal): Promise<Buffer>;
  abstract fetchAsset(assetPath: string, signal?: AbortSignal): Promise<Buffer>;
  abstract fetchPage(pageUrl: string, signal?: AbortSignal): Promise<string>;
}

export class DisabledKeitaroClient extends KeitaroClient {
  listLandings(): Promise<unknown[]> {
    return Promise.reject(new KeitaroUnconfiguredError());
  }

  listOffers(): Promise<unknown[]> {
    return Promise.reject(new KeitaroUnconfiguredError());
  }

  download(): Promise<Buffer> {
    return Promise.reject(new KeitaroUnconfiguredError());
  }

  fetchAsset(): Promise<Buffer> {
    return Promise.reject(new KeitaroUnconfiguredError());
  }

  fetchPage(): Promise<string> {
    return Promise.reject(new KeitaroUnconfiguredError());
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const REDIRECT_LIMIT = 5;

export function createKeitaroFetch(extraCa: string[]): FetchLike {
  const secureAgent = new https.Agent({ ca: [...tls.rootCertificates, ...extraCa], keepAlive: true });
  const plainAgent = new http.Agent({ keepAlive: true });
  return (url, init) => tlsFetch(url, init, { secureAgent, plainAgent }, 0);
}

export class HttpKeitaroClient extends KeitaroClient {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly config: AppConfig,
    fetchImpl?: FetchLike,
  ) {
    super();
    if (!config.ktApiKey) throw new KeitaroUnconfiguredError();
    this.fetchImpl = fetchImpl ?? createKeitaroFetch([ERP_MESH_ROOT_CA]);
  }

  listLandings(): Promise<unknown[]> {
    return this.getJson('/landing_pages');
  }

  listOffers(): Promise<unknown[]> {
    return this.getJson('/offers');
  }

  download(kind: KeitaroKind, id: number, signal?: AbortSignal): Promise<Buffer> {
    const root = kind === 'landing' ? 'landing_pages' : 'offers';
    return this.readBytes(`${this.config.ktBaseUrl}/admin_api/v1/${root}/${id}/download`, true, signal);
  }

  async fetchAsset(assetPath: string, signal?: AbortSignal): Promise<Buffer> {
    if (!isTrackerAssetPath(assetPath)) {
      throw new KeitaroError('Адрес ассета Кейтаро отклонён', null, true);
    }
    return this.readBytes(`${this.config.ktBaseUrl}${assetPath}`, false, signal);
  }

  async fetchPage(pageUrl: string, signal?: AbortSignal): Promise<string> {
    const bytes = await this.readPublicPage(pageUrl, signal);
    return bytes.toString('utf8');
  }

  private async getJson(pathname: string): Promise<unknown[]> {
    const response = await this.request(`${this.config.ktBaseUrl}/admin_api/v1${pathname}`, {
      method: 'GET',
      headers: this.headers(),
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw httpError(response.status);
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new KeitaroError('Кейтаро вернул не список', response.status, true);
    return body;
  }

  private async readBytes(url: string, withKey: boolean, signal?: AbortSignal): Promise<Buffer> {
    assertAllowedUrl(url, this.config.ktBaseUrl, withKey);
    const response = await this.request(url, {
      method: 'GET',
      headers: withKey ? this.headers() : { Accept: '*/*' },
      redirect: 'follow',
      signal: signal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw httpError(response.status);
    return readLimited(response);
  }

  private async readPublicPage(pageUrl: string, signal?: AbortSignal): Promise<Buffer> {
    const start = publicPageUrl(pageUrl);
    if (!start) throw new KeitaroError('Адрес страницы отклонён', null, true);
    let current: string = start;
    for (let hop = 0; hop < 5; hop += 1) {
      const response = await this.request(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'text/html, */*' },
        signal: signal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (response.status >= 300 && response.status < 400) {
        const next = response.headers.get('location');
        const resolved = next ? publicPageUrl(new URL(next, current).toString()) : null;
        if (!resolved) throw new KeitaroError('Адрес страницы отклонён', response.status, true);
        current = resolved;
        continue;
      }
      if (!response.ok) throw httpError(response.status);
      return readLimited(response);
    }
    throw new KeitaroError('Слишком много переадресаций', null, true);
  }

  private headers(): Record<string, string> {
    return { 'Api-Key': this.config.ktApiKey, Accept: 'application/json, application/octet-stream, */*' };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      throw transportError(error);
    }
  }
}

function transportError(error: unknown): KeitaroError {
  if (error instanceof KeitaroError) return error;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new KeitaroError('Кейтаро не ответил вовремя', null, false);
  }
  const code = readCauseCode(error);
  if (
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'CERT_HAS_EXPIRED'
  ) {
    return new KeitaroError('Сертификат Кейтаро не доверенный', null, true);
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new KeitaroError('Имя Кейтаро не резолвится', null, true);
  }
  return new KeitaroError('Сбой соединения с Кейтаро', null, false);
}

function readCauseCode(error: unknown): string {
  const direct = errorCode(error);
  if (direct) return direct;
  if (!error || typeof error !== 'object' || !('cause' in error)) return '';
  return errorCode((error as { cause?: unknown }).cause);
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function tlsFetch(
  url: string,
  init: RequestInit | undefined,
  agents: { secureAgent: https.Agent; plainAgent: http.Agent },
  hops: number,
): Promise<Response> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Promise.reject(new KeitaroError('Адрес Кейтаро отклонён', null, true));
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return Promise.reject(new KeitaroError('Адрес Кейтаро отклонён', null, true));
  }
  const secure = target.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (secure ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: init?.method ?? 'GET',
        headers: headerRecord(init?.headers),
        agent: secure ? agents.secureAgent : agents.plainAgent,
        signal: init?.signal ?? undefined,
      },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        const redirect = init?.redirect ?? 'follow';
        const location = headerValue(incoming.headers.location);
        if (redirect === 'follow' && status >= 300 && status < 400 && location) {
          incoming.resume();
          if (hops >= REDIRECT_LIMIT) {
            reject(new KeitaroError('Слишком много переадресаций', status, true));
            return;
          }
          let next: URL;
          try {
            next = new URL(location, target);
          } catch {
            reject(new KeitaroError('Адрес Кейтаро отклонён', status, true));
            return;
          }
          const headers = headerRecord(init?.headers);
          if (next.origin !== target.origin) {
            for (const key of Object.keys(headers)) {
              if (key.toLowerCase() === 'api-key') delete headers[key];
            }
          }
          resolve(tlsFetch(next.toString(), { ...init, headers }, agents, hops + 1));
          return;
        }
        const web = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(web, { status, headers: responseHeaders(incoming.headers) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const record: Record<string, string> = {};
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...headers };
}

function responseHeaders(headers: http.IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) out.append(key, item);
    } else {
      out.set(key, value);
    }
  }
  return out;
}

export function isZip(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

export function isTrackerAssetPath(assetPath: string): boolean {
  if (!assetPath.startsWith('/assets/')) return false;
  if (assetPath.includes('..') || assetPath.includes('\\') || assetPath.includes('?') || assetPath.includes('#')) return false;
  return /^\/assets\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(assetPath);
}

function assertAllowedUrl(url: string, base: string, asset: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new KeitaroError('Адрес Кейтаро отклонён', null, true);
  }
  const origin = new URL(base).origin;
  if (parsed.origin !== origin) throw new KeitaroError('Адрес Кейтаро отклонён', null, true);
  if (!asset && !parsed.pathname.startsWith('/assets/')) {
    throw new KeitaroError('Адрес ассета Кейтаро отклонён', null, true);
  }
}

function publicPageUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return null;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|169\.254\.)/.test(host)) return null;
  return parsed.toString();
}

function httpError(status: number): KeitaroError {
  const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
  return new KeitaroError(`Сбой Кейтаро: HTTP ${status}`, status, permanent);
}

async function readLimited(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) {
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_DOWNLOAD_BYTES) throw new KeitaroError('Файл Кейтаро слишком большой', null, true);
    return body;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk = Buffer.from(step.value);
    total += chunk.length;
    if (total > MAX_DOWNLOAD_BYTES) throw new KeitaroError('Файл Кейтаро слишком большой', null, true);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
