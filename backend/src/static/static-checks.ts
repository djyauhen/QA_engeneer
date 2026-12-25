import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { AdminRules } from '../rules/rules';
import { StaticItem } from '../reports/report.types';
import {
  STATIC_SUMMARY_FAILED,
  STATIC_SUMMARY_INCOMPLETE,
  STATIC_SUMMARY_PASSED,
  STATIC_SUMMARY_WARNING,
} from '../tokens';
import {
  formatLinesSuffix,
  getAllFilesByExtensions,
  getAllFilesByExtensionsAsync,
  lineNumberAtIndex,
  linesForRegexMatches,
  linesForSubstring,
  readFileUtf8,
  readFileUtf8Safe,
  relFromLanding,
  resolveLandingFolder,
  safeResolveUnderLanding,
  isPathInsideRoot,
  walkFilesByExtensions,
  walkFilesByExtensionsAsync,
} from './landing-utils';

export const EXPECTED_SVG_SCRIPT_SHA256 =
  '1fdc077086ee808c187d7a613348f197ba0f15625c70090b2d43e8983ad4ff50';

export const STATIC_CHECK_NAMES = {
  structure: 'Проверка структуры',
  php: 'Проверка отсутствия PHP',
  images: 'Проверка размеров изображений',
  linked: 'Проверка подключенных файлов',
  external: 'Проверка внешних ссылок',
  dates: 'Проверка дат в индексе',
  utf8: 'Проверка UTF-8 meta-тега',
  favicon: 'Проверка фавикона',
  stealer: 'Проверка запрещённых файлов стиллера',
  style: 'Проверка тега <style>',
  legacy: 'Проверка устаревших макросов',
  form: 'Проверка макросов трекинга и формы',
  tracker: 'Проверка макросов tracker_protection',
  svg: 'Проверка защитного скрипта в SVG',
  cache: 'Проверка cache-buster ?v',
  scripts: 'Проверка больших скриптов в HTML/PHP',
  css: 'Проверка размеров CSS',
  unwanted: 'Проверка запрещённых элементов',
  base64: 'Проверка base64 и atob',
  cdn: 'Проверка префикса {{cdn}}/ в CSS/JS',
  split: 'Проверка обязательных сплитов',
} as const;

export const KEITARO_CHECK_NAMES = {
  protection: 'Проверка отсутствия защитного SVG',
  macros: 'Проверка макросов Кейтаро',
  suspicious: 'Проверка подозрительного кода',
} as const;

const SPLIT_TITLE = '{{split.title}}';
const SPLIT_BANNER = '{{split.bannerUrl}}';

export const MERGED_SPLIT_UNAVAILABLE =
  'Невозможно проверить сплиты: архив merged отсутствует или не скачался';

export const MERGED_SPLIT_UNPACK_FAILED =
  'Невозможно проверить сплиты: не удалось распаковать архив merged';

export function summarizeStatic(items: StaticItem[]): string {
  if (items.some((entry) => entry.status === 'failed')) return STATIC_SUMMARY_FAILED;
  if (items.some((entry) => entry.status === 'warning')) return STATIC_SUMMARY_WARNING;
  if (items.length > 0 && items.every((entry) => entry.status === 'passed')) return STATIC_SUMMARY_PASSED;
  return STATIC_SUMMARY_INCOMPLETE;
}

export abstract class StaticChecks {
  abstract run(projectPath: string, rules: AdminRules): Promise<StaticItem[]>;
}

export class AioStaticChecks extends StaticChecks {
  async run(projectPath: string, rules: AdminRules): Promise<StaticItem[]> {
    return runStaticChecks(projectPath, rules);
  }
}

function item(name: string, status: StaticItem['status'], messages: string[]): StaticItem {
  const findings = status === 'passed' ? [] : messages.filter(Boolean).map(toFinding);
  return { name, status, findings };
}

function toFinding(text: string): { text: string; file?: string } {
  const match = text.match(/^([^:\s][^:]*):/);
  if (match && !match[1].includes(' ')) return { text, file: match[1] };
  return { text };
}

export async function runStaticChecks(
  projectPath: string,
  rules: AdminRules,
  options?: { profile?: 'aio' | 'keitaro'; keitaroKind?: 'landing' | 'offer' },
): Promise<StaticItem[]> {
  const keitaro = options?.profile === 'keitaro';
  const keitaroKind = options?.keitaroKind === 'offer' ? 'offer' : 'landing';
  const structure = keitaro ? await checkKeitaroStructure(projectPath) : await checkStructure(projectPath);
  const rest = await Promise.all([
    checkPhp(projectPath, keitaro),
    checkImages(projectPath, rules, keitaro),
    checkLinkedFiles(projectPath, keitaro),
    checkExternal(projectPath, rules, keitaro),
    checkDates(projectPath, keitaro),
    checkUtf8(projectPath, keitaro),
    checkFavicon(projectPath, keitaro),
    checkStealer(projectPath, rules),
    ...(keitaro ? [checkKeitaroProtection(projectPath)] : []),
    checkStyleTags(projectPath, keitaro),
    ...(keitaro
      ? [checkKeitaroMacros(projectPath, keitaroKind)]
      : [checkLegacy(projectPath, rules), checkFormMacros(projectPath, rules), checkTracker(projectPath), checkSvg(projectPath)]),
    checkCacheBuster(projectPath),
    checkLargeScripts(projectPath, rules, keitaro),
    checkCss(projectPath, rules),
    checkUnwanted(projectPath, rules, keitaro),
    ...(keitaro ? [checkSuspicious(projectPath)] : []),
    checkBase64(projectPath, rules, keitaro),
    ...(keitaro ? [] : [checkCdn(projectPath)]),
  ]);
  return [structure, ...rest];
}

const KEITARO_FOLDERS = ['img', 'images', 'css', 'styles', 'fonts', 'font', 'js', 'video', 'assets'];
const KEITARO_ASSETS_EXT = [
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.svg',
  '.webp',
  '.avif',
  '.ico',
  '.css',
  '.js',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp4',
  '.webm',
];
const KEITARO_HIDDEN_SPAN =
  '<span style="display:none">{_fbclid} {offer} {_offer_value:brand_name}</span>';
