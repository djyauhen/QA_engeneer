import fs from 'fs';
import os from 'os';
import path from 'path';
import { defaultRules } from '../src/rules/rules';
import { KEITARO_CHECK_NAMES, STATIC_CHECK_NAMES, runStaticChecks } from '../src/static/static-checks';

const HIDDEN = '<span style="display:none">{_fbclid} {offer} {_offer_value:brand_name}</span>';

function createProject(): {
  root: string;
  landing: string;
  write: (rel: string, data: string | Buffer) => void;
  remove: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-kt-static-'));
  const landing = path.join(root, 'landing');
  fs.mkdirSync(landing);
  return {
    root,
    landing,
    write(rel, data) {
      const target = path.join(landing, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    },
    remove() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function validIndex(extra = ''): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="icon" href="./favicon.ico"></head><body>${extra}<a href="{offer}">Go</a>${HIDDEN}</body></html>`;
}

async function keitaroItems(root: string, keitaroKind: 'landing' | 'offer' = 'landing') {
  return runStaticChecks(root, defaultRules(), { profile: 'keitaro', keitaroKind });
}

function named(items: Awaited<ReturnType<typeof runStaticChecks>>, name: string) {
  return items.find((item) => item.name === name);
}

function texts(item: { findings: Array<{ text: string }> } | undefined): string {
  return item?.findings.map((finding) => finding.text).join('\n') ?? '';
}

describe('keitaro static checks', () => {
  it('accepts a landing with assets and a root favicon, and rejects index.php', async () => {
    const ok = createProject();
    const php = createProject();
    try {
      ok.write('index.html', validIndex());
      ok.write('assets/style.abc.css', 'body{}');
      ok.write('favicon.ico', Buffer.alloc(8));
      const passed = await keitaroItems(ok.root);
      expect(named(passed, STATIC_CHECK_NAMES.structure)?.status).toBe('passed');
      expect(passed.filter((item) => item.status === 'failed').map((item) => item.name)).toEqual([]);

      php.write('index.php', validIndex());
      const failed = named(await keitaroItems(php.root), STATIC_CHECK_NAMES.structure);
      expect(failed?.status).toBe('failed');
      expect(texts(failed)).toContain('index.html');
    } finally {
      ok.remove();
      php.remove();
    }
  });

  it('fails any PHP file or PHP tag, including in CSS', async () => {
    const project = createProject();
    try {
      project.write('index.html', validIndex('<?php echo 1; ?>'));
      project.write('favicon.ico', 'ico');
      project.write('css/app.css', 'body{}');
      const tagged = named(await keitaroItems(project.root), STATIC_CHECK_NAMES.php);
      expect(tagged?.status).toBe('failed');
      expect(texts(tagged)).toContain('PHP');

      project.write('index.html', validIndex());
      project.write('js/legacy.php', 'echo 1;');
      const file = named(await keitaroItems(project.root), STATIC_CHECK_NAMES.php);
      expect(file?.status).toBe('failed');
      expect(texts(file)).toContain('js/legacy.php');
    } finally {
      project.remove();
    }
  });

  it('requires the hidden Keitaro macros and xor of offer vs {_form}', async () => {
    const missing = createProject();
    const both = createProject();
    const offer = createProject();
    const aio = createProject();
    try {
      missing.write('index.html', '<html><body><a href="{offer}">Go</a></body></html>');
      missing.write('favicon.ico', 'ico');
      const noSpan = named(await keitaroItems(missing.root), KEITARO_CHECK_NAMES.macros);
      expect(noSpan?.status).toBe('failed');
      expect(texts(noSpan)).toContain('display:none');

      both.write('index.html', `<html><body><a href="{offer}">Go</a>{_form}${HIDDEN}</body></html>`);
      both.write('favicon.ico', 'ico');
      expect(named(await keitaroItems(both.root), KEITARO_CHECK_NAMES.macros)?.status).toBe('failed');

      offer.write('index.html', `<html><body><a href="{offer:lead}">Go</a>${HIDDEN}</body></html>`);
      offer.write('favicon.ico', 'ico');
      expect(named(await keitaroItems(offer.root), KEITARO_CHECK_NAMES.macros)?.status).toBe('passed');

      aio.write('index.html', validIndex());
      aio.write('favicon.ico', 'ico');
      aio.write('assets/style.css', 'body{background:url({{cdn}}/a.png)}');
      const aioMacros = named(await keitaroItems(aio.root), KEITARO_CHECK_NAMES.macros);
      expect(aioMacros?.status).toBe('failed');
      expect(texts(aioMacros)).toContain('AIO');
    } finally {
      missing.remove();
      both.remove();
      offer.remove();
      aio.remove();
    }
  });

  it('does not treat a path that leaves the landing as a found file', async () => {
    const project = createProject();
    try {
      project.write(
        'index.html',
        `<html><body><link rel="shortcut icon" href="../../outside.ico"><script src="../../outside.js"></script>${HIDDEN}<a href="{offer}">Go</a></body></html>`,
      );
      const items = await keitaroItems(project.root);
      const linked = named(items, STATIC_CHECK_NAMES.linked);
      const favicon = named(items, STATIC_CHECK_NAMES.favicon);
      expect(linked?.status).toBe('failed');
      expect(texts(linked)).toContain('../../outside.js');
      expect(texts(linked)).toContain('недопустимый путь');
      expect(favicon?.status).toBe('warning');
    } finally {
      project.remove();
    }
  });

  it('finds a favicon in assets and warns when the icon link is missing', async () => {
    const withAsset = createProject();
    const missing = createProject();
    try {
      withAsset.write('index.html', `<link rel="icon" href="./favicon.ico">${HIDDEN}<a href="{offer}">Go</a>`);
      withAsset.write('assets/favicon.ico', Buffer.alloc(8));
      expect(named(await keitaroItems(withAsset.root), STATIC_CHECK_NAMES.favicon)?.status).toBe('passed');

      missing.write('index.html', `<html><body>страница${HIDDEN}<a href="{offer}">Go</a></body></html>`);
      missing.write('images/photo.webp', Buffer.alloc(32));
      const items = await keitaroItems(missing.root);
      expect(named(items, STATIC_CHECK_NAMES.favicon)?.status).toBe('warning');
      expect(named(items, STATIC_CHECK_NAMES.structure)?.status).toBe('passed');
    } finally {
      withAsset.remove();
      missing.remove();
    }
  });

  it('forbids a protective SVG and still flags iframe and object', async () => {
    const project = createProject();
    try {
      project.write('index.html', `<html><body>ok${HIDDEN}<a href="{offer}">Go</a></body></html>`);
      project.write('favicon.ico', 'ico');
      let items = await keitaroItems(project.root);
      expect(named(items, KEITARO_CHECK_NAMES.protection)?.status).toBe('passed');
      expect(named(items, STATIC_CHECK_NAMES.unwanted)?.status).toBe('passed');

      project.write(
        'index.html',
        `<html><body><object type="image/svg+xml" data="./images/imgsec.svg?o={offer_id}&l={landing_id}"></object>${HIDDEN}<a href="{offer}">Go</a></body></html>`,
      );
      project.write('images/imgsec.svg', '<svg><script>ok</script></svg>');
      items = await keitaroItems(project.root);
      expect(named(items, KEITARO_CHECK_NAMES.protection)?.status).toBe('failed');
      expect(texts(named(items, KEITARO_CHECK_NAMES.protection))).toContain('больше не нужен');
      expect(named(items, STATIC_CHECK_NAMES.unwanted)?.status).toBe('failed');
      expect(texts(named(items, STATIC_CHECK_NAMES.unwanted))).toContain('object');

      project.write('index.html', `<html><body><iframe></iframe>${HIDDEN}<a href="{offer}">Go</a></body></html>`);
      expect(texts(named(await keitaroItems(project.root), STATIC_CHECK_NAMES.unwanted))).toContain('iframe');
    } finally {
      project.remove();
    }
  });

  it('fails secimg.svg and forbidden stealer names', async () => {
    const project = createProject();
    try {
      project.write('index.html', validIndex());
      project.write('favicon.ico', 'ico');
      project.write('images/secimg.svg', '<svg></svg>');
      const secimg = named(await keitaroItems(project.root), KEITARO_CHECK_NAMES.protection);
      expect(secimg?.status).toBe('failed');
      expect(texts(secimg)).toContain('secimg.svg');

      project.write('images/sec-img.svg', '<svg></svg>');
      const forbidden = named(await keitaroItems(project.root), KEITARO_CHECK_NAMES.protection);
      expect(forbidden?.status).toBe('failed');
      expect(texts(forbidden)).toContain('sec-img.svg');
    } finally {
      project.remove();
    }
  });

  it('allows jsdelivr and fonts.googleapis.com and rejects a lookalike host', async () => {
    const project = createProject();
    try {
      project.write(
        'index.html',
        [
          '<script src="https://cdn.jsdelivr.net/npm/jquery"></script>',
          '<link href="https://fonts.googleapis.com/css?family=Roboto">',
          '<link href="https://fonts.googleapis.com.evil.com/a.css">',
          '<script src="https://code.jquery.com/jquery-3.7.1.min.js"></script>',
          '<script src="//code.jquery.com/jquery-3.7.1.min.js"></script>',
          '<script src="https://code.jquery.com.evil.com/jquery-3.7.1.min.js"></script>',
          HIDDEN,
          '<a href="{offer}">Go</a>',
        ].join('\n'),
      );
      project.write('favicon.ico', 'ico');
      const external = named(await keitaroItems(project.root), STATIC_CHECK_NAMES.external);
      const text = texts(external);
      expect(external?.status).toBe('failed');
      expect(text).not.toContain('cdn.jsdelivr.net/npm/jquery');
      expect(text).toContain('fonts.googleapis.com.evil.com');
      expect(text).toContain('code.jquery.com.evil.com');
    } finally {
      project.remove();
    }
  });

  it('ignores version-like numbers and dates inside script, and fails a visible date', async () => {
    const clean = createProject();
    const dirty = createProject();
    try {
      clean.write('index.html', `<p>build 1.10.24</p><script>May 5, 2024</script>${HIDDEN}<a href="{offer}">Go</a>`);
      clean.write('favicon.ico', 'ico');
      expect(named(await keitaroItems(clean.root), STATIC_CHECK_NAMES.dates)?.status).toBe('passed');

      dirty.write('index.html', `<p>день 12/05/2024</p>${HIDDEN}<a href="{offer}">Go</a>`);
      dirty.write('favicon.ico', 'ico');
      const failed = named(await keitaroItems(dirty.root), STATIC_CHECK_NAMES.dates);
      expect(failed?.status).toBe('failed');
      expect(texts(failed)).toContain('12/05/2024');
    } finally {
      clean.remove();
      dirty.remove();
    }
  });

  it('warns at 150 KB, fails at 250 KB and avif, and skips a large GIF', async () => {
    const warn = createProject();
    const big = createProject();
    const avif = createProject();
    const gif = createProject();
    try {
      warn.write('index.html', validIndex());
      warn.write('favicon.ico', 'ico');
      warn.write('images/pic.jpg', Buffer.alloc(150 * 1024));
      expect(named(await keitaroItems(warn.root), STATIC_CHECK_NAMES.images)?.status).toBe('warning');

      big.write('index.html', validIndex());
      big.write('favicon.ico', 'ico');
      big.write('images/big.jpg', Buffer.alloc(250 * 1024));
      expect(named(await keitaroItems(big.root), STATIC_CHECK_NAMES.images)?.status).toBe('failed');

      avif.write('index.html', validIndex());
      avif.write('favicon.ico', 'ico');
      avif.write('images/big.avif', Buffer.alloc(250 * 1024));
      expect(named(await keitaroItems(avif.root), STATIC_CHECK_NAMES.images)?.status).toBe('failed');

      gif.write('index.html', validIndex());
      gif.write('favicon.ico', 'ico');
      gif.write('images/big.gif', Buffer.alloc(300 * 1024));
      expect(named(await keitaroItems(gif.root), STATIC_CHECK_NAMES.images)?.status).toBe('passed');
    } finally {
      warn.remove();
      big.remove();
      avif.remove();
      gif.remove();
    }
  });

  it('fails a long inline script without whitelist and a style tag', async () => {
    const bad = createProject();
    const ok = createProject();
    const styled = createProject();
    try {
      const body = Array.from({ length: 11 }, (_, index) => `line ${index}`).join('\n');
      bad.write('index.html', `<script>\n${body}\n</script>${HIDDEN}<a href="{offer}">Go</a>`);
      bad.write('favicon.ico', 'ico');
      expect(named(await keitaroItems(bad.root), STATIC_CHECK_NAMES.scripts)?.status).toBe('failed');

      ok.write('index.html', `<script class="whitelist">\n${body}\n</script>${HIDDEN}<a href="{offer}">Go</a>`);
      ok.write('favicon.ico', 'ico');
      expect(named(await keitaroItems(ok.root), STATIC_CHECK_NAMES.scripts)?.status).toBe('passed');

      styled.write('index.html', `<html><head><style>body{}</style></head><body>${HIDDEN}<a href="{offer}">Go</a></body></html>`);
      styled.write('favicon.ico', 'ico');
      expect(named(await keitaroItems(styled.root), STATIC_CHECK_NAMES.style)?.status).toBe('failed');
    } finally {
      bad.remove();
      ok.remove();
      styled.remove();
    }
  });

  it('fails script and onload in SVG, eval, clipboard, and an external SVG link', async () => {
    const clean = createProject();
    const dirty = createProject();
    try {
      clean.write('index.html', validIndex());
      clean.write('favicon.ico', 'ico');
      clean.write('images/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      const cleanItems = await keitaroItems(clean.root);
      expect(named(cleanItems, STATIC_CHECK_NAMES.unwanted)?.status).toBe('passed');
      expect(named(cleanItems, KEITARO_CHECK_NAMES.suspicious)?.status).toBe('passed');
      expect(named(cleanItems, STATIC_CHECK_NAMES.external)?.status).toBe('passed');

      dirty.write('index.html', validIndex());
      dirty.write('favicon.ico', 'ico');
      dirty.write(
        'images/icon.svg',
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>eval(1)</script></svg>',
      );
      dirty.write('js/script.js', "navigator.clipboard.writeText('x');");
      dirty.write('images/link.svg', '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example/x">x</a></svg>');
      dirty.write('images/payload.svg', "<svg>atob('YQ==')</svg>");
      const dirtyItems = await keitaroItems(dirty.root);
      expect(named(dirtyItems, STATIC_CHECK_NAMES.unwanted)?.status).toBe('failed');
      expect(texts(named(dirtyItems, STATIC_CHECK_NAMES.unwanted))).toContain('script');
      expect(texts(named(dirtyItems, STATIC_CHECK_NAMES.unwanted))).toContain('onload');
      expect(named(dirtyItems, KEITARO_CHECK_NAMES.suspicious)?.status).toBe('failed');
      expect(texts(named(dirtyItems, KEITARO_CHECK_NAMES.suspicious))).toContain('динамическое выполнение кода');
      expect(texts(named(dirtyItems, KEITARO_CHECK_NAMES.suspicious))).toContain('буфером обмена');
      expect(named(dirtyItems, STATIC_CHECK_NAMES.external)?.status).toBe('failed');
      expect(texts(named(dirtyItems, STATIC_CHECK_NAMES.external))).toContain('evil.example');
      expect(named(dirtyItems, STATIC_CHECK_NAMES.base64)?.status).toBe('failed');
      expect(texts(named(dirtyItems, STATIC_CHECK_NAMES.base64))).toContain('atob');
    } finally {
      clean.remove();
      dirty.remove();
    }
  });

  it('fails a protective SVG reference in JS and ignores ordinary submit handlers', async () => {
    const project = createProject();
    try {
      project.write('index.html', validIndex());
      project.write('favicon.ico', 'ico');
      project.write('js/script.js', "const src = 'images/imgsec.svg';");
      const protection = named(await keitaroItems(project.root), KEITARO_CHECK_NAMES.protection);
      expect(protection?.status).toBe('failed');
      expect(texts(protection)).toContain('js/script.js');

      project.write('js/script.js', "form.addEventListener('submit', () => {}); node.innerHTML = '2026';");
      expect(named(await keitaroItems(project.root), KEITARO_CHECK_NAMES.suspicious)?.status).toBe('passed');
    } finally {
      project.remove();
    }
  });

  it('fails when css is a file instead of a directory', async () => {
    const project = createProject();
    try {
      project.write('index.html', validIndex());
      project.write('favicon.ico', 'ico');
      project.write('css', 'это файл, не каталог');
      const structure = named(await keitaroItems(project.root), STATIC_CHECK_NAMES.structure);
      expect(structure?.status).toBe('failed');
      expect(texts(structure)).toContain('ожидался каталог');
    } finally {
      project.remove();
    }
  });

  it('checks offer pages with the same hidden macros and requires {_form}', async () => {
    const ok = createProject();
    const missingForm = createProject();
    const withOfferLink = createProject();
    const missingSpan = createProject();
    try {
      ok.write(
        'index.html',
        `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="icon" href="./favicon.ico"></head><body>{_form}${HIDDEN}</body></html>`,
      );
      ok.write('favicon.ico', 'ico');
      const passed = await keitaroItems(ok.root, 'offer');
      expect(named(passed, KEITARO_CHECK_NAMES.macros)?.status).toBe('passed');
      expect(passed.filter((item) => item.status === 'failed').map((item) => item.name)).toEqual([]);

      missingForm.write('index.html', `<html><body>offer page${HIDDEN}</body></html>`);
      missingForm.write('favicon.ico', 'ico');
      const noForm = named(await keitaroItems(missingForm.root, 'offer'), KEITARO_CHECK_NAMES.macros);
      expect(noForm?.status).toBe('failed');
      expect(texts(noForm)).toContain('{_form}');

      withOfferLink.write('index.html', `<html><body>{_form}<a href="{offer}">Go</a>${HIDDEN}</body></html>`);
      withOfferLink.write('favicon.ico', 'ico');
      const offerLink = named(await keitaroItems(withOfferLink.root, 'offer'), KEITARO_CHECK_NAMES.macros);
      expect(offerLink?.status).toBe('failed');
      expect(texts(offerLink)).toContain('{offer}');

      missingSpan.write('index.html', '<html><body>{_form}</body></html>');
      missingSpan.write('favicon.ico', 'ico');
      const noSpan = named(await keitaroItems(missingSpan.root, 'offer'), KEITARO_CHECK_NAMES.macros);
      expect(noSpan?.status).toBe('failed');
      expect(texts(noSpan)).toContain('display:none');
    } finally {
      ok.remove();
      missingForm.remove();
      withOfferLink.remove();
      missingSpan.remove();
    }
  });
});
