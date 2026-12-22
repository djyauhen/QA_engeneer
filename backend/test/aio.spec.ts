import {
  AioDownloadError,
  HttpAioClient,
  assertAioHeaders,
  buildTablesBody,
  collectCatalogRows,
  readLandingPreviewContent,
} from '../src/aio/aio.client';
import { CatalogQuery, defaultCatalogQuery } from '../src/catalog/catalog-query';
import { AppConfig, NANO_GPT_BASE_URL, NANO_GPT_GROK_MODEL, NANO_GPT_QWEN_MODEL } from '../src/config';

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    storage: 'memory',
    databaseUrl: '',
    aioToken: 'test-aio-token-value',
    aioBaseUrl: 'https://app.aio.tech',
    aioStorageHosts: ['files.aio.tech'],
    tlLogin: 'env-tl',
    tlPassword: 'env-tl-pass',
    workDir: '.',
    port: 0,
    publicBaseUrl: 'http://127.0.0.1',
    standFormHtml: '',
    standBrandName: 'Brand',
    standCdnBase: '',
    catalogAutoRefresh: false,
    frontendOrigin: [],
    aioNotifyPollMs: 1,
    aioNotifyPollsPerAttempt: 2,
    aiMode: 'stub',
    aiBaseUrl: '',
    aiApiKey: '',
    aiModel: 'deepseek-flash',
    aiVisionModel: 'deepseek-flash',
    grokModel: 'grok-4.7',
    qwenApiKey: '',
    qwenBaseUrl: 'https://us-east-1.maas.qwencloudapi.com/compatible-mode/v1',
    qwenModel: 'qwen3.7-plus',
    nanoGptApiKey: '',
    nanoGptBaseUrl: NANO_GPT_BASE_URL,
    nanoGptQwenModel: NANO_GPT_QWEN_MODEL,
    nanoGptGrokModel: NANO_GPT_GROK_MODEL,
    lighthouseMode: 'stub',
    lighthouseChromePath: '',
    lighthouseNoSandbox: false,
    visualMode: 'stub',
    visualChromePath: '',
    bcryptRounds: 4,
    poolMax: 10,
    fingerprintKey: 'test-fingerprint-key',
    aioPreviewCampaignUuid: '',
    aioPreviewSourceUuid: '',
    aioPreviewDomainUuid: '',
    aioTenantId: '',
    ktApiKey: '',
    ktBaseUrl: 'https://admin.keitaro.erp',
    ...overrides,
  };
}