const KEITARO_OFFER_MACRO = /\{offer(?::[^}]*)?\}/;
const KEITARO_FORM_MACRO = '{_form}';
const PROTECTION_NAME = /^(imgsec|secimg)(?:\.[a-z0-9]+)?\.svg$/i;
const FORBIDDEN_STEALER_NAMES = new Set(['sec-img.svg', 'sec_img.svg']);
const PROTECTION_REF = /(?:imgsec|secimg)(?:\.[a-z0-9]+)?\.svg|sec-img\.svg|sec_img\.svg/i;
const PHP_TAG = /<\?(?:php|=)/i;
const KEITARO_PHP_TEXT_EXT = new Set(['.html', '.htm', '.css', '.js', '.svg']);
const FROM_CHAR_CODE_LIMIT = 8;
const SUSPICIOUS_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  {
    name: 'работа с буфером обмена',
    regex: /navigator\.clipboard|clipboard\.writeText|execCommand\s*\(\s*['"]copy['"]/i,
  },
  {
    name: 'команда оболочки',
    regex:
      /\b(?:powershell|cmd\.exe|mshta|bitsadmin|certutil|Invoke-WebRequest|DownloadString)\b|\bIEX\s*\(/i,
  },
  {
    name: 'динамическое выполнение кода',
    regex: /\beval\s*\(|\bnew\s+Function\s*\(|\b(?:window|globalThis|self)\s*\[\s*['"]eval['"]\s*\]/i,
  },
  {
    name: 'динамическое создание script',
    regex: /createElement\s*\(\s*['"]script['"]\s*\)/i,
  },
  {
    name: 'javascript: URL',
    regex: /javascript\s*:/i,
  },
  {
    name: 'таймер со строковым кодом',
    regex: /\bset(?:Timeout|Interval)\s*\(\s*['"`]/i,
  },
];

function isRootFaviconFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  const base = path.basename(fileName, path.extname(fileName)).toLowerCase();
  return base === 'favicon' && ALLOWED_EXT.favicon.includes(ext);
}

function isUtf8Label(value: string): boolean {
  return value.trim().toLowerCase().replace(/-/g, '') === 'utf8';
}

function isAllowedExternalUrl(rawUrl: string, prefixes: string[]): boolean {
  let url = String(rawUrl).trim().replace(/\/+$/, '');
  if (url.startsWith('//')) url = `https:${url}`;
  url = url.replace(/^[a-z][a-z0-9+.-]*:/i, (scheme) => scheme.toLowerCase());
  const lower = url.toLowerCase();
  return prefixes.some((prefix) => {
    const normalized = prefix.toLowerCase();
    if (!lower.startsWith(normalized)) return false;
    const next = lower.charAt(normalized.length);
    return next === '' || next === '/' || next === '?' || next === '#';
  });
}

async function checkKeitaroStructure(projectPath: string): Promise<StaticItem> {
  const errors: string[] = [];
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.structure, 'failed', resolved.errors);
  const contents = await fs.promises.readdir(resolved.landingFolder);
  const filtered = contents.filter((entry) => !IGNORED.includes(entry));
  if (!filtered.includes('index.html')) {
    errors.push('В папке лендинга отсутствует файл index.html');
  }
  for (const folder of KEITARO_FOLDERS) {
    if (!filtered.includes(folder)) continue;
    const folderPath = path.join(resolved.landingFolder, folder);
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(folderPath);
    } catch {
      errors.push(`Не удалось прочитать папку ${folder}`);
      continue;
    }
    if (!stats.isDirectory()) {
      errors.push(`${folderPath}: ожидался каталог`);
      continue;
    }
    const listed = await listAssetFiles(folderPath, folder);
    if (listed.error) {
      errors.push(listed.error);
      continue;
    }
    const validExtensions = folder === 'assets' ? KEITARO_ASSETS_EXT : (ALLOWED_EXT[folder] ?? []);
    const invalid = listed.files.filter((file) => !validExtensions.includes(path.extname(file).toLowerCase()));
    if (invalid.length > 0) {
      errors.push(`В папке ${folder} обнаружены файлы с неподходящими расширениями: ${invalid.join(', ')}`);
    }
  }
  const allowed = new Set(['index.html', ...KEITARO_FOLDERS, ...filtered.filter((file) => isRootFaviconFile(file))]);
  const extra = filtered.filter((entry) => !allowed.has(entry));
  if (extra.length > 0) {
    errors.push(`В корне папки лендинга обнаружены лишние файлы или папки: ${extra.join(', ')}`);
  }
  return item(STATIC_CHECK_NAMES.structure, errors.length ? 'failed' : 'passed', errors);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

const IGNORED = ['.DS_Store', 'Thumbs.db', '.idea', '.vscode', 'node_modules'];
const REQUIRED_FILES = ['index.html', 'index.php'];
const REQUIRED_FOLDERS = ['img', 'images', 'css', 'styles'];
const OPTIONAL_FOLDERS = ['fonts', 'font', 'js', 'video'];
const ALLOWED_EXT: Record<string, string[]> = {
  img: ['.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.avif'],
  images: ['.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.avif'],
  css: ['.css'],
  styles: ['.css'],
  fonts: ['.woff', '.woff2', '.ttf', '.otf', '.eot'],
  font: ['.woff', '.woff2', '.ttf', '.otf', '.eot'],
  js: ['.js'],
  video: ['.mp4', '.avi', '.mov', '.mkv', '.webm', '.flv', '.wmv', '.mpeg', '.mpg', '.3gp'],
  favicon: ['.ico', '.png', '.svg', '.jpg', '.jpeg', '.webp'],
};

async function listAssetFiles(folderPath: string, label: string): Promise<{ files: string[]; error: string | null }> {
  const files: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<string | null> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTDIR' || code === 'ENOENT' || code === 'EPERM') {
        return `В папке ${label} ожидался каталог`;
      }
      return `Не удалось прочитать папку ${label}`;
    }
    for (const entry of entries) {
      if (IGNORED.includes(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = await walk(full, rel);
        if (nested) return nested;
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
    return null;
  };
  return { files, error: await walk(folderPath, '') };
}

async function checkStructure(projectPath: string): Promise<StaticItem> {
  const errors: string[] = [];
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.structure, 'failed', resolved.errors);
  const contents = await fs.promises.readdir(resolved.landingFolder);
  const filtered = contents.filter((entry) => !IGNORED.includes(entry));
  if (!REQUIRED_FILES.some((file) => filtered.includes(file))) {
    errors.push('В папке лендинга отсутствуют файлы index.html или index.php');
  }
  if (!REQUIRED_FOLDERS.some((folder) => filtered.includes(folder))) {
    errors.push('В папке лендинга отсутствуют папки img/images или css/styles');
  }
  for (const folder of [...REQUIRED_FOLDERS, ...OPTIONAL_FOLDERS]) {
    if (!filtered.includes(folder)) continue;
    const folderPath = path.join(resolved.landingFolder, folder);
    const listed = await listAssetFiles(folderPath, folder);
    if (listed.error) {
      errors.push(listed.error);
      continue;
    }
    const validFiles = listed.files;
    let validExtensions = ALLOWED_EXT[folder] ?? [];
    if (folder === 'img' || folder === 'images') {
      validExtensions = [...new Set([...validExtensions, ...ALLOWED_EXT.favicon])];
    }
    const invalid = validFiles.filter((file) => !validExtensions.includes(path.extname(file).toLowerCase()));
    if (invalid.length > 0) {
      errors.push(`В папке ${folder} обнаружены файлы с неподходящими расширениями: ${invalid.join(', ')}`);
    }
  }
  let faviconFound = false;
  for (const folder of ['', 'img', 'images']) {
    const folderPath = folder ? path.join(resolved.landingFolder, folder) : resolved.landingFolder;
    if (!(await fileExists(folderPath))) continue;
    const stats = await fs.promises.stat(folderPath);
    if (!stats.isDirectory()) continue;
    const names = await fs.promises.readdir(folderPath);
    if (names.some((file) => ALLOWED_EXT.favicon.includes(path.extname(file).toLowerCase()))) {
      faviconFound = true;
      break;
    }
  }
  if (!faviconFound) errors.push('Фавикон отсутствует в корне или в папках img/images.');
  const allowed = new Set([
    ...REQUIRED_FILES,
    ...REQUIRED_FOLDERS,
    ...OPTIONAL_FOLDERS,
    ...filtered.filter((file) => ALLOWED_EXT.favicon.includes(path.extname(file).toLowerCase())),
  ]);
  const extra = filtered.filter((entry) => !allowed.has(entry));
  if (extra.length > 0) {
    errors.push(`В корне папки лендинга обнаружены лишние файлы или папки: ${extra.join(', ')}`);
  }
  return item(STATIC_CHECK_NAMES.structure, errors.length ? 'failed' : 'passed', errors);
}

async function checkPhp(projectPath: string, keitaro = false): Promise<StaticItem> {
  const errors: string[] = [];
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.php, 'failed', resolved.errors);
  if (keitaro) {
    await walkKeitaroPhp(resolved.landingFolder, resolved.landingFolder, errors);
    return item(STATIC_CHECK_NAMES.php, errors.length ? 'failed' : 'passed', errors);
  }
  await walkFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.php'], async (filePath) => {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      return;
    }
    const lines = linesForRegexMatches(read.content, /<\?(php|=)/gi);
    if (lines.length > 0) {
      errors.push(`${rel}: обнаружены вставки PHP (<?php / <?=)${formatLinesSuffix(lines)}`);
    }
  });
  return item(STATIC_CHECK_NAMES.php, errors.length ? 'failed' : 'passed', errors);
}

async function walkKeitaroPhp(landingFolder: string, dir: string, errors: string[]): Promise<void> {
  let items: string[];
  try {
    items = await fs.promises.readdir(dir);
  } catch {
    errors.push(`${relFromLanding(landingFolder, dir) || '.'}: не удалось прочитать каталог`);
    return;
  }
  for (const name of items) {
    const filePath = path.join(dir, name);
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(filePath);
    } catch {
      errors.push(`${relFromLanding(landingFolder, filePath)}: не удалось прочитать файл`);
      continue;
    }
    if (stats.isDirectory()) {
      await walkKeitaroPhp(landingFolder, filePath, errors);
      continue;
    }
    const ext = path.extname(name).toLowerCase();
    const rel = relFromLanding(landingFolder, filePath);
    if (ext === '.php') {
      errors.push(`Запрещён PHP-файл: ${rel}`);
      continue;
    }
    if (!KEITARO_PHP_TEXT_EXT.has(ext)) continue;
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    if (PHP_TAG.test(read.content)) {
      const lines = linesForRegexMatches(read.content, /<\?(?:php|=)/gi);
      errors.push(`${rel}: обнаружен PHP${formatLinesSuffix(lines)}`);
    }
  }
}

async function checkImages(projectPath: string, rules: AdminRules, keitaro = false): Promise<StaticItem> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.images, 'failed', resolved.errors);
  const failedBytes = rules.image_failed_kb * 1024;
  const warningBytes = rules.image_warning_kb * 1024;
  for (const imagePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, [
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.webp',
    '.svg',
    '.avif',
  ])) {
    if (keitaro && path.extname(imagePath).toLowerCase() === '.gif') continue;
    const size = (await fs.promises.stat(imagePath)).size;
    const rel = relFromLanding(resolved.landingFolder, imagePath);
    if (size > failedBytes) errors.push(`${rel} — размер больше ${rules.image_failed_kb} KB (${(size / 1024).toFixed(1)} KB)`);
    else if (size > warningBytes) {
      warnings.push(
        `${rel} — размер больше ${rules.image_warning_kb} KB и не больше ${rules.image_failed_kb} KB (${(size / 1024).toFixed(1)} KB)`,
      );
    }
  }
  const status = errors.length ? 'failed' : warnings.length ? 'warning' : 'passed';
  return item(STATIC_CHECK_NAMES.images, status, [...warnings, ...errors]);
}

