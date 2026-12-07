import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildAiMaterials } from '../src/ai/materials';
import {
  ageOn,
  isAllowedFactUrl,
  isPersonName,
  factSearchForCheck,
  loadFactSheet,
  readBirth,
  readEntityIds,
  readCurrencyApi,
  readFrankfurter,
  readIntro,
  readLabels,
  readOpenSearchTitle,
  readOpenSearchTitles,
  readSummary,
  titleMatchesPerson,
  wikiLangsFor,
} from '../src/ai/facts';

const summary = {
  type: 'standard',
  title: 'Andrzej Duda',
  description: 'Polish politician, president of Poland 2015–2025',
  extract: 'Andrzej Sebastian Duda is a Polish politician born 16 May 1972.',
  wikibase_item: 'Q152512',
  content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Andrzej_Duda' } },
};

describe('fact sheet parsing', () => {
  it('accepts a Wikipedia summary only when the title is the same person', () => {
    expect(readSummary('Andrzej Duda', summary)?.source).toBe('https://en.wikipedia.org/wiki/Andrzej_Duda');
    expect(readSummary('Andrzej Duda', { ...summary, type: 'disambiguation' })).toBeNull();
    expect(readSummary('Other Person', summary)).toBeNull();
    expect(titleMatchesPerson('Jean-Claude Juncker', 'Jean-Claude Juncker')).toBe(true);
    expect(isPersonName('Andrzej Duda')).toBe(true);
    expect(isPersonName('https://evil.test')).toBe(false);
  });

  it('reads a day-precision birth date and the age on the check date', () => {
    const birth = readBirth({
      claims: { P569: [{ mainsnak: { datavalue: { value: { time: '+1972-05-16T00:00:00Z', precision: 11 } } } }] },
    });
    expect(birth).toEqual({ iso: '1972-05-16', precision: 11 });
    expect(ageOn('1972-05-16', '2026-10-27')).toBe(54);
    expect(ageOn('1972-05-16', '2026-05-01')).toBe(53);
    expect(readBirth({ claims: { P569: [{ mainsnak: { datavalue: { value: { time: '+1972-00-00T00:00:00Z', precision: 9 } } } }] } })?.iso).toBe(
      '1972-01-01',
    );
  });

  it('reads citizenship, offices and the article intro', () => {
    const claims = {
      claims: {
        P27: [
          { rank: 'normal', mainsnak: { datavalue: { value: { id: 'Q36' } } } },
          { rank: 'preferred', mainsnak: { datavalue: { value: { id: 'Q36' } } } },
        ],
      },
    };
    expect(readEntityIds(claims)).toEqual(['Q36']);
    expect(readLabels({ entities: { Q36: { labels: { en: { value: 'Poland' } } } } })).toEqual({ Q36: 'Poland' });
    expect(readIntro({ query: { pages: { 1: { extract: '  Lead paragraph. ' } } } })).toBe('Lead paragraph.');
  });

  it('reads USD cross rates and ignores anything else', () => {
    expect(
      readFrankfurter({ base: 'USD', date: '2026-10-24', rates: { EUR: 0.92, PLN: 3.95, USD: 1, BAD: 1, XXX: 0 } }),
    ).toEqual({ date: '2026-10-24', base: 'USD', rates: { EUR: 0.92, PLN: 3.95 } });
    expect(readFrankfurter({ base: 'EUR', date: '2026-10-24', rates: { USD: 1.1 } })).toBeNull();
  });

  it('loads the person card and the rates from the allowed hosts only', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('page/summary')) {
        return new Response(JSON.stringify(summary), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (href.includes('wbgetclaims')) {
        return new Response(
          JSON.stringify({ claims: { P569: [{ mainsnak: { datavalue: { value: { time: '+1972-05-16T00:00:00Z', precision: 11 } } } }] } }),
          { status: 200 },
        );
      }
      if (href.includes('frankfurter.app')) {
        return new Response(JSON.stringify({ base: 'USD', date: '2026-10-24', rates: { PLN: 4 } }), { status: 200 });
      }
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet({ person: 'Andrzej Duda', checkDate: '2026-10-27' }, fetchImpl);
    expect(sheet.person).toMatchObject({
      name: 'Andrzej Duda',
      born: '1972-05-16',
      age_on_check_date: 54,
      source: 'https://en.wikipedia.org/wiki/Andrzej_Duda',
      citizenship: [],
      positions: [],
    });
    expect(sheet.fx).toEqual({ date: '2026-10-27', base: 'USD', rates: { PLN: 4 } });
    expect(sheet.fx?.rates.UYU).toBeUndefined();
    expect(calls.filter((href) => href.includes('frankfurter.app')).every((href) => href === 'https://api.frankfurter.app/2026-10-27?from=USD')).toBe(true);
    expect(calls.some((href) => href.includes('frankfurter.app/latest'))).toBe(false);
    expect(
      calls.every(
        (href) =>
          href.startsWith('https://en.wikipedia.org/') ||
          href.startsWith('https://www.wikidata.org/') ||
          href.startsWith('https://api.frankfurter.app/') ||
          href.startsWith('https://cdn.jsdelivr.net/') ||
          href.startsWith('https://2026-10-27.currency-api.pages.dev/'),
      ),
    ).toBe(true);
    await expect(loadFactSheet({ person: 'x', checkDate: '2026-10-27' }, fetchImpl)).resolves.toMatchObject({ person: null });
  });

  it('looks up each land celebrity alone and leaves a miss unconfirmed', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('page/summary') && href.includes('Guy_Lalibert')) {
        return new Response(
          JSON.stringify({
            type: 'standard',
            title: 'Guy Laliberté',
            description: 'Canadian businessman',
            extract: 'Guy Laliberté is a Canadian businessman.',
            content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Guy_Laliberté' } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href.includes('frankfurter.app')) {
        return new Response(JSON.stringify({ base: 'USD', date: '2026-10-24', rates: { CAD: 1.4 } }), { status: 200 });
      }
      if (href.includes('jsdelivr.net')) {
        return new Response(JSON.stringify({ date: '2026-10-27', usd: { cad: 1.36 } }), { status: 200 });
      }
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet(
      { person: null, people: ['Guy Laliberté', 'Pierre-Yves McSween'], checkDate: '2026-10-27' },
      fetchImpl,
    );
    expect(sheet.person).toBeNull();
    expect(sheet.people).toEqual([
      expect.objectContaining({
        name: 'Guy Laliberté',
        person: expect.objectContaining({ name: 'Guy Laliberté', description: 'Canadian businessman' }),
      }),
      { name: 'Pierre-Yves McSween', person: null },
    ]);
    expect(calls.some((href) => href.includes('Guy') && href.includes('McSween'))).toBe(false);
    expect(calls.filter((href) => href.includes('frankfurter.app'))).toHaveLength(1);
  });

  it('fills citizenship and positions from fixture JSON and drops deprecated claims', () => {
    const citizenship = readEntityIds({
      claims: {
        P27: [
          { rank: 'deprecated', mainsnak: { datavalue: { value: { id: 'Q8' } } } },
          { rank: 'preferred', mainsnak: { datavalue: { value: { id: 'Q55' } } } },
        ],
      },
    });
    const positions = readEntityIds({
      claims: {
        P39: [
          { rank: 'deprecated', mainsnak: { datavalue: { value: { id: 'Q9' } } } },
          { rank: 'normal', mainsnak: { datavalue: { value: { id: 'Q100' } } } },
        ],
      },
    });
    const labels = readLabels(
      {
        entities: {
          Q55: { labels: { nl: { value: 'Nederland' }, en: { value: 'Netherlands' } } },
          Q100: { labels: { en: { value: 'entrepreneur' } } },
          Q8: { labels: { en: { value: 'Old land' } } },
          Q9: { labels: { en: { value: 'Old post' } } },
        },
      },
      ['nl', 'en'],
    );
    expect(citizenship.map((id) => labels[id])).toEqual(['Nederland']);
    expect(positions.map((id) => labels[id])).toEqual(['entrepreneur']);
  });

  it('reads a dated currency-api usd map and drops a missing or different date', () => {
    expect(
      readCurrencyApi(
        { date: '2026-10-27', usd: { eur: 0.92, uyu: 40, usd: 1, bad: 1, xxx: 0 } },
        '2026-10-27',
      ),
    ).toEqual({ date: '2026-10-27', base: 'USD', rates: { EUR: 0.92, UYU: 40 } });
    expect(readCurrencyApi({ usd: { eur: 0.92, uyu: 40 } }, '2026-10-27')).toBeNull();
    expect(readCurrencyApi({ date: '2026-10-24', usd: { eur: 0.92, uyu: 40 } }, '2026-10-27')).toBeNull();
  });

  it('rejects a host that is not on the fact allowlist', () => {
    expect(isAllowedFactUrl('https://evil.test/latest?from=USD')).toBe(false);
    expect(isAllowedFactUrl('https://en.wikipedia.org.evil.test/wiki/Ben_Woldring')).toBe(false);
    expect(isAllowedFactUrl('https://xx.wikipedia.org/wiki/Ben_Woldring')).toBe(false);
    expect(isAllowedFactUrl('http://api.frankfurter.app/2026-10-27?from=USD')).toBe(false);
    expect(isAllowedFactUrl('https://user:pass@api.frankfurter.app/2026-10-27?from=USD')).toBe(false);
    expect(isAllowedFactUrl('https://api.frankfurter.app/2026-10-27?from=USD')).toBe(true);
    expect(isAllowedFactUrl('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2026-10-27/v1/currencies/usd.json')).toBe(true);
    expect(isAllowedFactUrl('https://2026-10-27.currency-api.pages.dev/v1/currencies/usd.json')).toBe(true);
    expect(isAllowedFactUrl('https://evil.currency-api.pages.dev/v1/currencies/usd.json')).toBe(false);
    expect(isAllowedFactUrl('https://latest.currency-api.pages.dev/v1/currencies/usd.json')).toBe(false);
    expect(isAllowedFactUrl('https://open.er-api.com/v6/latest/USD')).toBe(false);
    expect(isAllowedFactUrl('https://nl.wikipedia.org/wiki/Ben_Woldring')).toBe(true);
    expect(isAllowedFactUrl('https://www.wikidata.org/wiki/Q123')).toBe(true);
    expect(wikiLangsFor(['nl-NL', 'de'])).toEqual(['nl', 'de', 'en']);
    expect(wikiLangsFor(['xx'])).toEqual(['en']);
  });

  it('loads a Dutch person card and fills rates from the dated currency-api feed', async () => {
    const calls: string[] = [];
    let frankfurter = 0;
    let jsDelivr = 0;
    const dutch = {
      type: 'standard',
      title: 'Ben Woldring',
      description: 'Nederlands ondernemer',
      extract: 'Ben Woldring is a Dutch entrepreneur.',
      wikibase_item: 'Q123',
      content_urls: { desktop: { page: 'https://nl.wikipedia.org/wiki/Ben_Woldring' } },
    };
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (!isAllowedFactUrl(href)) return new Response('blocked', { status: 599 });
      if (href.startsWith('https://nl.wikipedia.org/api/rest_v1/page/summary/')) {
        return new Response(JSON.stringify(dutch), { status: 200 });
      }
      if (href.includes('property=P569')) {
        return new Response(
          JSON.stringify({
            claims: { P569: [{ mainsnak: { datavalue: { value: { time: '+1974-05-24T00:00:00Z', precision: 11 } } } }] },
          }),
          { status: 200 },
        );
      }
      if (href.includes('property=P27')) {
        return new Response(
          JSON.stringify({ claims: { P27: [{ rank: 'preferred', mainsnak: { datavalue: { value: { id: 'Q55' } } } }] } }),
          { status: 200 },
        );
      }
      if (href.includes('property=P39')) {
        return new Response(
          JSON.stringify({
            claims: {
              P39: [
                { rank: 'deprecated', mainsnak: { datavalue: { value: { id: 'Q8' } } } },
                { rank: 'normal', mainsnak: { datavalue: { value: { id: 'Q100' } } } },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (href.includes('props=labels')) {
        return new Response(
          JSON.stringify({
            entities: {
              Q55: { labels: { nl: { value: 'Nederland' }, en: { value: 'Netherlands' } } },
              Q100: { labels: { en: { value: 'entrepreneur' } } },
              Q8: { labels: { en: { value: 'Old post' } } },
            },
          }),
          { status: 200 },
        );
      }
      if (href.startsWith('https://api.frankfurter.app/')) {
        frankfurter += 1;
        return new Response('no', { status: 503 });
      }
      if (href === 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2026-10-27/v1/currencies/usd.json') {
        jsDelivr += 1;
        return new Response(
          JSON.stringify({ date: '2026-10-27', usd: { eur: 0.92, pln: 4, uyu: 40 } }),
          { status: 200 },
        );
      }
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet({ person: 'Ben Woldring', checkDate: '2026-10-27', languages: ['nl'] }, fetchImpl);
    expect(sheet.person).toMatchObject({
      name: 'Ben Woldring',
      source: 'https://nl.wikipedia.org/wiki/Ben_Woldring',
      born: '1974-05-24',
      age_on_check_date: 52,
      citizenship: ['Nederland'],
      positions: ['entrepreneur'],
    });
    expect(sheet.fx).toEqual({ date: '2026-10-27', base: 'USD', rates: { EUR: 0.92, PLN: 4, UYU: 40 } });
    expect(frankfurter).toBe(2);
    expect(jsDelivr).toBe(1);
    expect(calls.filter((href) => href.startsWith('https://api.frankfurter.app/')).every((href) => href === 'https://api.frankfurter.app/2026-10-27?from=USD')).toBe(true);
    expect(calls.some((href) => href.includes('pages.dev'))).toBe(false);
    expect(calls.some((href) => href.includes('open.er-api.com'))).toBe(false);
    expect(calls.some((href) => href.startsWith('https://nl.wikipedia.org/'))).toBe(true);
    expect(calls.some((href) => href.startsWith('https://en.wikipedia.org/'))).toBe(false);
    expect(calls.every((href) => isAllowedFactUrl(href))).toBe(true);
  });

  it('leaves fx null when every dated FX URL fails', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      calls.push(String(url));
      return new Response('no', { status: 503 });
    };
    await expect(loadFactSheet({ person: null, checkDate: '2026-10-27' }, fetchImpl)).resolves.toEqual({
      person: null,
      fx: null,
    });
    expect(calls).toEqual([
      'https://api.frankfurter.app/2026-10-27?from=USD',
      'https://api.frankfurter.app/2026-10-27?from=USD',
      'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2026-10-27/v1/currencies/usd.json',
      'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2026-10-27/v1/currencies/usd.json',
      'https://2026-10-27.currency-api.pages.dev/v1/currencies/usd.json',
      'https://2026-10-27.currency-api.pages.dev/v1/currencies/usd.json',
    ]);
    calls.length = 0;
    await expect(loadFactSheet({ person: null, checkDate: '2026/10/27' }, fetchImpl)).resolves.toEqual({
      person: null,
      fx: null,
    });
    expect(calls).toEqual([]);
  });

  it('keeps ECB rates over the currency-api filler and publishes the check date', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (href === 'https://api.frankfurter.app/2026-10-27?from=USD') {
        return new Response(JSON.stringify({ base: 'USD', date: '2026-10-24', rates: { EUR: 0.92, PLN: 4 } }), { status: 200 });
      }
      if (href === 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2026-10-27/v1/currencies/usd.json') {
        return new Response(JSON.stringify({ date: '2026-10-27', usd: { eur: 0.5, uyu: 40, aed: 3.67 } }), { status: 200 });
      }
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet({ person: null, checkDate: '2026-10-27' }, fetchImpl);
    expect(sheet.fx).toEqual({
      date: '2026-10-27',
      base: 'USD',
      rates: { AED: 3.67, EUR: 0.92, PLN: 4, UYU: 40 },
    });
    expect(calls.filter((href) => href.startsWith('https://api.frankfurter.app/'))).toEqual([
      'https://api.frankfurter.app/2026-10-27?from=USD',
    ]);
    expect(calls.filter((href) => href.includes('jsdelivr.net'))).toEqual([
      'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2026-10-27/v1/currencies/usd.json',
    ]);
    expect(calls.some((href) => href.includes('pages.dev'))).toBe(false);
  });

  it('uses an English summary when Dutch misses, and Wikidata when both summaries miss', async () => {
    const english = {
      type: 'standard',
      title: 'Ben Woldring',
      description: 'Dutch entrepreneur',
      extract: 'Ben Woldring is a Dutch entrepreneur.',
      wikibase_item: 'Q123',
      content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Ben_Woldring' } },
    };
    expect(readSummary('Ben Woldring', english)?.source).toBe('https://en.wikipedia.org/wiki/Ben_Woldring');
    expect(
      readSummary('Ben Woldring', { ...english, content_urls: { desktop: { page: 'https://evil.test/wiki/Ben_Woldring' } } }),
    ).toBeNull();
    const birth = {
      claims: { P569: [{ mainsnak: { datavalue: { value: { time: '+1974-05-24T00:00:00Z', precision: 11 } } } }] },
    };
    const citizenship = { claims: { P27: [{ rank: 'preferred', mainsnak: { datavalue: { value: { id: 'Q55' } } } }] } };
    const positions = { claims: { P39: [{ rank: 'normal', mainsnak: { datavalue: { value: { id: 'Q100' } } } }] } };
    const labels = {
      entities: {
        Q55: { labels: { en: { value: 'Netherlands' } } },
        Q100: { labels: { en: { value: 'entrepreneur' } } },
      },
    };
    const fx = { base: 'USD', date: '2026-10-27', rates: { EUR: 0.9 } };
    const route = (mode: 'en' | 'wd'): typeof fetch => async (url) => {
      const href = String(url);
      if (!isAllowedFactUrl(href)) throw new Error(href);
      if (href.includes('property=P569')) return new Response(JSON.stringify(birth), { status: 200 });
      if (href.includes('property=P27')) return new Response(JSON.stringify(citizenship), { status: 200 });
      if (href.includes('property=P39')) return new Response(JSON.stringify(positions), { status: 200 });
      if (href.includes('props=labels')) return new Response(JSON.stringify(labels), { status: 200 });
      if (href.startsWith('https://api.frankfurter.app/')) return new Response(JSON.stringify(fx), { status: 200 });
      if (mode === 'en' && href.startsWith('https://en.wikipedia.org/api/rest_v1/page/summary/')) {
        return new Response(JSON.stringify(english), { status: 200 });
      }
      if (mode === 'wd' && href.includes('wbsearchentities')) {
        return new Response(
          JSON.stringify({ search: [{ id: 'Q123', label: 'Ben Woldring', description: 'Dutch entrepreneur' }] }),
          { status: 200 },
        );
      }
      if (mode === 'wd' && href.includes('sitelinks')) {
        return new Response(
          JSON.stringify({
            entities: {
              Q123: {
                descriptions: { en: { value: 'Dutch entrepreneur' } },
                sitelinks: { enwiki: { title: 'Ben Woldring' } },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('no', { status: 404 });
    };
    const viaEnglish = await loadFactSheet({ person: 'Ben Woldring', checkDate: '2026-10-27', languages: ['nl'] }, route('en'));
    expect(viaEnglish.person).toMatchObject({
      source: 'https://en.wikipedia.org/wiki/Ben_Woldring',
      description: 'Dutch entrepreneur',
      citizenship: ['Netherlands'],
      positions: ['entrepreneur'],
      born: '1974-05-24',
    });
    const viaWikidata = await loadFactSheet({ person: 'Ben Woldring', checkDate: '2026-10-27', languages: ['nl'] }, route('wd'));
    expect(viaWikidata.person).toMatchObject({
      name: 'Ben Woldring',
      source: 'https://www.wikidata.org/wiki/Q123',
      description: 'Dutch entrepreneur',
      citizenship: ['Netherlands'],
      positions: ['entrepreneur'],
    });
  });

  it('reads every opensearch title and keeps the first-title helper', () => {
    const body = ['Jan Kowalski', ['Jan Kowalski', '  ', 'Jan Kowalski (politician)', 'Jan Kowalski'], [], []];
    expect(readOpenSearchTitles(body)).toEqual(['Jan Kowalski', 'Jan Kowalski (politician)']);
    expect(readOpenSearchTitle(body)).toBe('Jan Kowalski');
    expect(readOpenSearchTitle(['Jan Kowalski', ['  ', 'Jan Kowalski (politician)'], [], []])).toBeNull();
  });

  it('skips a dead namesake and returns the living person in the landing GEO', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('action=opensearch')) {
        return factJson(['Jan Kowalski', ['Jan Kowalski', 'Jan Kowalski (politician)', 'Unrelated'], [], []]);
      }
      if (href.includes('/page/summary/')) {
        const title = summaryTitle(href);
        if (title === 'Jan Kowalski') return factJson(personSummary('Jan Kowalski', 'Q1', 'Polish historian'));
        if (title === 'Jan Kowalski (politician)') return factJson(personSummary('Jan Kowalski (politician)', 'Q2', 'Polish politician'));
        return new Response('no', { status: 404 });
      }
      const claim = claimQuery(href);
      if (claim?.entity === 'Q1' && claim.property === 'P570') return factJson(timeClaim('P570', '+1901-03-03T00:00:00Z'));
      if (claim?.entity === 'Q1' && claim.property === 'P569') return factJson(timeClaim('P569', '+1850-01-01T00:00:00Z'));
      if (claim?.entity === 'Q1' && claim.property === 'P27') return factJson(idClaim('P27', 'Q36'));
      if (claim?.entity === 'Q2' && claim.property === 'P570') return factJson({ claims: {} });
      if (claim?.entity === 'Q2' && claim.property === 'P569') return factJson(timeClaim('P569', '+1980-04-02T00:00:00Z'));
      if (claim?.entity === 'Q2' && claim.property === 'P27') return factJson(idClaim('P27', 'Q36'));
      if (claim?.entity === 'Q36' && claim.property === 'P297') return factJson(isoClaim('PL'));
      if (href.includes('props=labels')) return factJson({ entities: { Q36: { labels: { en: { value: 'Poland' } } } } });
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet({ person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'] }, fetchImpl);
    expect(sheet.person).toMatchObject({
      name: 'Jan Kowalski (politician)',
      born: '1980-04-02',
      age_on_check_date: 46,
      citizenship: ['Poland'],
      source: 'https://en.wikipedia.org/wiki/Jan_Kowalski_(politician)',
    });
    expect(calls.some((href) => href.includes('action=opensearch') && href.includes('limit=5'))).toBe(true);
    expect(calls.some((href) => href.includes('entity=Q1') && href.includes('property=P570'))).toBe(true);
    expect(calls.some((href) => href.includes('Unrelated'))).toBe(false);
  });

  it('skips a living person from another country when a later candidate matches the GEO', async () => {
    const american = { id: 'Q1001', label: 'Mina Hart', description: 'American singer' };
    const canadian = { id: 'Q1002', label: 'Mina Hart', description: 'Canadian singer' };
    const both = await loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27', countries: ['CA'] }, minaFetch([american, canadian]));
    expect(both.person).toMatchObject({
      name: 'Mina Hart',
      source: 'https://www.wikidata.org/wiki/Q1002',
      description: 'Canadian singer',
      born: '1991-07-07',
      citizenship: ['Canada'],
    });
    const foreignOnly = await loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27', countries: ['CA'] }, minaFetch([american]));
    expect(foreignOnly.person).toBeNull();
  });

  it('returns no person when the only namesake is dead', async () => {
    const onDate = '2026-10-27';
    await expect(loadFactSheet({ person: 'Jan Kowalski', checkDate: onDate, countries: ['PL'] }, deadFetch('+1901-03-03T00:00:00Z'))).resolves.toMatchObject({
      person: null,
    });
    await expect(
      loadFactSheet({ person: 'Jan Kowalski', checkDate: onDate, countries: ['PL'] }, deadFetch('+2026-00-00T00:00:00Z', 9)),
    ).resolves.toMatchObject({ person: null });
    await expect(
      loadFactSheet({ person: 'Jan Kowalski', checkDate: onDate, countries: ['Poland'] }, deadFetch('+2026-10-27T00:00:00Z')),
    ).resolves.toMatchObject({ person: null });
  });

  it('returns a living person when GEO is omitted and a missing death claim is not death', async () => {
    let p297 = 0;
    let death: 'failed' | 'later' = 'failed';
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      if (href.includes('property=P297')) p297 += 1;
      if (href.includes('/page/summary/')) return factJson(personSummary('Mina Hart', 'Q1002', 'Canadian singer'));
      const claim = claimQuery(href);
      if (claim?.property === 'P570') {
        if (death === 'failed') return new Response('no', { status: 503 });
        return factJson(timeClaim('P570', '+2026-12-01T00:00:00Z'));
      }
      if (claim?.property === 'P569') return factJson(timeClaim('P569', '+1991-07-07T00:00:00Z'));
      if (claim?.property === 'P27') return factJson(idClaim('P27', 'Q16'));
      if (href.includes('props=labels')) return factJson({ entities: { Q16: { labels: { en: { value: 'Canada' } } } } });
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
    const omitted = await loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27' }, fetchImpl);
    expect(omitted.person).toMatchObject({ name: 'Mina Hart', born: '1991-07-07', citizenship: ['Canada'] });
    const emptyGeo = await loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27', countries: [] }, fetchImpl);
    expect(emptyGeo.person?.name).toBe('Mina Hart');
    expect(p297).toBe(0);
    death = 'later';
    const later = await loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27' }, fetchImpl);
    expect(later.person?.name).toBe('Mina Hart');
    expect(p297).toBe(0);
  });

  it('matches GEO by ISO code or country label and ignores a shared dial code', async () => {
    await expect(
      loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27', countries: ['CA'] }, geoFetch('iso-beats-label')),
    ).resolves.toMatchObject({ person: null });
    const byLabel = await loadFactSheet(
      { person: 'Mina Hart', checkDate: '2026-10-27', countries: ['CA'], languages: ['ru'] },
      geoFetch('label'),
    );
    expect(byLabel.person).toMatchObject({ name: 'Mina Hart', citizenship: ['Канада'] });
    await expect(
      loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27', countries: ['+1'] }, geoFetch('dial')),
    ).resolves.toMatchObject({ person: null });
    const byRussianName = await loadFactSheet(
      { person: 'Mina Hart', checkDate: '2026-10-27', countries: ['Польша'] },
      geoFetch('russian-name'),
    );
    expect(byRussianName.person).toMatchObject({ citizenship: ['Poland'] });
    await expect(
      loadFactSheet({ person: 'Mina Hart', checkDate: '2026-10-27', countries: ['PL'] }, geoFetch('no-citizenship')),
    ).resolves.toMatchObject({ person: null });
  });
});

describe('deepseek person search', () => {
  const apiKey = 'test-search-key';
  const search = { baseUrl: 'https://api.deepseek.com', apiKey };
  const summaryText = 'Jan Kowalski (1950) is a politician in Poland.';
  const living = {
    rerank_score: 2.4,
    authority: 4,
    title: 'Jan Kowalski — polityk',
    url: 'https://example.pl/people/jan-kowalski',
    snippet: '',
    summary: summaryText,
    content: 'DO NOT USE THIS CONTENT Jan Kowalski died',
    site_name: 'Not The Title',
  };

  function searchOnly(results: unknown): typeof fetch {
    return async (url) => {
      const href = String(url);
      if (href.includes('/tools/search')) return factJson({ results });
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
  }

  async function capturingSearch(results: unknown, countries: readonly string[]) {
    const requests: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const href = String(url);
      if (href.includes('/tools/search')) {
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return factJson({ results });
      }
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries, search },
      fetchImpl,
    );
    return { requests, sheet };
  }

  it('fills the card from a living high-authority hit when Wikipedia misses', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const href = String(url);
      urls.push(href);
      if (href.includes('/tools/search')) {
        seen.push({ url: href, init });
        return factJson({ results: [living] });
      }
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search },
      fetchImpl,
    );
    expect(sheet.person).toMatchObject({
      name: 'Jan Kowalski',
      source: 'https://example.pl/people/jan-kowalski',
      description: 'Jan Kowalski — polityk',
      born: null,
      age_on_check_date: null,
      positions: [],
    });
    expect(sheet.person?.extract).toContain(summaryText);
    expect(sheet.person?.extract).not.toContain('DO NOT USE');
    expect(sheet.person?.citizenship).toContain('Poland');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.deepseek.com/v1/tools/search');
    expect(seen[0].url.endsWith('/v1/tools/search')).toBe(true);
    expect(seen[0].url).not.toContain(apiKey);
    expect(seen[0].init?.method).toBe('POST');
    expect(new Headers(seen[0].init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`);
    expect(new Headers(seen[0].init?.headers).get('content-type')).toBe('application/json');
    const body = JSON.parse(String(seen[0].init?.body)) as Record<string, unknown>;
    expect(body.need_content).toBe(false);
    expect(body.count).toBe(8);
    expect(body.localization).toBeUndefined();
    expect(String(body.query).length).toBeLessThanOrEqual(128);
    expect(body.query).toContain('Jan Kowalski');
    expect(body.query).toContain('Poland');
    expectBiographyQuery(body.query, { name: 'Jan Kowalski', country: 'Poland' });
    expectBiographyQuestion(body.ori_question, 'Jan Kowalski');
    expect(String(body.ori_question)).toContain('Poland');
    expect(String(seen[0].init?.body)).not.toContain(apiKey);
    expect(urls.some((href) => href.includes('example.pl'))).toBe(false);
  });

  it('builds the search path on a /v1 base and retries one 429', async () => {
    const seen: string[] = [];
    let searches = 0;
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      if (!href.includes('/tools/search')) return new Response('no', { status: 404 });
      searches += 1;
      seen.push(href);
      if (searches === 1) return new Response('rate', { status: 429 });
      return factJson({ results: [living] });
    };
    const sheet = await loadFactSheet(
      {
        person: 'Jan Kowalski',
        checkDate: '2026-10-27',
        countries: ['PL'],
        search: { baseUrl: 'https://api.deepseek.com/v1/', apiKey },
      },
      fetchImpl,
    );
    expect(searches).toBe(2);
    expect(seen.every((href) => href === 'https://api.deepseek.com/v1/tools/search')).toBe(true);
    expect(seen.some((href) => href.includes('/v1/v1/'))).toBe(false);
    expect(sheet.person?.source).toBe(living.url);
    expect(sheet.person?.citizenship).toContain('Poland');
  });

  it('drops obituaries and lifespans that end before the check year', async () => {
    const dead = [
      {
        rerank_score: 2.8,
        authority: 4,
        title: 'Obituary: Jan Kowalski',
        url: 'https://example.pl/obituary',
        snippet: 'Jan Kowalski passed away in Poland.',
        summary: 'Jan Kowalski died in Poland.',
      },
      {
        rerank_score: 2.2,
        authority: 3,
        title: 'Jan Kowalski (1950-2019)',
        url: 'https://example.pl/life',
        snippet: '',
        summary: 'Jan Kowalski (1950–2019) worked in Poland.',
      },
      {
        rerank_score: 2,
        authority: 4,
        title: 'Jan Kowalski',
        url: 'https://example.pl/ru',
        snippet: '',
        summary: 'Jan Kowalski умер в Poland.',
      },
    ];
    const sheet = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search },
      searchOnly(dead),
    );
    expect(sheet.person).toBeNull();
  });

  it('rejects a namesake from another country and a bare PL code', async () => {
    const hits = [
      {
        rerank_score: 2.9,
        authority: 4,
        title: 'Jan Kowalski',
        url: 'https://news.example.pl/jan-kowalski',
        snippet: 'Jan Kowalski PL exclusive',
        summary: 'Jan Kowalski is a singer in Germany.',
      },
      {
        rerank_score: 2.1,
        authority: 3,
        title: 'Jan Kowalski',
        url: 'https://example.de/polish',
        snippet: '',
        summary: 'Jan Kowalski is a Polish singer.',
      },
    ];
    const sheet = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search },
      searchOnly(hits),
    );
    expect(sheet.person).toBeNull();
  });

  it('posts a biography search even when Wikipedia already returned a page', async () => {
    const calls: string[] = [];
    const requests: Array<Record<string, unknown>> = [];
    const biography = 'Andrzej Duda, born 16 May 1972, is a male politician and president of Poland.';
    const fetchImpl: typeof fetch = async (url, init) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('/page/summary/')) return factJson(summary);
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      if (href.includes('/tools/search')) {
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return factJson({
          results: [
            {
              rerank_score: 2.4,
              authority: 4,
              title: 'Andrzej Duda',
              url: 'https://example.pl/andrzej-duda',
              snippet: '',
              summary: biography,
              site_name: 'Bio',
            },
          ],
        });
      }
      return new Response('no', { status: 404 });
    };
    const sheet = await loadFactSheet(
      { person: 'Andrzej Duda', checkDate: '2026-10-27', search },
      fetchImpl,
    );
    expect(sheet.person).toMatchObject({
      name: 'Andrzej Duda',
      source: 'https://en.wikipedia.org/wiki/Andrzej_Duda',
    });
    expect(sheet.person?.extract).toContain(biography);
    expect(sheet.person?.extract).toContain('Polish politician');
    const searchCalls = calls.filter((href) => href.includes('/tools/search'));
    expect(searchCalls).toEqual(['https://api.deepseek.com/v1/tools/search']);
    expect(searchCalls[0].endsWith('/v1/tools/search')).toBe(true);
    expect(requests).toHaveLength(1);
    expectBiographyQuery(requests[0].query, { name: 'Andrzej Duda' });
    expectBiographyQuestion(requests[0].ori_question, 'Andrzej Duda');
    expect(String(requests[0].query)).not.toBe('"Andrzej Duda" living');
    expect(String(requests[0].ori_question)).not.toBe('Is Andrzej Duda alive?');
  });

  it('stays null and does not call search without credentials', async () => {
    const tracked = (label: string, calls: string[]): typeof fetch => async (url) => {
      const href = String(url);
      calls.push(`${label}:${href}`);
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
    const plain: string[] = [];
    const emptyKey: string[] = [];
    const blankKey: string[] = [];
    const httpBase: string[] = [];
    await expect(loadFactSheet({ person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'] }, tracked('plain', plain))).resolves.toMatchObject({
      person: null,
    });
    await expect(
      loadFactSheet(
        { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search: null },
        tracked('empty', emptyKey),
      ),
    ).resolves.toMatchObject({ person: null });
    await expect(
      loadFactSheet(
        { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search: { baseUrl: 'https://api.deepseek.com', apiKey: '   ' } },
        tracked('blank', blankKey),
      ),
    ).resolves.toMatchObject({ person: null });
    await expect(
      loadFactSheet(
        { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search: { baseUrl: 'http://api.deepseek.com', apiKey } },
        tracked('http', httpBase),
      ),
    ).resolves.toMatchObject({ person: null });
    for (const calls of [plain, emptyKey, blankKey, httpBase]) {
      expect(calls.some((href) => href.includes('/v1/tools/search'))).toBe(false);
    }
  });

  it('keeps a weaker local hit, prefers a strong one, and shapes the query from the country name', async () => {
    const weak = {
      rerank_score: 1.1,
      authority: 1,
      title: '',
      url: 'https://local.example/jan-kowalski',
      snippet: 'Jan Kowalski lives in Poland.',
      summary: '',
      site_name: 'Gazeta',
    };
    const weakOnly = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search },
      searchOnly([weak]),
    );
    expect(weakOnly.person).toMatchObject({
      source: weak.url,
      description: 'Gazeta',
      born: null,
      positions: [],
    });
    expect(weakOnly.person?.extract).toContain('Jan Kowalski lives in Poland.');
    expect(weakOnly.person?.citizenship).toContain('Poland');

    const tooWeak = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search },
      searchOnly([{ ...weak, rerank_score: 0.4, authority: 1 }]),
    );
    expect(tooWeak.person).toBeNull();

    const strong = { ...living, rerank_score: 2.2, authority: 2, url: 'https://best.example/jan-kowalski', summary: 'BEST Jan Kowalski lives in Poland.' };
    const ranked = await loadFactSheet(
      { person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search },
      searchOnly([weak, strong]),
    );
    expect(ranked.person?.source).toBe(strong.url);
    expect(ranked.person?.extract).toBe('BEST Jan Kowalski lives in Poland.');

    const sentence = await capturingSearch(
      [{ ...living, summary: 'Jan Kowalski serves Poland. Extra sentence.', title: ' ', site_name: '' }],
      ['Польша'],
    );
    expectBiographyQuery(sentence.requests[0]?.query, { name: 'Jan Kowalski', country: 'Польша' });
    expectBiographyQuestion(sentence.requests[0]?.ori_question, 'Jan Kowalski');
    expect(String(sentence.requests[0]?.ori_question)).toContain('Польша');
    expect(sentence.sheet.person?.description).toBe('Jan Kowalski serves Poland.');
    expect(sentence.sheet.person?.citizenship).toContain('Poland');

    const germany = await capturingSearch(
      [{ ...living, summary: 'Jan Kowalski lives in Germany.', url: 'https://example.de/jan-kowalski' }],
      ['DE', 'PL'],
    );
    expectBiographyQuery(germany.requests[0]?.query, { name: 'Jan Kowalski', country: 'Germany' });
    expect(germany.sheet.person?.citizenship).toContain('Germany');

    const dial = await capturingSearch([living], ['+48', 'PL']);
    expectBiographyQuery(dial.requests[0]?.query, { name: 'Jan Kowalski', country: 'Poland' });
    expect(String(dial.requests[0]?.query)).not.toContain('+48');

    const open = await capturingSearch(
      [{ ...living, summary: 'Jan Kowalski is a public figure.', url: 'https://example.com/jan-kowalski' }],
      [],
    );
    expectBiographyQuery(open.requests[0]?.query, { name: 'Jan Kowalski' });
    expectBiographyQuestion(open.requests[0]?.ori_question, 'Jan Kowalski');
    expect(String(open.requests[0]?.query)).not.toContain('Poland');
    expect(open.sheet.person?.source).toBe('https://example.com/jan-kowalski');
    expect(open.sheet.person?.citizenship).toEqual([]);
  });

  it('searches the personal name and the country, not the outlet tail', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-person-search-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<h1>Nouvelles Vidéos Chroniques Régions</h1><p>La chronique décrit un placement au Québec.</p>',
      );
      const person = buildAiMaterials(dir, 'Charles-Emond Noovo-Info', '2026-10-27').person.resolved;
      expect(person).toBe('Charles-Emond');
      const requests: Array<Record<string, unknown>> = [];
      const urls: string[] = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        const href = String(url);
        urls.push(href);
        if (href.includes('/tools/search')) {
          requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return factJson({ results: [] });
        }
        if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
        return new Response('no', { status: 404 });
      };
      await loadFactSheet(
        { person, checkDate: '2026-10-27', countries: ['CA'], languages: ['fr'], search },
        fetchImpl,
      );
      expect(requests).toHaveLength(1);
      expectBiographyQuery(requests[0].query, { name: 'Charles-Emond', country: 'Canada' });
      expect(String(requests[0].query)).not.toContain('Noovo-Info');
      expect(String(requests[0].query)).not.toContain('Noovo');
      expectBiographyQuestion(requests[0].ori_question, 'Charles-Emond');
      expect(String(requests[0].ori_question)).not.toContain('Noovo');
      expect(urls.some((href) => href.includes('Charles-Emond'))).toBe(true);
      expect(urls.some((href) => href.includes('Noovo'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns no hits on a client error without a second try and survives a thrown search', async () => {
    let calls = 0;
    const once: typeof fetch = async (url) => {
      if (!String(url).includes('/tools/search')) return new Response('no', { status: 404 });
      calls += 1;
      return new Response('bad', { status: 400 });
    };
    await expect(
      loadFactSheet({ person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search }, once),
    ).resolves.toMatchObject({ person: null });
    expect(calls).toBe(1);

    const thrown: typeof fetch = async (url) => {
      if (String(url).includes('/tools/search')) throw new Error(`down ${apiKey}`);
      return new Response('no', { status: 404 });
    };
    await expect(
      loadFactSheet({ person: 'Jan Kowalski', checkDate: '2026-10-27', countries: ['PL'], search }, thrown),
    ).resolves.toMatchObject({ person: null });
  });
});

function expectBiographyQuery(query: unknown, options: { name: string; country?: string }): void {
  const text = String(query);
  expect(text).toContain(`"${options.name}"`);
  expect(text).toContain('spelling');
  expect(text).toContain('birth');
  expect(text).toContain('gender');
  expect(text).toContain('occupation');
  expect(text).toContain('alive');
  expect(text).toContain('2026-10-27');
  if (options.country) expect(text).toContain(options.country);
  const livenessOnly = options.country ? `"${options.name}" ${options.country} living` : `"${options.name}" living`;
  expect(text).not.toBe(livenessOnly);
}

function expectBiographyQuestion(question: unknown, name: string): void {
  const text = String(question);
  expect(text).toContain(name);
  expect(text).toContain('birth');
  expect(text).toContain('gender');
  expect(text).toContain('occupation');
  expect(text.startsWith('Is ') && !text.includes('birth')).toBe(false);
}

function factJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fxJson(): Response {
  return factJson({ base: 'USD', date: '2026-10-24', rates: { EUR: 0.92, PLN: 4, CAD: 1.36 } });
}

function personSummary(title: string, qid: string, description: string, lang = 'en') {
  return {
    type: 'standard',
    title,
    description,
    extract: `${title} is described here.`,
    wikibase_item: qid,
    content_urls: { desktop: { page: `https://${lang}.wikipedia.org/wiki/${title.replace(/ /g, '_')}` } },
  };
}

function timeClaim(property: string, time: string, precision = 11) {
  return { claims: { [property]: [{ mainsnak: { datavalue: { value: { time, precision } } } }] } };
}

function idClaim(property: string, id: string) {
  return { claims: { [property]: [{ rank: 'preferred', mainsnak: { datavalue: { value: { id } } } }] } };
}

function isoClaim(code: string) {
  return { claims: { P297: [{ rank: 'normal', mainsnak: { datavalue: { value: code, type: 'string' } } }] } };
}

function summaryTitle(href: string): string {
  const marker = '/page/summary/';
  const at = href.indexOf(marker);
  if (at < 0) return '';
  return decodeURIComponent(href.slice(at + marker.length)).replace(/_/g, ' ');
}

function claimQuery(href: string): { entity: string; property: string } | null {
  if (!href.includes('action=wbgetclaims')) return null;
  const url = new URL(href);
  const entity = url.searchParams.get('entity') ?? '';
  const property = url.searchParams.get('property') ?? '';
  if (!entity || !property) return null;
  return { entity, property };
}

function minaFetch(hits: { id: string; label: string; description: string }[]): typeof fetch {
  return async (url) => {
    const href = String(url);
    if (href.includes('wbsearchentities')) return factJson({ search: hits });
    const claim = claimQuery(href);
    if (claim?.entity === 'Q1001' && claim.property === 'P570') return factJson({ claims: {} });
    if (claim?.entity === 'Q1002' && claim.property === 'P570') return factJson({ claims: {} });
    if (claim?.entity === 'Q1001' && claim.property === 'P569') return factJson(timeClaim('P569', '+1984-02-02T00:00:00Z'));
    if (claim?.entity === 'Q1002' && claim.property === 'P569') return factJson(timeClaim('P569', '+1991-07-07T00:00:00Z'));
    if (claim?.entity === 'Q1001' && claim.property === 'P27') return factJson(idClaim('P27', 'Q30'));
    if (claim?.entity === 'Q1002' && claim.property === 'P27') return factJson(idClaim('P27', 'Q16'));
    if (claim?.entity === 'Q30' && claim.property === 'P297') return factJson(isoClaim('US'));
    if (claim?.entity === 'Q16' && claim.property === 'P297') return factJson(isoClaim('CA'));
    if (href.includes('props=labels')) {
      return factJson({
        entities: {
          Q30: { labels: { en: { value: 'United States' } } },
          Q16: { labels: { en: { value: 'Canada' } } },
        },
      });
    }
    if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
    return new Response('no', { status: 404 });
  };
}

function deadFetch(time: string, precision = 11): typeof fetch {
  return async (url) => {
    const href = String(url);
    if (href.includes('/page/summary/')) return factJson(personSummary('Jan Kowalski', 'Q1', 'Polish historian'));
    const claim = claimQuery(href);
    if (claim?.property === 'P570') return factJson(timeClaim('P570', time, precision));
    if (claim?.property === 'P569') return factJson(timeClaim('P569', '+1850-01-01T00:00:00Z'));
    if (claim?.property === 'P27') return factJson(idClaim('P27', 'Q36'));
    if (claim?.property === 'P297') return factJson(isoClaim('PL'));
    if (href.includes('props=labels')) return factJson({ entities: { Q36: { labels: { en: { value: 'Poland' } } } } });
    if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
    return new Response('no', { status: 404 });
  };
}

type GeoMode = 'iso-beats-label' | 'label' | 'dial' | 'russian-name' | 'no-citizenship';

describe('biography search stays on DeepSeek for a grok profile', () => {
  it('posts /v1/tools/search to the DeepSeek base with the DeepSeek key', async () => {
    const config = {
      aiMode: 'real' as const,
      aiBaseUrl: 'https://api.deepseek.com',
      aiApiKey: 'deepseek-search-key',
    };
    const grok = factSearchForCheck(config, { id: 'grok' });
    const deepseek = factSearchForCheck(config, { id: 'deepseek' });
    expect(grok).toEqual(deepseek);
    expect(grok).toEqual({ baseUrl: 'https://api.deepseek.com', apiKey: 'deepseek-search-key' });
    expect(factSearchForCheck({ ...config, aiMode: 'stub' }, { id: 'grok' })).toBeNull();
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const href = String(url);
      urls.push(href);
      if (href.includes('/tools/search')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer deepseek-search-key');
        expect(href).not.toContain('api.x.ai');
        return factJson({ results: [] });
      }
      if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
      return new Response('no', { status: 404 });
    };
    await loadFactSheet(
      {
        person: 'Jan Kowalski',
        checkDate: '2026-10-27',
        countries: ['PL'],
        search: grok,
      },
      fetchImpl,
    );
    expect(urls).toContain('https://api.deepseek.com/v1/tools/search');
    expect(urls.join(' ')).not.toContain('api.x.ai');
  });
});

function geoFetch(mode: GeoMode): typeof fetch {
  return async (url) => {
    const href = String(url);
    if (href.includes('/page/summary/')) return factJson(personSummary('Mina Hart', 'Q1002', 'public person', mode === 'label' ? 'ru' : 'en'));
    const claim = claimQuery(href);
    if (claim?.property === 'P570') return factJson({ claims: {} });
    if (claim?.property === 'P569') return factJson(timeClaim('P569', '+1991-07-07T00:00:00Z'));
    if (claim?.property === 'P27') {
      if (mode === 'no-citizenship') return new Response('no', { status: 503 });
      if (mode === 'iso-beats-label') return factJson(idClaim('P27', 'Q30'));
      if (mode === 'russian-name') return factJson(idClaim('P27', 'Q36'));
      return factJson(idClaim('P27', 'Q16'));
    }
    if (claim?.property === 'P297') {
      if (mode === 'label') return new Response('no', { status: 404 });
      if (mode === 'iso-beats-label') return factJson(isoClaim('US'));
      if (mode === 'russian-name') return factJson(isoClaim('PL'));
      return factJson(isoClaim('CA'));
    }
    if (href.includes('props=labels')) {
      if (mode === 'label') return factJson({ entities: { Q16: { labels: { ru: { value: 'Канада' } } } } });
      if (mode === 'iso-beats-label') return factJson({ entities: { Q30: { labels: { en: { value: 'Canada' } } } } });
      if (mode === 'russian-name') return factJson({ entities: { Q36: { labels: { en: { value: 'Poland' }, ru: { value: 'Польша' } } } } });
      return factJson({ entities: { Q16: { labels: { en: { value: 'Canada' } } } } });
    }
    if (href.startsWith('https://api.frankfurter.app/')) return fxJson();
    return new Response('no', { status: 404 });
  };
}
