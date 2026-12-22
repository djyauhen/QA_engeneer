import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { MAX_DOWNLOAD_BYTES } from '../aio/aio.client';

function assetPattern(): RegExp {
  return /\/assets\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*(?:\?[^"'()\s]*)?/g;
}
const MAX_ASSETS = 400;

export interface AssetFetch {
  (assetPath: string): Promise<Buffer>;
}

export async function materializeServedPage(landingFolder: string, fetchAsset: AssetFetch): Promise<void> {
  removePhpFonts(landingFolder);
  const indexName = indexFile(landingFolder);
  if (!indexName) throw new Error('В архиве Кейтаро нет index.html или index.php');
  const indexPath = path.join(landingFolder, indexName);
  let html = fs.readFileSync(indexPath, 'utf8');
  const saved = new Map<string, string>();
  let total = 0;
  html = await pullAssets(landingFolder, html, saved, fetchAsset, (bytes) => {
    total += bytes;
  }, () => total);
  fs.writeFileSync(indexPath, html);
  for (const [assetPath, relative] of saved) {
    if (path.extname(assetPath).toLowerCase() !== '.css') continue;
    const cssPath = path.join(landingFolder, relative);
    let css = fs.readFileSync(cssPath, 'utf8');
    css = await pullAssets(landingFolder, css, saved, fetchAsset, (bytes) => {
      total += bytes;
    }, () => total);
    css = rewriteKnownAssets(css, saved, true);
    fs.writeFileSync(cssPath, css);
  }
  const rewritten = fs.readFileSync(indexPath, 'utf8');
  fs.writeFileSync(indexPath, rewriteKnownAssets(rewritten, saved, false));
}

export function packLanding(landingFolder: string): Buffer {
  const zip = new AdmZip();
  zip.addLocalFolder(landingFolder);
  return zip.toBuffer();
}

export function htmlZip(html: string): Buffer {
  const zip = new AdmZip();
  zip.addFile('index.html', Buffer.from(html, 'utf8'));
  return zip.toBuffer();
}

export function textPage(action: string, payload: string): string {
  if (action === 'show_html') return payload;
  const escaped = payload
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><pre>${escaped}</pre></body></html>`;
}

function indexFile(folder: string): string | null {
  if (fs.existsSync(path.join(folder, 'index.html'))) return 'index.html';
  if (fs.existsSync(path.join(folder, 'index.php'))) return 'index.php';
  return null;
}

async function pullAssets(
  landingFolder: string,
  source: string,
  saved: Map<string, string>,
  fetchAsset: AssetFetch,
  addBytes: (bytes: number) => void,
  total: () => number,
): Promise<string> {
  const refs = assetRefs(source);
  for (const assetPath of refs) {
    if (saved.has(assetPath)) continue;
    if (saved.size >= MAX_ASSETS) throw new Error('Слишком много файлов /assets/');
    const body = await fetchAsset(assetPath);
    if (total() + body.length > MAX_DOWNLOAD_BYTES) throw new Error('Файлы /assets/ слишком большие');
    addBytes(body.length);
    const relative = path.posix.join('assets', fileName(assetPath, saved));
    const target = path.join(landingFolder, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    saved.set(assetPath, relative.replace(/\\/g, '/'));
  }
  return source;
}

function assetRefs(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(assetPattern())) {
    const token = match[0];
    const query = token.indexOf('?');
    const assetPath = query === -1 ? token : token.slice(0, query);
    if (assetPath.includes('..')) continue;
    found.add(assetPath);
  }
  return [...found];
}

function fileName(assetPath: string, saved: Map<string, string>): string {
  const base = path.posix.basename(assetPath);
  const used = new Set([...saved.values()].map((item) => path.posix.basename(item)));
  if (!used.has(base)) return base;
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return `${stem}-${saved.size}${ext}`;
}

function rewriteKnownAssets(source: string, saved: Map<string, string>, css: boolean): string {
  return source.replace(assetPattern(), (token) => {
    const query = token.indexOf('?');
    const assetPath = query === -1 ? token : token.slice(0, query);
    const relative = saved.get(assetPath);
    if (!relative) return token;
    if (!css) return relative;
    return path.posix.basename(relative);
  });
}

function removePhpFonts(folder: string): void {
  if (!fs.existsSync(folder)) return;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.name.endsWith('.woff2.php')) fs.rmSync(full, { force: true });
    }
  };
  walk(folder);
}