/**
 * The aio-checker module loads the index in Puppeteer and reads link[href] and script[src].
 * Chrome is not required here: the same tags are read from the file. Tags injected only
 * after client-side script execution are not visible to this parser.
 */
async function checkLinkedFiles(projectPath: string, keitaro = false): Promise<StaticItem> {
  const errors: string[] = [];
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.linked, 'failed', resolved.errors);
  const names = await fs.promises.readdir(resolved.landingFolder);
  const indexFile = keitaro ? (names.includes('index.html') ? 'index.html' : undefined) : names.find((file) => REQUIRED_FILES.includes(file));
  if (!indexFile) {
    return item(STATIC_CHECK_NAMES.linked, 'failed', [keitaro ? 'Не найден файл index.html' : 'Не найден файл index.html или index.php']);
  }
  const read = await readFileUtf8(path.join(resolved.landingFolder, indexFile));
  const source = read.ok ? read.content : '';
  const tagRe = /<(link|script)\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(source)) !== null) {
    const tag = match[1].toLowerCase();
    const attrs = match[2];
    const attr = tag === 'link' ? 'href' : 'src';
    const valueMatch = attrs.match(new RegExp(`${attr}\\s*=\\s*(['"])(.*?)\\1`, 'i'));
    const file = valueMatch?.[2];
    if (!file || file.startsWith('http') || file.startsWith('//')) continue;
    const refBase = file.split('?')[0];
    const lineSuffix = formatLinesSuffix(linesForSubstring(source, refBase, 25));
    const safePath = safeResolveUnderLanding(resolved.landingFolder, file);
    if (safePath == null) {
      errors.push(`${tag.toUpperCase()}: ${file} — недопустимый путь (выход за пределы лендинга или абсолютный URL пути)${lineSuffix}`);
      continue;
    }
    if (!await fileExists(safePath)) {
      errors.push(`${tag.toUpperCase()}: ${file} — файл не найден (${relFromLanding(resolved.landingFolder, safePath)})${lineSuffix}`);
    }
  }
  return item(STATIC_CHECK_NAMES.linked, errors.length ? 'failed' : 'passed', errors);
}

async function checkExternal(projectPath: string, rules: AdminRules, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.external, 'failed', resolved.errors);
  const errors: string[] = [];
  const httpRegex = keitaro ? /(?:https?:)?\/\/[A-Za-z0-9][^\s"'>]*/gi : /https?:\/\/[^\s"'<>]+/g;
  const extensions = keitaro ? ['.html', '.htm', '.php', '.css', '.js', '.mjs', '.svg'] : ['.html', '.php', '.css', '.js'];
  for (const file of await getAllFilesByExtensionsAsync(resolved.landingFolder, extensions)) {
    const rel = relFromLanding(resolved.landingFolder, file);
    const read = await readFileUtf8(file);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const ext = path.extname(file).toLowerCase();
    const content = keitaro && ext === '.svg' ? read.content : read.content.replace(/<svg[\s\S]*?<\/svg>/gi, '');
    const matches = content.match(httpRegex) ?? [];
    for (const url of matches) {
      const allowed = keitaro
        ? isAllowedExternalUrl(url, rules.allowed_external_prefixes)
        : rules.allowed_external_prefixes.some((prefix) => url.trim().replace(/\/+$/, '').startsWith(prefix));
      if (allowed) continue;
      const lines = linesForSubstring(read.content, url, 20);
      errors.push(`${rel} содержит внешнюю ссылку: ${url}${formatLinesSuffix(lines)}`);
    }
  }
  return item(STATIC_CHECK_NAMES.external, errors.length ? 'failed' : 'passed', errors);
}

async function checkDates(projectPath: string, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.dates, 'failed', [resolved.errors.join('; ')]);
  const names = await fs.promises.readdir(resolved.landingFolder);
  const indexFile = keitaro
    ? names.includes('index.html')
      ? 'index.html'
      : undefined
    : names.find((file) => file === 'index.html' || file === 'index.php');
  if (!indexFile) {
    return item(STATIC_CHECK_NAMES.dates, 'failed', [keitaro ? 'Файл index.html не найден' : 'Файл index.html или index.php не найден']);
  }
  const read = await readFileUtf8(path.join(resolved.landingFolder, indexFile));
  if (!read.ok) return item(STATIC_CHECK_NAMES.dates, 'failed', [`Не удалось прочитать ${indexFile}`]);
  const withoutSvg = keitaro
    ? read.content
        .replace(/<svg[\s\S]*?<\/svg>/gi, '')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    : read.content.replace(/<svg[\s\S]*?<\/svg>/gi, '');
  const withoutAttributes = withoutSvg.replace(/<[^>]*=["'].*?\b\d+[./\s]\d+.*?["'][^>]*>/gi, '');
  const dateRegex = keitaro
    ? /\b(?:\d{1,2}[./-]\d{1,2}[./-]\d{4}|\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:,\s*\d{4})?)\b(?![-\d\s]{2,})/gi
    : /\b(?:\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:,\s*\d{4})?)\b(?![-\d\s]{2,})/gi;
  const phoneRegex = /\b\d{1,3}[-\s]\d{1,3}[-\s]\d{1,4}\b/;
  const dates = (withoutAttributes.match(dateRegex) ?? []).filter((date) => !phoneRegex.test(date));
  if (dates.length === 0) return item(STATIC_CHECK_NAMES.dates, 'passed', []);
  const lineSet = new Set<number>();
  for (const date of dates) {
    for (const line of linesForSubstring(read.content, date, 40)) lineSet.add(line);
  }
  const lines = [...lineSet].sort((a, b) => a - b);
  return item(STATIC_CHECK_NAMES.dates, 'failed', [
    `Обнаружены статические даты (${dates.join(', ')}). Все даты должны быть подключены через JavaScript.${formatLinesSuffix(lines)}`,
  ]);
}

