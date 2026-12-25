import { X509Certificate } from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { AppConfig } from '../src/config';
import { unpackZip } from '../src/files/unpack';
import { materializeServedPage } from '../src/keitaro/assemble';
import { ERP_MESH_ROOT_CA } from '../src/keitaro/erp-mesh-root-ca';
import { createKeitaroFetch, HttpKeitaroClient, isTrackerAssetPath } from '../src/keitaro/keitaro.client';
import { mapLanding, mapOffer } from '../src/keitaro/map';
import { defaultRules } from '../src/rules/rules';
import { KEITARO_CHECK_NAMES, STATIC_CHECK_NAMES, runStaticChecks } from '../src/static/static-checks';

describe('Keitaro served page', () => {
  it('maps landings and offers onto separate report keys', () => {
    const landing = mapLanding({
      id: 12260,
      name: 'UY landing',
      landing_type: 'local',
      action_type: 'local_file',
      state: 'active',
      created_at: '2026-12-21 16:20:53',
    });
    const offer = mapOffer({
      id: 12,
      name: 'Offer',
      offer_type: 'external',
      action_type: 'http',
      action_payload: 'https://offer.example/path',
      country: ['UY'],
      state: 'active',
      created_at: { date: '2026-12-01 00:00:00.000000', timezone: 'UTC' },
    });
    expect(landing?.human_id).toBe('kt-l-12260');
    expect(offer?.human_id).toBe('kt-o-12');
    expect(offer?.countries).toEqual(['UY']);
    expect(offer?.created_at).toBe('2026-12-01 00:00:00.000000');
    expect(offer?.action_payload).toBe('https://offer.example/path');
  });

  it('downloads css from the tracker and the font the css points at', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-serve-'));
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<link rel="stylesheet" href="/assets/style.css?v1"><script src="https://code.jquery.com/jquery-3.7.1.min.js"></script><a href="{offer}">Go</a>',
    );
    fs.writeFileSync(path.join(dir, 'font.woff2.php'), '<?php echo 1;');
    const calls: string[] = [];
    await materializeServedPage(dir, async (assetPath) => {
      calls.push(assetPath);
      if (!isTrackerAssetPath(assetPath)) throw new Error(`unexpected ${assetPath}`);
      if (assetPath === '/assets/style.css') return Buffer.from('body{font-family:x} @font-face{src:url(/assets/font.woff2)}');
      if (assetPath === '/assets/font.woff2') return Buffer.from('FONT');
      throw new Error(`missing ${assetPath}`);
    });
    const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(dir, 'assets', 'style.css'), 'utf8');
    expect(calls).toEqual(['/assets/style.css', '/assets/font.woff2']);
    expect(html).toContain('assets/style.css');
    expect(html).not.toContain('/assets/');
    expect(html).toContain('{offer}');
    expect(html).toContain('https://code.jquery.com/jquery-3.7.1.min.js');
    expect(css).toContain('url(font.woff2)');
    expect(css).not.toContain('/assets/');
    expect(fs.readFileSync(path.join(dir, 'assets', 'font.woff2'), 'utf8')).toBe('FONT');
    expect(fs.existsSync(path.join(dir, 'font.woff2.php'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses an asset path outside /assets/', async () => {
    const calls: string[] = [];
    const client = new HttpKeitaroClient(
      { ktApiKey: 'secret-key-value', ktBaseUrl: 'https://tracker.test' } as AppConfig,
      async (url) => {
        calls.push(String(url));
        return new Response('no', { status: 200 });
      },
    );
    await expect(client.fetchAsset('/admin_api/v1/offers')).rejects.toThrow(/отклонён/);
    await expect(client.fetchAsset('https://tracker.test/assets/style.css')).rejects.toThrow(/отклонён/);
    expect(calls).toEqual([]);
  });

  it('trusts the ERP mesh root that signs the tracker', () => {
    const cert = new X509Certificate(ERP_MESH_ROOT_CA);
    expect(cert.subject).toContain('CN=ERP mesh dev.erp Root CA');
    expect(cert.ca).toBe(true);
  });

  it('follows a same-origin catalog redirect and keeps the api key', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.url} ${req.headers['api-key'] ?? ''}`);
      if (req.url === '/admin_api/v1/landing_pages') {
        res.writeHead(302, { Location: '/admin_api/v1/landing_pages/next' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[{"id":1}]');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const client = new HttpKeitaroClient(
        { ktApiKey: 'secret-key-value', ktBaseUrl: `http://127.0.0.1:${port}` } as AppConfig,
        createKeitaroFetch([]),
      );
      await expect(client.listLandings()).resolves.toEqual([{ id: 1 }]);
      expect(seen).toEqual([
        '/admin_api/v1/landing_pages secret-key-value',
        '/admin_api/v1/landing_pages/next secret-key-value',
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('asks the tracker only for /assets/ files', async () => {
    const calls: Array<{ url: string; key: string }> = [];
    const client = new HttpKeitaroClient(
      { ktApiKey: 'secret-key-value', ktBaseUrl: 'https://tracker.test' } as AppConfig,
      async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(url), key: headers.get('api-key') ?? '' });
        return new Response('body', { status: 200 });
      },
    );
    const body = await client.fetchAsset('/assets/style.css');
    expect(body.toString()).toBe('body');
    expect(calls).toEqual([{ url: 'https://tracker.test/assets/style.css', key: '' }]);
  });

  it('skips dot segments in a Keitaro zip and still checks the offer link', async () => {
    const zip = new AdmZip();
    zip.addFile(
      'index.html',
      Buffer.from(
        '<html><body><a href="{offer}">Go</a><span style="display:none">{_fbclid} {offer} {_offer_value:brand_name}</span></body></html>',
      ),
    );
    zip.addFile('fonts/../', Buffer.alloc(0));
    zip.addFile('js/./', Buffer.alloc(0));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-zip-'));
    const unpacked = unpackZip(zip.toBuffer(), dir);
    const html = fs.readFileSync(path.join(unpacked.landingFolder, 'index.html'), 'utf8');
    expect(html).toContain('{offer}');
    const items = await runStaticChecks(unpacked.projectPath, defaultRules(), {
      profile: 'keitaro',
      keitaroKind: 'landing',
    });
    expect(items.some((item) => item.name === STATIC_CHECK_NAMES.form)).toBe(false);
    expect(items.some((item) => item.name === STATIC_CHECK_NAMES.split)).toBe(false);
    expect(items.find((item) => item.name === KEITARO_CHECK_NAMES.macros)?.status).toBe('passed');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