describe('AIO client', () => {
  it('pages until 300 rows or the list ends, with token query and without auth headers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url).includes('tables/data')) {
        const body = JSON.parse(String(init?.body));
        const page = body.request['Funnel\\Landers'].page as number;
        const rows = page < 7 ? Array.from({ length: 50 }, (_, index) => ({ n: (page - 1) * 50 + index })) : [];
        return jsonResponse({
          'Funnel\\Landers': { response: { rows, next: page < 6, columns: ['ignore'] } },
        });
      }
      throw new Error(`unexpected ${url}?token=test-aio-token-value`);
    };
    const client = new HttpAioClient(config(), fetchImpl);
    const rows = await client.loadCatalogRows();
    expect(rows).toHaveLength(300);
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      const url = new URL(call.url);
      expect(url.searchParams.get('token')).toBe('test-aio-token-value');
      const headers = new Headers(call.init?.headers);
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('cookie')).toBeNull();
      expect(headers.get('x-tenant-id')).toBeNull();
    }
    const table = landerTable(buildTablesBody(1));
    expect(table.sort_key).toBe('_identity');
    expect(table.sort_direction).toBe('desc');
    expect(table.filters).toEqual(defaultCatalogQuery().filters);
    expect(table.dates).toEqual(defaultCatalogQuery().dates);
    expect(table.search).toBe('');
    expect(table.limit).toBe(50);
    expect(table).not.toHaveProperty('metrics');
    expect(table).not.toHaveProperty('hide_bots');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual(buildTablesBody(1));
  });

  it('puts the saved search, mode filter, and dates into the AIO body and leaves sort and limit', async () => {
    const query: CatalogQuery = {
      search: '359',
      filters: [{ key: 'mode', operator: 'in', value: ['Editor'] }],
      dates: ['2026-10-01 00:00:00', '2026-10-31 23:59:59', 'Europe/Minsk'],
    };
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse({ 'Funnel\\Landers': { response: { rows: [{ n: 1 }], next: false } } });
    };
    const client = new HttpAioClient(config(), fetchImpl);
    await client.loadCatalogRows(query);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.searchParams.get('token')).toBe('test-aio-token-value');
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get('authorization')).toBeNull();
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    expect(body).toEqual(buildTablesBody(1, query));
    expect(JSON.stringify(body)).not.toContain('test-aio-token-value');
    const table = landerTable(body);
    expect(table.search).toBe('359');
    expect(table.filters).toEqual(query.filters);
    expect(table.dates).toEqual(query.dates);
    expect(table.sort_key).toBe('_identity');
    expect(table.sort_direction).toBe('desc');
    expect(table.limit).toBe(50);
    expect(table).not.toHaveProperty('metrics');
    expect(table).not.toHaveProperty('hide_bots');
  });

  it('stops when next is false and never echoes the token from a transport error', async () => {
    const rows = await collectCatalogRows(async () => ({ rows: [{ id: 1 }], next: false }));
    expect(rows).toHaveLength(1);
    const empty = await collectCatalogRows(async () => ({ rows: [], next: true }));
    expect(empty).toHaveLength(0);
    const client = new HttpAioClient(config(), async (url) => {
      throw new Error(`network ${url}`);
    });
    await expect(client.loadCatalogRows()).rejects.toThrow('Сбой вызова AIO');
    const refused = new HttpAioClient(config(), async () => new Response('no', { status: 401 }));
    await expect(refused.requestDownload('uuid-1')).rejects.toThrow('Сбой вызова AIO: HTTP 401');
    try {
      await client.loadCatalogRows();
      throw new Error('expected failure');
    } catch (error) {
      expect(String(error)).not.toContain('test-aio-token-value');
      expect(String(error)).not.toContain('sign' + 'ature=');
    }
  });

  it('requests original and merged and does not treat the process response as a file', async () => {
    const signed = (kind: string) => `https://app.aio.tech/${kind}?${'sign' + 'ature'}=secret`;
    const fetched: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const href = String(url);
      if (href.includes('/actions/process')) {
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get('action')).toBe('Lander\\Download');
        expect(form.get('uuids[0]')).toBe('uuid-1');
        return jsonResponse({
          messages: [{ message: 'Download Requested' }],
          primary: 'uuid-1',
          uuid: 'uuid-1',
        });
      }
      if (href.includes('/notifications')) {
        return jsonResponse({
          data: {
            data: [
              {
                notification: {
                  type: 'lander.download',
                  payload: {
                    status: 'done',
                    lander_uuid: 'uuid-1',
                    files: [
                      { kind: 'merged', url: signed('merged') },
                      { kind: 'original', url: signed('original') },
                    ],
                  },
                },
              },
            ],
          },
        });
      }
      if (href.includes('/original') || href.includes('/merged')) {
        expect(init?.redirect).toBe('manual');
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBeNull();
        expect(headers.get('cookie')).toBeNull();
        expect(href).toContain('token=test-aio-token-value');
      }
      if (href.includes('/original')) {
        expect(href).not.toContain('merged');
        fetched.push('original');
        return new Response(Buffer.from('zip-original'), { status: 200 });
      }
      if (href.includes('/merged')) {
        fetched.push('merged');
        return new Response(Buffer.from('zip-merged'), { status: 200 });
      }
      return new Response('no', { status: 404 });
    };
    const client = new HttpAioClient(config(), fetchImpl);
    await client.requestDownload('uuid-1');
    const files = await client.findLanderArchives('uuid-1');
    expect(files.merged).not.toBeNull();
    const originalBytes = await files.original.read();
    const mergedBytes = await files.merged?.read();
    expect(originalBytes.toString()).toBe('zip-original');
    expect(mergedBytes?.toString()).toBe('zip-merged');
    expect(originalBytes.toString()).not.toContain('Download Requested');
    expect(mergedBytes?.toString()).not.toContain('Download Requested');
    expect(fetched).toEqual(['original', 'merged']);
    expect(JSON.stringify(files.original)).not.toContain('sign' + 'ature');
    expect(JSON.stringify(files.merged)).not.toContain('sign' + 'ature');
    expect(JSON.stringify(files)).not.toContain('sign' + 'ature');
  });

  it('leaves merged empty when the done notification has no merged url', async () => {
    const signed = (kind: string) => `https://app.aio.tech/${kind}?${'sign' + 'ature'}=secret`;
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('/notifications')) {
        return jsonResponse({
          data: {
            data: [
              {
                notification: {
                  type: 'lander.download',
                  payload: {
                    status: 'done',
                    lander_uuid: 'uuid-1',
                    files: [
                      { kind: 'merged', url: '' },
                      { kind: 'original', url: signed('original') },
                    ],
                  },
                },
              },
            ],
          },
        });
      }
      if (href.includes('/original')) return new Response(Buffer.from('zip-bytes'), { status: 200 });
      return new Response('no', { status: 404 });
    };
    const client = new HttpAioClient(config(), fetchImpl);
    const files = await client.findLanderArchives('uuid-1');
    expect(files.merged).toBeNull();
    expect((await files.original.read()).toString()).toBe('zip-bytes');
    expect(calls.some((href) => href.includes('/merged'))).toBe(false);
    expect(JSON.stringify(files)).not.toContain('sign' + 'ature');
  });

  it('fetches a signed storage url unchanged and keeps a failed status without the url', async () => {
    const fileUrl =
      'https://app.aio.tech/api/v1/storage/download?disk=digitalocean&expires=1791996754&key=production%2Fexports%2Ffile.zip&ngsw-bypass=true&' +
      'sign' +
      'ature=abc';
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('/notifications')) {
        return jsonResponse({
          data: {
            data: [
              {
                notification: {
                  type: 'lander.download',
                  payload: {
                    status: 'done',
                    lander_uuid: 'uuid-1',
                    files: [{ kind: 'original', url: fileUrl }],
                  },
                },
              },
            ],
          },
        });
      }
      expect(href).toBe(fileUrl);
      expect(href).not.toContain('token=');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('cookie')).toBeNull();
      return new Response('no', { status: 403 });
    };
    const client = new HttpAioClient(config(), fetchImpl);
    const file = await client.findOriginal('uuid-1');
    await expect(file.read()).rejects.toBeInstanceOf(AioDownloadError);
    try {
      await file.read();
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ status: 403, permanent: true });
      const text = String(error);
      expect(text).toContain('HTTP 403');
      expect(text).not.toContain('test-aio-token-value');
      expect(text).not.toContain('sign' + 'ature');
      expect(text).not.toContain('storage/download');
      expect(text).not.toContain('%2F');
    }
    expect(calls.filter((href) => href === fileUrl)).toHaveLength(2);
  });

  it('does not attach the token or follow a foreign download url', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('/notifications')) {
        return jsonResponse({
          data: {
            data: [
              {
                notification: {
                  type: 'lander.download',
                  payload: {
                    status: 'done',
                    lander_uuid: 'uuid-1',
                    files: [{ kind: 'original', url: 'https://evil.test/land.zip' }],
                  },
                },
              },
            ],
          },
        });
      }
      return new Response('should-not-download', { status: 200 });
    };
    const client = new HttpAioClient(config(), fetchImpl);
    const file = await client.findOriginal('uuid-1');
    await expect(file.read()).rejects.toMatchObject({ permanent: true });
    expect(calls.some((href) => href.includes('evil.test'))).toBe(false);
    expect(calls.some((href) => href.includes('token=test-aio-token-value') && href.includes('evil.test'))).toBe(false);
  });

  it('allows x-tenant-id only when the link-generator call asks for it', () => {
    expect(() => assertAioHeaders({ 'x-tenant-id': 'tenant-1' })).toThrow('Сбой вызова AIO');
    expect(() => assertAioHeaders({ 'x-tenant-id': 'tenant-1' }, { allowTenant: true })).not.toThrow();
    expect(() => assertAioHeaders({ 'x-tenant-id': 'tenant-1', authorization: 'Bearer x' }, { allowTenant: true })).toThrow(
      'Сбой вызова AIO',
    );
    expect(() => assertAioHeaders({ 'x-tenant-id': 'tenant-1', cookie: 'sid=1' }, { allowTenant: true })).toThrow(
      'Сбой вызова AIO',
    );
  });

  it('requests a landing preview link for the card uuid and returns that content', async () => {
    const content = 'https://preview-track.invalid/?options=new-session&lp=card-1&launcher=L&suuid=S&cuuid=C';
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/tables/data')) {
        return jsonResponse({ 'Funnel\\Landers': { response: { rows: [{ n: 1 }], next: false } } });
      }
      return jsonResponse([
        { title: 'Other', content: 'https://decoy.invalid/no', content_short: 'https://short.invalid/decoy' },
        {
          title: 'Landing Preview Link',
          description: 'Use for quick previews',
          content,
          content_short: 'https://short.invalid/obfuscated',
          content_slug: 'slug-value',
          reverse: false,
          uuid: 'row-uuid',
        },
      ]);
    };
    const client = new HttpAioClient(
      config({
        aioPreviewCampaignUuid: 'camp-uuid',
        aioPreviewSourceUuid: 'source-uuid',
        aioPreviewDomainUuid: 'domain-uuid',
        aioTenantId: 'tenant-header-value',
      }),
      fetchImpl,
    );
    await client.loadCatalogRows();
    const link = await client.landingPreviewLink('card-1');
    expect(link).toBe(content);
    expect(link).not.toContain('short.invalid');
    expect(link).not.toContain('slug-value');
    const catalog = calls.find((call) => call.url.includes('/tables/data'));
    const preview = calls.find((call) => call.url.includes('/link-generator/data'));
    expect(catalog).toBeTruthy();
    expect(preview).toBeTruthy();
    const catalogHeaders = new Headers(catalog?.init?.headers);
    expect(catalogHeaders.get('x-tenant-id')).toBeNull();
    expect(catalogHeaders.get('authorization')).toBeNull();
    expect(catalogHeaders.get('cookie')).toBeNull();
    const previewUrl = new URL(preview?.url ?? '');
    expect(previewUrl.pathname).toBe('/api/v1/campaigns/link-generator/data');
    expect(previewUrl.searchParams.get('token')).toBe('test-aio-token-value');
    const previewHeaders = new Headers(preview?.init?.headers);
    expect(previewHeaders.get('authorization')).toBeNull();
    expect(previewHeaders.get('cookie')).toBeNull();
    expect(previewHeaders.get('x-tenant-id')).toBe('tenant-header-value');
    const body = JSON.parse(String(preview?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      campaign_uuid: 'camp-uuid',
      source_uuid: 'source-uuid',
      name: '',
      domain_uuid: 'domain-uuid',
      replaces: { lp: 'card-1' },
      shuffle_params: true,
    });
    expect(JSON.stringify(body)).not.toContain('test-aio-token-value');
    expect(JSON.stringify(body)).not.toContain('tenant-header-value');
  });

  it('omits x-tenant-id on the preview call when the tenant is not configured', async () => {
    let headers = new Headers();
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      headers = new Headers(init?.headers);
      return jsonResponse([
        {
          title: 'Landing Preview Link',
          content: 'https://preview-track.invalid/?options=new-session&lp=card-1&launcher=L&suuid=S&cuuid=C',
        },
      ]);
    };
    const client = new HttpAioClient(
      config({
        aioPreviewCampaignUuid: 'camp-uuid',
        aioPreviewSourceUuid: 'source-uuid',
        aioPreviewDomainUuid: 'domain-uuid',
      }),
      fetchImpl,
    );
    await expect(client.landingPreviewLink('card-1')).resolves.toContain('options=new-session');
    expect(headers.get('x-tenant-id')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
  });

  it('picks Landing Preview Link content and ignores content_short', () => {
    const content = 'https://preview-track.invalid/?options=new-session&lp=card-1&launcher=L&suuid=S&cuuid=C';
    expect(
      readLandingPreviewContent([
        { title: 'Other', content: 'https://decoy.invalid/no' },
        { title: 'Landing Preview Link', content, content_short: 'https://short.invalid/obfuscated', content_slug: 'slug' },
      ]),
    ).toBe(content);
    expect(() =>
      readLandingPreviewContent([
        { title: 'Landing Preview Link', content_short: 'https://short.invalid/obfuscated', content_slug: 'slug' },
      ]),
    ).toThrow('Сбой вызова AIO');
    try {
      readLandingPreviewContent([
        { title: 'Landing Preview Link', content_short: 'https://short.invalid/obfuscated' },
      ]);
    } catch (error) {
      expect(String(error)).not.toContain('short.invalid');
      expect(String(error)).not.toContain('obfuscated');
    }
  });

  it('skips the preview call when campaign, source, or domain is missing', async () => {
    const full = {
      aioPreviewCampaignUuid: 'camp-uuid',
      aioPreviewSourceUuid: 'source-uuid',
      aioPreviewDomainUuid: 'domain-uuid',
    };
    for (const key of ['aioPreviewCampaignUuid', 'aioPreviewSourceUuid', 'aioPreviewDomainUuid'] as const) {
      let called = false;
      const client = new HttpAioClient(config({ ...full, [key]: '' }), async () => {
        called = true;
        return jsonResponse([]);
      });
      await expect(client.landingPreviewLink('card-1')).resolves.toBeNull();
      expect(called).toBe(false);
    }
  });
});

function landerTable(body: Record<string, unknown>): Record<string, unknown> {
  const requestBody = body.request as Record<string, Record<string, unknown>>;
  return requestBody['Funnel\\Landers'];
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