async function checkUtf8(projectPath: string, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.utf8, 'failed', resolved.errors);
  const indexFiles: string[] = [];
  for (const name of keitaro ? ['index.html'] : ['index.html', 'index.php']) {
    const filePath = path.join(resolved.landingFolder, name);
    if (await fileExists(filePath)) indexFiles.push(filePath);
  }
  if (indexFiles.length === 0) {
    return item(STATIC_CHECK_NAMES.utf8, 'failed', [keitaro ? 'Файл index.html не найден' : 'Файл index.html или index.php не найден']);
  }
  const errors: string[] = [];
  for (const filePath of indexFiles) {
    const fileName = path.basename(filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${fileName}: не удалось прочитать файл`);
      continue;
    }
    const tags = collectMeta(read.content);
    const valid = tags.some((tag) => hasValidUtf8Meta(tag.tag, keitaro));
    if (valid) continue;
    const charsets = declaredCharsets(tags.map((tag) => tag.tag));
    const details =
      charsets.length > 0
        ? ` Обнаружены charset: ${charsets.join(', ')}.`
        : ' Тег <meta charset="UTF-8"> или эквивалент через http-equiv не найден.';
    errors.push(`${fileName}:${details}${formatLinesSuffix(tags.map((tag) => tag.line))}`);
  }
  return item(STATIC_CHECK_NAMES.utf8, errors.length ? 'failed' : 'passed', errors);
}

const META_TAG_REGEX = /<meta\b[^>]*>/gi;
const CHARSET_ATTR_REGEX = /\bcharset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const HTTP_EQUIV_ATTR_REGEX = /\bhttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const CONTENT_ATTR_REGEX = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

function attrValue(tag: string, regex: RegExp): string {
  const match = tag.match(regex);
  if (!match) return '';
  return String(match[1] || match[2] || match[3] || '').trim();
}

function hasValidUtf8Meta(tag: string, keitaro = false): boolean {
  const charset = attrValue(tag, CHARSET_ATTR_REGEX);
  if (keitaro ? isUtf8Label(charset) : charset.toLowerCase() === 'utf-8') return true;
  if (attrValue(tag, HTTP_EQUIV_ATTR_REGEX).toLowerCase() !== 'content-type') return false;
  if (keitaro) {
    const declared = attrValue(tag, CONTENT_ATTR_REGEX).match(/\bcharset\s*=\s*([^\s;]+)/i);
    return Boolean(declared && isUtf8Label(declared[1]));
  }
  return /\bcharset\s*=\s*utf-8\b/i.test(attrValue(tag, CONTENT_ATTR_REGEX).toLowerCase());
}

function declaredCharsets(tags: string[]): string[] {
  const charsets: string[] = [];
  for (const tag of tags) {
    const direct = attrValue(tag, CHARSET_ATTR_REGEX);
    if (direct) {
      charsets.push(direct.toLowerCase());
      continue;
    }
    if (attrValue(tag, HTTP_EQUIV_ATTR_REGEX).toLowerCase() !== 'content-type') continue;
    const content = attrValue(tag, CONTENT_ATTR_REGEX).toLowerCase();
    const match = content.match(/\bcharset\s*=\s*([^\s;]+)/i);
    if (match?.[1]) charsets.push(match[1].toLowerCase());
  }
  return [...new Set(charsets)];
}

function collectMeta(content: string): Array<{ tag: string; line: number }> {
  const tags: Array<{ tag: string; line: number }> = [];
  const re = new RegExp(META_TAG_REGEX.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    tags.push({ tag: match[0], line: lineNumberAtIndex(content, match.index) });
  }
  return tags;
}

async function checkFavicon(projectPath: string, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.favicon, 'warning', [resolved.errors.join('; ')]);
  const names = await fs.promises.readdir(resolved.landingFolder);
  const indexFile = keitaro
    ? names.includes('index.html')
      ? 'index.html'
      : undefined
    : names.find((file) => file === 'index.html' || file === 'index.php');
  if (!indexFile) {
    return item(STATIC_CHECK_NAMES.favicon, 'failed', [keitaro ? 'Файл index.html не найден' : 'Файл index.html или index.php не найден']);
  }
  const read = await readFileUtf8(path.join(resolved.landingFolder, indexFile));
  if (!read.ok) return item(STATIC_CHECK_NAMES.favicon, 'failed', [`Не удалось прочитать ${indexFile}`]);
  const warnings: string[] = [];
  const linkRe = keitaro
    ? /<link\b[^>]*\brel\s*=\s*["'](?:icon|shortcut icon)["'][^>]*>/i
    : /<link\s+[^>]*rel=["'](?:icon|shortcut icon)["'][^>]*>/i;
  const linkMatch = read.content.match(linkRe);
  const hrefMatch = keitaro
    ? linkMatch?.[0].match(/\bhref\s*=\s*["']([^"']+)["']/i)
    : linkMatch?.[0].match(/href=["']([^"']+)["']/i);
  const faviconPath = hrefMatch?.[1];
  if (!faviconPath) {
    const headIdx = read.content.search(/<head\b/i);
    const suffix = headIdx >= 0 ? formatLinesSuffix([lineNumberAtIndex(read.content, headIdx)]) : '';
    warnings.push(`Тег <link rel='icon'> или <link rel='shortcut icon'> не найден в <head>.${suffix}`);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(faviconPath) || (keitaro && faviconPath.startsWith('//'))) {
    const linkIdx = read.content.search(linkRe);
    const suffix = linkIdx >= 0 ? formatLinesSuffix([lineNumberAtIndex(read.content, linkIdx)]) : '';
    warnings.push(`Фавикон указан как внешний URL (${faviconPath}); проверка файла на диске пропущена.${suffix}`);
  } else {
    const sanitized = faviconPath.split('?')[0];
    let exists = false;
    const rootResolved = safeResolveUnderLanding(resolved.landingFolder, sanitized);
    if (rootResolved && await fileExists(rootResolved)) exists = true;
    else {
      for (const folder of keitaro ? ['assets', 'images', 'img'] : ['img', 'images']) {
        const folderPath = path.resolve(resolved.landingFolder, folder, path.basename(sanitized));
        if (isPathInsideRoot(resolved.landingFolder, folderPath) && await fileExists(folderPath)) {
          exists = true;
          break;
        }
      }
    }
    const ext = path.extname(sanitized).toLowerCase();
    if (!exists || !['.ico', '.png', '.svg', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      const linkIdx = read.content.search(linkRe);
      const suffix = linkIdx >= 0 ? formatLinesSuffix([lineNumberAtIndex(read.content, linkIdx)]) : '';
      warnings.push(`Фавикон указан как ${faviconPath}, но файл отсутствует или имеет недопустимое расширение.${suffix}`);
    }
  }
  return item(STATIC_CHECK_NAMES.favicon, warnings.length ? 'warning' : 'passed', warnings);
}

function fileMarkers(rules: AdminRules): string[] {
  return rules.forbidden_script_markers.filter((marker) => /^[^<>\s]+\.[a-z0-9]+$/i.test(marker));
}

async function checkStealer(projectPath: string, rules: AdminRules): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.stealer, 'failed', [resolved.errors.join('; ')]);
  const indexFile = (await fs.promises.readdir(resolved.landingFolder)).find((file) => file === 'index.html' || file === 'index.php');
  if (!indexFile) return item(STATIC_CHECK_NAMES.stealer, 'failed', ['Файл index.html или index.php не найден']);
  const forbidden = new Set(fileMarkers(rules).map((name) => name.toLowerCase()));
  const errors: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const itemName of await fs.promises.readdir(dir)) {
      const itemPath = path.join(dir, itemName);
      if ((await fs.promises.stat(itemPath)).isDirectory()) await walk(itemPath);
      else if (forbidden.has(itemName.toLowerCase())) {
        errors.push(`Запрещённый файл стиллера: ${relFromLanding(resolved.landingFolder, itemPath)}`);
      }
    }
  };
  await walk(resolved.landingFolder);
  return item(STATIC_CHECK_NAMES.stealer, errors.length ? 'failed' : 'passed', errors);
}

async function checkStyleTags(projectPath: string, keitaro = false): Promise<StaticItem> {
  const errors: string[] = [];
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.style, 'failed', resolved.errors);
  if (keitaro) {
    const indexPath = path.join(resolved.landingFolder, 'index.html');
    if (!(await fileExists(indexPath))) return item(STATIC_CHECK_NAMES.style, 'failed', ['Файл index.html не найден']);
    const read = await readFileUtf8(indexPath);
    if (!read.ok) return item(STATIC_CHECK_NAMES.style, 'failed', ['index.html: не удалось прочитать файл']);
    const lines = linesForRegexMatches(read.content, /<style\b[^>]*>/gi);
    if (lines.length > 0) {
      errors.push(`index.html: запрещён тег <style> (подключайте стили через внешние .css)${formatLinesSuffix(lines)}`);
    }
    return item(STATIC_CHECK_NAMES.style, errors.length ? 'failed' : 'passed', errors);
  }
  await walkFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.php'], async (filePath) => {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      return;
    }
    const lines = linesForRegexMatches(read.content, /<style\b[^>]*>/gi);
    if (lines.length > 0) {
      errors.push(`${rel}: запрещён тег <style> (подключайте стили через внешние .css)${formatLinesSuffix(lines)}`);
    }
  });
  return item(STATIC_CHECK_NAMES.style, errors.length ? 'failed' : 'passed', errors);
}

async function checkLegacy(projectPath: string, rules: AdminRules): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.legacy, 'failed', resolved.errors);
  const errors: string[] = [];
  for (const filePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.php', '.js', '.css'])) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const base = path.basename(filePath).toLowerCase();
    const skipOffer = rules.expectFormMacro && (base === 'index.html' || base === 'index.php');
    for (const macro of rules.forbidden_macros) {
      if (macro === '{offer}' && skipOffer) continue;
      if (!read.content.includes(macro)) continue;
      const lines = linesForSubstring(read.content, macro, 50);
      errors.push(`${rel}: запрещён устаревший макрос ${macro}${formatLinesSuffix(lines)}`);
    }
  }
  return item(STATIC_CHECK_NAMES.legacy, errors.length ? 'failed' : 'passed', errors);
}

async function checkFormMacros(projectPath: string, rules: AdminRules): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.form, 'failed', resolved.errors);
  const errors: string[] = [];
  const indexFiles: string[] = [];
  for (const name of ['index.html', 'index.php']) {
    const filePath = path.join(resolved.landingFolder, name);
    if (await fileExists(filePath)) indexFiles.push(filePath);
  }
  let indexContent = '';
  for (const filePath of indexFiles) {
    const read = await readFileUtf8(filePath);
    if (read.ok) indexContent += read.content;
  }
  const hasForm = indexContent.includes('{{form}}');
  if (rules.expectFormMacro && !hasForm) {
    errors.push('В конфиге expectFormMacro: true, но в index не найден макрос {{form}}');
  }
  if (rules.expectFormMacro && indexContent.includes('{{link}}')) {
    errors.push(`В index при expectFormMacro: true запрещён макрос {{link}}${formatLinesSuffix(linesForSubstring(indexContent, '{{link}}', 50))}`);
  }
  if (rules.expectFormMacro && indexContent.includes('{offer}')) {
    errors.push(
      `В index при expectFormMacro: true не допускается устаревший макрос {offer} (контекст шаблона с {{form}})${formatLinesSuffix(linesForSubstring(indexContent, '{offer}', 50))}`,
    );
  }
  if (!rules.expectFormMacro && hasForm) {
    errors.push('Макрос {{form}} найден в index, а в конфиге expectFormMacro: false');
  }
  if (!rules.expectFormMacro && !indexContent.includes('{{link}}')) {
    errors.push('В конфиге expectFormMacro: false, но в index не найден обязательный макрос {{link}}');
  }
  if (indexFiles.length > 0 && !indexContent.includes('{{aio.visit.fields.offer_name.for_visitors}}')) {
    errors.push('В index не найден обязательный макрос {{aio.visit.fields.offer_name.for_visitors}}');
  }
  return item(STATIC_CHECK_NAMES.form, errors.length ? 'failed' : 'passed', errors);
}

const TRACKER_MACROS = [
  '{{aio:macros:tracker_protection_1}}',
  '{{aio:macros:tracker_protection_2}}',
  '{{aio:macros:tracker_protection_3}}',
];

async function checkTracker(projectPath: string): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.tracker, 'failed', resolved.errors);
  const htmlFiles = await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.html']);
  if (htmlFiles.length === 0) {
    return item(STATIC_CHECK_NAMES.tracker, 'failed', [
      'HTML-файлы не найдены: требуются макросы tracker_protection_1/2/3 в одном файле',
    ]);
  }
  const partial: string[] = [];
  for (const filePath of htmlFiles) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      partial.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const missing = TRACKER_MACROS.filter((macro) => !read.content.includes(macro));
    if (missing.length === 0) return item(STATIC_CHECK_NAMES.tracker, 'passed', []);
    const present = TRACKER_MACROS.filter((macro) => read.content.includes(macro));
    if (present.length > 0) partial.push(`${rel}: найдены ${present.join(', ')}, не хватает ${missing.join(', ')}`);
  }
  if (partial.length > 0) {
    return item(STATIC_CHECK_NAMES.tracker, 'failed', [
      `Ни один HTML-файл не содержит все три макроса tracker_protection. ${partial.join('; ')}`,
    ]);
  }
  return item(STATIC_CHECK_NAMES.tracker, 'failed', [
    `Ни один HTML-файл не содержит макросы ${TRACKER_MACROS.join(', ')} (все три должны быть в одном файле)`,
  ]);
}

async function checkSvg(projectPath: string): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.svg, 'failed', resolved.errors);
  const indexFile = (await fs.promises.readdir(resolved.landingFolder)).find((file) => file === 'index.html' || file === 'index.php');
  if (!indexFile) return item(STATIC_CHECK_NAMES.svg, 'failed', ['Файл index.html или index.php не найден']);
  const indexRead = await readFileUtf8(path.join(resolved.landingFolder, indexFile));
  if (!indexRead.ok) return item(STATIC_CHECK_NAMES.svg, 'failed', [`${indexFile}: не удалось прочитать файл`]);
  const refs = new Set<string>();
  const refRe = /[^\s"'<>]+\.svg(?:\?[^\s"'<>]*)?/gi;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = refRe.exec(indexRead.content)) !== null) refs.add(refMatch[0]);
  if (refs.size === 0) {
    return item(STATIC_CHECK_NAMES.svg, 'failed', [`${indexFile}: не найдено ссылок на SVG с защитным скриптом`]);
  }
  const errors: string[] = [];
  const mismatches: string[] = [];
  let found = false;
  for (const reference of refs) {
    const svgPath = safeResolveUnderLanding(resolved.landingFolder, reference);
    const rel = reference.split('?')[0].replace(/^\.\//, '');
    if (!svgPath || !await fileExists(svgPath)) {
      errors.push(`${indexFile}: SVG из index не найден на диске: ${rel}`);
      continue;
    }
    const read = await readFileUtf8(svgPath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const bodies: string[] = [];
    const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
    let scriptMatch: RegExpExecArray | null;
    while ((scriptMatch = scriptRe.exec(read.content)) !== null) {
      const cdata = scriptMatch[1].match(/<!\[CDATA\[\*\/([\s\S]*?)\/\*\]\]>/);
      if (cdata) bodies.push(cdata[1]);
    }
    const hasMarkers = read.content.includes('checkProtection_v2') || read.content.includes('landProtection');
    if (bodies.length === 0 && !hasMarkers) {
      mismatches.push(`${rel}: SVG подключён в ${indexFile}, но не содержит защитный скрипт`);
      continue;
    }
    const exact = bodies.some(
      (body) => crypto.createHash('sha256').update(body, 'utf8').digest('hex') === EXPECTED_SVG_SCRIPT_SHA256,
    );
    if (exact) {
      found = true;
      continue;
    }
    mismatches.push(`${rel}: защитный скрипт найден, но его содержимое отличается от эталонного`);
  }
  if (!found) {
    if (mismatches.length) errors.push(mismatches.join('; '));
    errors.push(`Ни один SVG, подключённый в ${indexFile}, не содержит требуемый защитный скрипт`);
  }
  return item(STATIC_CHECK_NAMES.svg, errors.length ? 'failed' : 'passed', errors);
}

function hasVersionCacheBusterQuery(fullRef: string): boolean {
  const noHash = fullRef.split('#')[0];
  const q = noHash.indexOf('?');
  if (q < 0) return false;
  return /(?:^|[&])v(?:=|(?=&)|$)/.test(noHash.slice(q + 1));
}

function isExternalOrIgnored(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('#')) return true;
  return false;
}

async function checkCacheBuster(projectPath: string): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.cache, 'failed', resolved.errors);
  const errors: string[] = [];
  const resourceExt =
    'png|jpe?g|webp|gif|svg|avif|bmp|ico|mp4|webm|m4v|mov|ogv|mp3|wav|m4a|ogg|flac|woff2?|ttf|otf|eot|pdf';
  const push = (rel: string, content: string, refs: Array<{ value: string; index: number }>) => {
    const linesByValue = new Map<string, Set<number>>();
    for (const ref of refs) {
      if (isExternalOrIgnored(ref.value.split('#')[0].split('?')[0])) continue;
      if (safeResolveUnderLanding(resolved.landingFolder, ref.value) == null) continue;
      if (!hasVersionCacheBusterQuery(ref.value)) continue;
      const bucket = linesByValue.get(ref.value) ?? new Set<number>();
      bucket.add(lineNumberAtIndex(content, ref.index));
      linesByValue.set(ref.value, bucket);
    }
    for (const [value, lines] of linesByValue) {
      errors.push(
        `${rel}: в относительном пути к ресурсу запрещён cache-buster «?v» (проблемы Docker/архива): «${value}»${formatLinesSuffix([...lines].sort((a, b) => a - b))}`,
      );
    }
  };
  for (const filePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.php'])) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const refs: Array<{ value: string; index: number }> = [];
    const re = /(?:href|src)\s*=\s*(["'])((?:(?!\1).)*)\1/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(read.content)) !== null) refs.push({ value: match[2].trim(), index: match.index });
    push(rel, read.content, refs);
  }
  for (const filePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.css'])) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    push(rel, read.content, collectCssRefs(read.content));
  }
  const jsRe = new RegExp(`(['"\`])([^'"\`\\r\\n]*?\\.(?:${resourceExt})(?:\\?[^'"\`\\r\\n]*)?)\\1`, 'gi');
  for (const filePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.js'])) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const refs: Array<{ value: string; index: number }> = [];
    jsRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = jsRe.exec(read.content)) !== null) refs.push({ value: match[2].trim(), index: match.index });
    push(rel, read.content, refs);
  }
  return item(STATIC_CHECK_NAMES.cache, errors.length ? 'failed' : 'passed', errors);
}

function collectCssRefs(content: string): Array<{ value: string; index: number }> {
  const refs: Array<{ value: string; index: number }> = [];
  const urlRe = /url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"\s][^)]*?))\s*\)/g;
  const importRe = /@import\s+(?:url\(\s*)?(?:'([^']*)'|"([^"]*)")\s*\)?/g;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(content)) !== null) {
    refs.push({ value: (match[1] ?? match[2] ?? match[3] ?? '').trim(), index: match.index });
  }
  while ((match = importRe.exec(content)) !== null) {
    refs.push({ value: (match[1] ?? match[2] ?? '').trim(), index: match.index });
  }
  return refs;
}

async function checkLargeScripts(projectPath: string, rules: AdminRules, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.scripts, 'failed', resolved.errors);
  const errors: string[] = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  if (keitaro) {
    const indexPath = path.join(resolved.landingFolder, 'index.html');
    if (!(await fileExists(indexPath))) return item(STATIC_CHECK_NAMES.scripts, 'failed', ['Файл index.html не найден']);
    const read = await readFileUtf8(indexPath);
    if (!read.ok) return item(STATIC_CHECK_NAMES.scripts, 'failed', ['index.html: не удалось прочитать файл']);
    scriptRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = scriptRe.exec(read.content)) !== null) {
      if (/class=["'].*\bwhitelist\b.*["']/.test(match[1])) continue;
      const lines = match[2].split('\n').filter((line) => line.trim().length > 0);
      if (lines.length > rules.inline_script_max_nonempty_lines) {
        errors.push(
          `index.html: встроенный <script> без class="whitelist" содержит более ${rules.inline_script_max_nonempty_lines} непустых строк (${lines.length})${formatLinesSuffix([lineNumberAtIndex(read.content, match.index)])}`,
        );
      }
    }
    return item(STATIC_CHECK_NAMES.scripts, errors.length ? 'failed' : 'passed', errors);
  }
  await walkFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.php'], async (filePath) => {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      return;
    }
    scriptRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = scriptRe.exec(read.content)) !== null) {
      if (/class=["'].*\bwhitelist\b.*["']/.test(match[1])) continue;
      const lines = match[2].split('\n').filter((line) => line.trim().length > 0);
      if (lines.length > rules.inline_script_max_nonempty_lines) {
        errors.push(
          `${rel}: встроенный <script> без class="whitelist" содержит более ${rules.inline_script_max_nonempty_lines} непустых строк (${lines.length})${formatLinesSuffix([lineNumberAtIndex(read.content, match.index)])}`,
        );
      }
    }
  });
  return item(STATIC_CHECK_NAMES.scripts, errors.length ? 'failed' : 'passed', errors);
}

async function checkCss(projectPath: string, rules: AdminRules): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.css, 'failed', [resolved.errors.join('; ')]);
  const warnings: string[] = [];
  const errors: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const itemName of await fs.promises.readdir(dir)) {
      const itemPath = path.join(dir, itemName);
      const stats = await fs.promises.stat(itemPath);
      if (stats.isDirectory()) await walk(itemPath);
      else if (path.extname(itemPath).toLowerCase() === '.css') {
        const sizeKb = stats.size / 1024;
        const rel = relFromLanding(resolved.landingFolder, itemPath);
        if (sizeKb >= rules.css_ok_kb && sizeKb <= rules.css_failed_kb) {
          warnings.push(`${rel} — ${sizeKb.toFixed(2)} KB (допустимо до ${rules.css_ok_kb} KB без предупреждения)`);
        } else if (sizeKb > rules.css_failed_kb) {
          errors.push(`${rel} — ${sizeKb.toFixed(2)} KB (лимит ${rules.css_failed_kb} KB)`);
        }
      }
    }
  };
  await walk(resolved.landingFolder);
  if (errors.length) return item(STATIC_CHECK_NAMES.css, 'failed', [`CSS превышает ${rules.css_failed_kb} KB: ${errors.join('; ')}`]);
  if (warnings.length) {
    return item(STATIC_CHECK_NAMES.css, 'warning', [`CSS ${rules.css_ok_kb}–${rules.css_failed_kb} KB (предупреждение): ${warnings.join('; ')}`]);
  }
  return item(STATIC_CHECK_NAMES.css, 'passed', []);
}

async function checkUnwanted(projectPath: string, rules: AdminRules, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.unwanted, 'failed', resolved.errors);
  const errors: string[] = [];
  if (keitaro) {
    const patterns = [
      { name: 'object', regex: /<object\b[^>]*>/gi },
      { name: 'iframe', regex: /<iframe\b[^>]*>/gi },
      { name: 'embed', regex: /<embed\b[^>]*>/gi },
      { name: 'noscript', regex: /<noscript\b[^>]*>/gi },
      { name: 'form', regex: /<form\b[^>]*>/gi },
      { name: 'onload attribute', regex: /\bonload\s*=/gi },
      { name: 'onerror attribute', regex: /\bonerror\s*=/gi },
    ];
    for (const file of await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.htm', '.svg'])) {
      const rel = relFromLanding(resolved.landingFolder, file);
      const read = await readFileUtf8(file);
      if (!read.ok) {
        errors.push(`${rel}: не удалось прочитать файл`);
        continue;
      }
      for (const pattern of patterns) {
        pattern.regex.lastIndex = 0;
        if (!pattern.regex.test(read.content)) continue;
        const lines = linesForRegexMatches(read.content, pattern.regex);
        errors.push(`${rel}: запрещённый элемент — ${pattern.name}${formatLinesSuffix(lines)}`);
      }
      if (path.extname(file).toLowerCase() === '.svg' && /<script\b/i.test(read.content)) {
        const lines = linesForRegexMatches(read.content, /<script\b/gi);
        errors.push(`${rel}: запрещённый элемент — script${formatLinesSuffix(lines)}`);
      }
    }
    return item(STATIC_CHECK_NAMES.unwanted, errors.length ? 'failed' : 'passed', errors);
  }
  const allowedObjects = [
    /<object[^>]*data="(?:img|images)\/secimg\.svg\?o=\{offer_id}&l=\{landing_id}"[^>]*>/i,
    /<img[^>]*src="(?:img|images)\/secimg\.svg"[^>]*>/i,
    /<object[^>]*type="image\/svg\+xml"[^>]*>/i,
  ];
  const patterns = rules.forbidden_script_markers
    .filter((marker) => marker.startsWith('<') || marker === 'onload=' || marker === 'base64,')
    .map((marker) => {
      if (marker === 'onload=') return { name: 'onload attribute', regex: /\bonload=["'].*?["']/gi };
      if (marker === 'base64,') return { name: 'base64 string', regex: /base64,/gi };
      const tag = marker.slice(1);
      return { name: tag, regex: new RegExp(`<${tag}\\b[^>]*>`, 'gi') };
    });
  for (const file of await getAllFilesByExtensionsAsync(resolved.landingFolder, ['.html', '.php'])) {
    const rel = relFromLanding(resolved.landingFolder, file);
    const read = await readFileUtf8(file);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    let content = read.content.replace(/<svg[\s\S]*?<\/svg>/gi, '');
    content = allowedObjects.reduce((acc, allowed) => acc.replace(allowed, ''), content);
    for (const pattern of patterns) {
      pattern.regex.lastIndex = 0;
      if (!pattern.regex.test(content)) continue;
      pattern.regex.lastIndex = 0;
      const lines = linesForRegexMatches(content, pattern.regex);
      errors.push(`${rel}: запрещённый элемент — ${pattern.name}${formatLinesSuffix(lines)}`);
    }
  }
  return item(STATIC_CHECK_NAMES.unwanted, errors.length ? 'failed' : 'passed', errors);
}

async function checkBase64(projectPath: string, rules: AdminRules, keitaro = false): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.base64, 'failed', resolved.errors);
  const errors: string[] = [];
  const patterns = keitaro
    ? [
        { name: 'base64', regex: /base64,/gi },
        { name: 'atob', regex: /\batob\b/gi },
      ]
    : [
        rules.forbidden_script_markers.includes('base64,') ? { name: 'base64', regex: /base64,/gi } : null,
        rules.forbidden_script_markers.includes('atob') ? { name: 'atob', regex: /\batob\b/gi } : null,
      ].filter((pattern): pattern is { name: string; regex: RegExp } => pattern != null);
  const extensions = keitaro ? ['.html', '.htm', '.php', '.js', '.mjs', '.css', '.svg'] : ['.html', '.php', '.js', '.css'];
  for (const file of await getAllFilesByExtensionsAsync(resolved.landingFolder, extensions)) {
    const rel = relFromLanding(resolved.landingFolder, file);
    const read = await readFileUtf8(file);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    for (const pattern of patterns) {
      pattern.regex.lastIndex = 0;
      if (!pattern.regex.test(read.content)) continue;
      pattern.regex.lastIndex = 0;
      errors.push(`${rel} содержит использование ${pattern.name}${formatLinesSuffix(linesForRegexMatches(read.content, pattern.regex))}`);
    }
  }
  return item(STATIC_CHECK_NAMES.base64, errors.length ? 'failed' : 'passed', errors);
}

async function checkCdn(projectPath: string): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.cdn, 'failed', resolved.errors);
  const errors: string[] = [];
  const styleExt = ['.css', '.scss', '.sass', '.less'];
  const scriptExt = ['.js', '.mjs', '.cjs', '.ts'];
  const resourceExt =
    'png|jpe?g|webp|gif|svg|avif|bmp|ico|mp4|webm|m4v|mov|ogv|mp3|wav|m4a|ogg|flac|woff2?|ttf|otf|eot|pdf';
  const jsRe = new RegExp(`(['"\`])([^'"\`\\r\\n]*?\\.(?:${resourceExt})(?:\\?[^'"\`\\r\\n]*)?)\\1`, 'gi');
  for (const filePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, [...styleExt, ...scriptExt])) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    const ext = path.extname(filePath).toLowerCase();
    let refs: Array<{ value: string; index: number }>;
    if (styleExt.includes(ext)) refs = collectCssRefs(read.content);
    else {
      refs = [];
      jsRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = jsRe.exec(read.content)) !== null) refs.push({ value: match[2].trim(), index: match.index });
    }
    const linesByPath = new Map<string, Set<number>>();
    for (const ref of refs) {
      if (isExternalOrIgnored(ref.value) || ref.value.startsWith('{{cdn}}/')) continue;
      const bucket = linesByPath.get(ref.value) ?? new Set<number>();
      bucket.add(lineNumberAtIndex(read.content, ref.index));
      linesByPath.set(ref.value, bucket);
    }
    for (const [value, lines] of linesByPath) {
      errors.push(
        `${rel}: ссылка «${value}» не начинается с «{{cdn}}/»${formatLinesSuffix([...lines].sort((a, b) => a - b))}`,
      );
    }
  }
  return item(STATIC_CHECK_NAMES.cdn, errors.length ? 'failed' : 'passed', errors);
}

async function walkAllFiles(dir: string, files: string[]): Promise<void> {
  let items: string[];
  try {
    items = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  for (const name of items) {
    const filePath = path.join(dir, name);
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(filePath);
    } catch {
      continue;
    }
    if (stats.isDirectory()) await walkAllFiles(filePath, files);
    else files.push(filePath);
  }
}

async function checkKeitaroProtection(projectPath: string): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(KEITARO_CHECK_NAMES.protection, 'failed', resolved.errors);
  const errors: string[] = [];
  const files: string[] = [];
  await walkAllFiles(resolved.landingFolder, files);
  const scanExt = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.svg']);
  let hasIndexHtml = false;
  for (const filePath of files) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const base = path.basename(filePath);
    const lower = base.toLowerCase();
    if (FORBIDDEN_STEALER_NAMES.has(lower)) {
      errors.push(`Запрещённые файлы стиллера: ${rel}`);
    } else if (PROTECTION_NAME.test(base)) {
      errors.push(`Защитный SVG больше не нужен: ${rel}`);
    }
    if (lower === 'index.html') hasIndexHtml = true;
    if (!scanExt.has(path.extname(filePath).toLowerCase())) continue;
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    if (PROTECTION_REF.test(read.content)) {
      errors.push(`${rel}: защитный SVG больше не нужен`);
    }
  }
  if (!hasIndexHtml) errors.push('Файл index.html не найден');
  return item(KEITARO_CHECK_NAMES.protection, errors.length ? 'failed' : 'passed', errors);
}

async function checkKeitaroMacros(projectPath: string, kind: 'landing' | 'offer'): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(KEITARO_CHECK_NAMES.macros, 'failed', resolved.errors);
  const errors: string[] = [];
  const indexPath = path.join(resolved.landingFolder, 'index.html');
  const indexRead = await readFileUtf8(indexPath);
  if (!indexRead.ok) return item(KEITARO_CHECK_NAMES.macros, 'failed', ['Файл index.html не найден']);
  const html = indexRead.content;
  const spanIndex = html.indexOf(KEITARO_HIDDEN_SPAN);
  const bodyClose = html.toLowerCase().lastIndexOf('</body>');
  if (spanIndex < 0) {
    errors.push(`В index.html нет обязательной строки ${KEITARO_HIDDEN_SPAN}`);
  } else if (bodyClose < 0 || spanIndex > bodyClose) {
    errors.push('Скрытая строка макросов Кейтаро должна стоять перед </body>');
  }
  const withoutHidden = spanIndex >= 0 ? html.replace(KEITARO_HIDDEN_SPAN, '') : html;
  const hasOffer = KEITARO_OFFER_MACRO.test(withoutHidden);
  const hasForm = withoutHidden.includes(KEITARO_FORM_MACRO);
  if (kind === 'offer') {
    if (!hasForm) errors.push('На странице оффера нет макроса {_form}');
    if (hasOffer) errors.push('На странице оффера не должно быть перехода {offer}/{offer:…}');
  } else if (hasOffer && hasForm) {
    errors.push('На странице одновременно есть переход на оффер и {_form}');
  } else if (!hasOffer && !hasForm) {
    errors.push('На странице нет ни {offer}/{offer:…}, ни {_form}');
  }
  const scanExt = new Set(['.html', '.css', '.js']);
  const files: string[] = [];
  await walkAllFiles(resolved.landingFolder, files);
  for (const filePath of files) {
    if (!scanExt.has(path.extname(filePath).toLowerCase())) continue;
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    if (read.content.includes('{link}')) {
      errors.push(`${rel}: запрещён макрос {link}${formatLinesSuffix(linesForSubstring(read.content, '{link}', 50))}`);
    }
    if (read.content.includes('{{')) {
      errors.push(`${rel}: запрещены макросы AIO${formatLinesSuffix(linesForSubstring(read.content, '{{', 50))}`);
    }
  }
  return item(KEITARO_CHECK_NAMES.macros, errors.length ? 'failed' : 'passed', errors);
}

async function checkSuspicious(projectPath: string): Promise<StaticItem> {
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(KEITARO_CHECK_NAMES.suspicious, 'failed', resolved.errors);
  const errors: string[] = [];
  const scanExt = ['.html', '.htm', '.js', '.mjs', '.css', '.svg', '.php'];
  for (const filePath of await getAllFilesByExtensionsAsync(resolved.landingFolder, scanExt)) {
    const rel = relFromLanding(resolved.landingFolder, filePath);
    const read = await readFileUtf8(filePath);
    if (!read.ok) {
      errors.push(`${rel}: не удалось прочитать файл`);
      continue;
    }
    for (const pattern of SUSPICIOUS_PATTERNS) {
      if (!pattern.regex.test(read.content)) continue;
      const lines = linesForRegexMatches(read.content, pattern.regex);
      errors.push(`${rel}: ${pattern.name}${formatLinesSuffix(lines)}`);
    }
    const fromCharCodeCount = (read.content.match(/\bfromCharCode\s*\(/gi) || []).length;
    if (fromCharCodeCount >= FROM_CHAR_CODE_LIMIT) {
      errors.push(`${rel}: частое использование fromCharCode (${fromCharCodeCount})`);
    }
  }
  return item(KEITARO_CHECK_NAMES.suspicious, errors.length ? 'failed' : 'passed', errors);
}

export function failedSplitCheck(message: string): StaticItem {
  return item(STATIC_CHECK_NAMES.split, 'failed', [message]);
}

function missingSplitMacro(content: string, macro: string): string {
  return `В index не найден обязательный макрос ${macro}${formatLinesSuffix(linesForSubstring(content, macro, 50))}`;
}

/** Deterministic token check on the merged landing index. Subtitle is optional and never fails the check. */
export async function checkRequiredSplits(projectPath: string | null): Promise<StaticItem> {
  if (!projectPath) return failedSplitCheck(MERGED_SPLIT_UNAVAILABLE);
  const resolved = resolveLandingFolder(projectPath);
  if (!resolved.ok) return item(STATIC_CHECK_NAMES.split, 'failed', resolved.errors);
  const indexFiles: string[] = [];
  for (const name of ['index.html', 'index.php']) {
    const filePath = path.join(resolved.landingFolder, name);
    if (await fileExists(filePath)) indexFiles.push(filePath);
  }
  let indexContent = '';
  for (const filePath of indexFiles) {
    const read = await readFileUtf8(filePath);
    if (read.ok) indexContent += read.content;
  }
  const errors: string[] = [];
  if (indexFiles.length === 0) {
    errors.push('Файл index.html или index.php не найден');
  }
  if (!indexContent.includes(SPLIT_TITLE)) errors.push(missingSplitMacro(indexContent, SPLIT_TITLE));
  if (!indexContent.includes(SPLIT_BANNER)) errors.push(missingSplitMacro(indexContent, SPLIT_BANNER));
  return item(STATIC_CHECK_NAMES.split, errors.length ? 'failed' : 'passed', errors);
}
