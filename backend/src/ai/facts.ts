import { NANO_GPT_PROFILES } from './ai-profile';

export interface PersonFact {
  name: string;
  source: string;
  description: string;
  extract: string;
  born: string | null;
  age_on_check_date: number | null;
  citizenship: string[];
  positions: string[];
}

export interface FxRates {
  date: string;
  base: 'USD';
  /** Units of the currency for 1 USD. USD amount = local amount / rates[code]. */
  rates: Record<string, number>;
}

/** One land celebrity after a separate lookup. person null means this name is unconfirmed. */
export interface LandPersonFact {
  name: string;
  person: PersonFact | null;
}

export interface FactSheet {
  person: PersonFact | null;
  /** Present when the land names more than one celebrity. Each name was queried alone. */
  people?: LandPersonFact[];
}

const USER_AGENT = 'QA-assistant/0.1 (landing fact check)';
const EXTRACT_LIMIT = 4000;
const CANDIDATE_LIMIT = 8;
const CHECK_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_API_PAGES_HOST = /^\d{4}-\d{2}-\d{2}\.currency-api\.pages\.dev$/;
const FACT_HOSTS = new Set(['www.wikidata.org', 'api.frankfurter.app', 'cdn.jsdelivr.net']);

/** Wikipedia language subdomains. Fixed set: never taken from page content. */
const WIKI_LANGS = [
  'ar', 'bg', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'eu', 'fa', 'fi', 'fr', 'gl', 'he', 'hi', 'hr', 'hu',
  'id', 'it', 'ja', 'ko', 'ms', 'nl', 'nn', 'no', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv', 'th', 'tr',
  'uk', 'vi', 'zh',
] as const;
const WIKI_LANG_SET = new Set<string>(WIKI_LANGS);
const WIKI_ALIAS: Record<string, string> = { nb: 'no' };

const GEO_NAMES: readonly (readonly string[])[] = [
  ['nl', 'nld', 'netherlands', 'the netherlands', 'holland', 'nederland', 'nederlanden', 'нидерланды', 'нидерландов', 'голландия'],
  ['de', 'deu', 'germany', 'deutschland', 'германия', 'германии'],
  ['fr', 'fra', 'france', 'frankreich', 'франция', 'франции'],
  ['pl', 'pol', 'poland', 'polska', 'польша', 'польши'],
  ['gb', 'gbr', 'uk', 'united kingdom', 'great britain', 'britain', 'england', 'великобритания', 'великобритании'],
  ['ch', 'che', 'switzerland', 'schweiz', 'suisse', 'svizzera', 'швейцария', 'швейцарии'],
  ['us', 'usa', 'united states', 'united states of america', 'сша'],
  ['ca', 'can', 'canada', 'канада'],
  ['es', 'esp', 'spain', 'españa', 'espana', 'испания'],
  ['it', 'ita', 'italy', 'italia', 'италия'],
  ['se', 'swe', 'sweden', 'sverige', 'швеция'],
  ['no', 'nor', 'norway', 'norge', 'норвегия'],
  ['dk', 'dnk', 'denmark', 'danmark', 'дания'],
];
const GEO_BY_NAME = new Map<string, readonly string[]>();
for (const names of GEO_NAMES) {
  for (const name of names) GEO_BY_NAME.set(name, names);
}

const FX_CODES = new Set([
  'AED', 'ALL', 'AUD', 'AZN', 'BAM', 'BDT', 'BGN', 'BRL', 'BYN', 'CAD', 'CHF', 'CLP', 'CNY', 'COP', 'CZK', 'DKK', 'EGP',
  'EUR', 'GBP', 'GEL', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'ISK', 'JPY', 'KES', 'KRW', 'KZT', 'MAD', 'MDL', 'MKD', 'MXN',
  'MYR', 'NGN', 'NOK', 'NZD', 'PEN', 'PHP', 'PKR', 'PLN', 'RON', 'RSD', 'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'UAH', 'UYU', 'VND',
  'ZAR',
]);

export function wikiLangsFor(languages: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  const add = (raw: string) => {
    const primary = raw.trim().toLowerCase().split(/[-_]/)[0] ?? '';
    const code = WIKI_ALIAS[primary] ?? primary;
    if (!WIKI_LANG_SET.has(code) || out.includes(code)) return;
    out.push(code);
  };
  for (const language of languages ?? []) add(language);
  add('en');
  return out;
}

export function isAllowedFactUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  if (FACT_HOSTS.has(parsed.hostname)) return true;
  if (CURRENCY_API_PAGES_HOST.test(parsed.hostname)) return true;
  return isWikipediaHost(parsed.hostname);
}

export function isPersonName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 5 || trimmed.length > 80) return false;
  return /^[\p{L}][\p{L}\p{M}'’.\- ]{2,78}[\p{L}.]$/u.test(trimmed);
}

export function titleMatchesPerson(name: string, title: string): boolean {
  const wanted = name.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter((token) => token.length > 2);
  if (!wanted.length) return false;
  const have = new Set(title.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean));
  return wanted.every((token) => have.has(token));
}

export function ageOn(bornIso: string, onIso: string): number | null {
  const born = parseDate(bornIso);
  const on = parseDate(onIso);
  if (!born || !on) return null;
  let age = on.year - born.year;
  if (on.month < born.month || (on.month === born.month && on.day < born.day)) age -= 1;
  if (age < 0 || age > 120) return null;
  return age;
}

export function readSummary(
  name: string,
  body: unknown,
): { title: string; description: string; extract: string; source: string; qid: string | null } | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (record.type !== 'standard') return null;
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  const description = typeof record.description === 'string' ? record.description.trim() : '';
  const extract = typeof record.extract === 'string' ? record.extract.trim() : '';
  if (!title || !description || !extract || !titleMatchesPerson(name, title)) return null;
  const source = wikipediaSource(record);
  if (!source) return null;
  const qid = typeof record.wikibase_item === 'string' && /^Q\d+$/.test(record.wikibase_item) ? record.wikibase_item : null;
  return { title, description, extract: extract.slice(0, EXTRACT_LIMIT), source, qid };
}

export function readOpenSearchTitle(body: unknown): string | null {
  if (!Array.isArray(body) || !Array.isArray(body[1])) return null;
  const title = body[1][0];
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

export function readOpenSearchTitles(body: unknown): string[] {
  if (!Array.isArray(body) || !Array.isArray(body[1])) return [];
  const titles: string[] = [];
  for (const entry of body[1]) {
    if (titles.length >= 5) break;
    if (typeof entry !== 'string') continue;
    const title = entry.trim();
    if (!title || titles.includes(title)) continue;
    titles.push(title);
  }
  return titles;
}

export function readWikidataSearch(
  body: unknown,
  name: string,
): { id: string; label: string; description: string } | null {
  return readWikidataMatches(body, name)[0] ?? null;
}

function readWikidataMatches(
  body: unknown,
  name: string,
): { id: string; label: string; description: string }[] {
  if (!body || typeof body !== 'object') return [];
  const search = (body as Record<string, unknown>).search;
  if (!Array.isArray(search)) return [];
  const matches: { id: string; label: string; description: string }[] = [];
  for (const row of search) {
    if (matches.length >= 5) break;
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const id = record.id;
    const label = record.label;
    if (typeof id !== 'string' || !/^Q\d+$/.test(id) || typeof label !== 'string' || !label.trim()) continue;
    if (!titleMatchesPerson(name, label)) continue;
    if (matches.some((match) => match.id === id)) continue;
    const description = typeof record.description === 'string' ? record.description.trim() : '';
    matches.push({ id, label: label.trim(), description });
  }
  return matches;
}

export function readSitelink(
  body: unknown,
  qid: string,
  languages: readonly string[],
): { lang: string; title: string } | null {
  const entity = entityOf(body, qid);
  if (!entity) return null;
  const sitelinks = entity.sitelinks;
  if (!sitelinks || typeof sitelinks !== 'object') return null;
  for (const lang of languages) {
    const link = (sitelinks as Record<string, unknown>)[`${lang}wiki`];
    if (!link || typeof link !== 'object') continue;
    const title = (link as Record<string, unknown>).title;
    if (typeof title === 'string' && title.trim()) return { lang, title: title.trim() };
  }
  return null;
}

export function readBirth(body: unknown): { iso: string; precision: number } | null {
  return readTimeClaim(body, 'P569');
}

function readTimeClaim(body: unknown, property: string): { iso: string; precision: number } | null {
  if (!body || typeof body !== 'object') return null;
  const claims = (body as Record<string, unknown>).claims;
  if (!claims || typeof claims !== 'object') return null;
  const rows = (claims as Record<string, unknown>)[property];
  if (!Array.isArray(rows) || !rows[0] || typeof rows[0] !== 'object') return null;
  const snak = (rows[0] as Record<string, unknown>).mainsnak;
  if (!snak || typeof snak !== 'object') return null;
  const datavalue = (snak as Record<string, unknown>).datavalue;
  if (!datavalue || typeof datavalue !== 'object') return null;
  const value = (datavalue as Record<string, unknown>).value;
  if (!value || typeof value !== 'object') return null;
  const time = (value as Record<string, unknown>).time;
  const precision = (value as Record<string, unknown>).precision;
  if (typeof time !== 'string' || typeof precision !== 'number') return null;
  const match = /^\+(\d{4})-(\d{2})-(\d{2})T/.exec(time);
  if (!match || precision < 9 || precision > 11) return null;
  const year = match[1];
  const month = precision >= 10 ? match[2] : '01';
  const day = precision >= 11 ? match[3] : '01';
  if (month === '00' || day === '00') return null;
  return { iso: `${year}-${month}-${day}`, precision };
}

export function readIntro(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const query = (body as Record<string, unknown>).query;
  if (!query || typeof query !== 'object') return null;
  const pages = (query as Record<string, unknown>).pages;
  if (!pages || typeof pages !== 'object') return null;
  const page = Object.values(pages as Record<string, unknown>)[0];
  if (!page || typeof page !== 'object') return null;
  const extract = (page as Record<string, unknown>).extract;
  if (typeof extract !== 'string') return null;
  const text = extract.trim();
  return text ? text.slice(0, EXTRACT_LIMIT) : null;
}

export function readEntityIds(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const claims = (body as Record<string, unknown>).claims;
  if (!claims || typeof claims !== 'object') return [];
  const rows = Object.values(claims as Record<string, unknown>).find(Array.isArray);
  if (!Array.isArray(rows)) return [];
  const ids: string[] = [];
  const ranked = [...rows].sort((a, b) => rankWeight(b) - rankWeight(a));
  for (const row of ranked) {
    if (rankWeight(row) < 0) continue;
    const id = entityIdOf(row);
    if (!id || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= 8) break;
  }
  return ids;
}

export function readLabels(body: unknown, languages: readonly string[] = ['en']): Record<string, string> {
  if (!body || typeof body !== 'object') return {};
  const entities = (body as Record<string, unknown>).entities;
  if (!entities || typeof entities !== 'object') return {};
  const wanted = [...languages, 'en'].map((lang) => lang.toLowerCase());
  const labels: Record<string, string> = {};
  for (const [id, entity] of Object.entries(entities as Record<string, unknown>)) {
    if (!entity || typeof entity !== 'object') continue;
    const bag = (entity as Record<string, unknown>).labels;
    if (!bag || typeof bag !== 'object') continue;
    for (const lang of wanted) {
      const entry = (bag as Record<string, unknown>)[lang];
      const value = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).value : undefined;
      if (typeof value === 'string' && value.trim()) {
        labels[id] = value.trim();
        break;
      }
    }
  }
  return labels;
}

export function readFrankfurter(body: unknown): FxRates | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (record.base !== 'USD' || typeof record.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(record.date)) return null;
  if (!record.rates || typeof record.rates !== 'object' || Array.isArray(record.rates)) return null;
  const rates: Record<string, number> = {};
  for (const [code, value] of Object.entries(record.rates as Record<string, unknown>)) {
    if (!FX_CODES.has(code)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    rates[code] = value;
  }
  return Object.keys(rates).length ? { date: record.date, base: 'USD', rates } : null;
}

/** Dated currency-api `usd` map. Values are already units of currency per 1 USD. */
export function readCurrencyApi(body: unknown, checkDate: string): FxRates | null {
  if (!CHECK_DATE.test(checkDate)) return null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record.date !== checkDate) return null;
  const usd = record.usd;
  if (!usd || typeof usd !== 'object' || Array.isArray(usd)) return null;
  const rates: Record<string, number> = {};
  for (const [code, value] of Object.entries(usd as Record<string, unknown>)) {
    const upper = code.toUpperCase();
    if (!FX_CODES.has(upper)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    rates[upper] = value;
  }
  return Object.keys(rates).length ? { date: checkDate, base: 'USD', rates } : null;
}

interface FactLookup {
  person: string | null;
  /** Two or more names replace the single person query. Each name is looked up alone. */
  people?: readonly string[];
  checkDate: string;
  languages?: readonly string[];
  countries?: readonly string[];
  search?: { baseUrl: string; apiKey: string } | null;
}

interface SearchHit {
  rerankScore: number;
  authority: number;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  siteName: string;
}

const DEATH_PHRASES = [
  'passed away',
  'obituary',
  'death',
  'died',
  'умерла',
  'умер',
  'скончал',
  'погибла',
  'погиб',
  'некролог',
  'gestorben',
  'overleden',
  'zmarł',
  'décédé',
  'falleció',
];

const SEARCH_TEXT_LIMIT = 128;
const SEARCH_COUNT = 8;
const SEARCH_TIMEOUT_MS = 10_000;

/** Biography search stays on DeepSeek for DeepSeek, Grok, and every NanoGPT profile. */
export function biographySearch(config: { aiBaseUrl: string; aiApiKey: string }): { baseUrl: string; apiKey: string } {
  const baseUrl = config.aiBaseUrl.trim() || 'https://api.deepseek.com';
  return { baseUrl: baseUrl.replace(/\/$/, ''), apiKey: config.aiApiKey };
}

const BIOGRAPHY_SEARCH_PROFILES = new Set<string>(['deepseek', 'grok', ...NANO_GPT_PROFILES.map((item) => item.id)]);

/** Null when the DeepSeek key is not in use. Qwen stays out. The profile does not switch the host. */
export function factSearchForCheck(
  config: { aiMode: 'stub' | 'real'; aiBaseUrl: string; aiApiKey: string },
  profile: { id: string },
): { baseUrl: string; apiKey: string } | null {
  if (config.aiMode !== 'real') return null;
  if (!BIOGRAPHY_SEARCH_PROFILES.has(profile.id)) return null;
  return biographySearch(config);
}

export async function loadFactSheet(
  options: FactLookup,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ person: PersonFact | null; people?: LandPersonFact[]; fx: FxRates | null }> {
  const people = (options.people ?? []).map((name) => name.trim()).filter((name) => name.length > 0);
  if (people.length > 1) {
    const [cards, fx] = await Promise.all([
      Promise.all(people.map(async (name) => ({ name, person: await loadPerson({ ...options, person: name }, fetchImpl) }))),
      fetchFx(options.checkDate, fetchImpl),
    ]);
    return { person: null, people: cards, fx };
  }
  const [person, fx] = await Promise.all([loadPerson(options, fetchImpl), fetchFx(options.checkDate, fetchImpl)]);
  return { person, fx };
}

async function loadPerson(options: FactLookup, fetchImpl: typeof fetch): Promise<PersonFact | null> {
  const name = typeof options.person === 'string' ? options.person.trim() : '';
  if (!name) return null;
  const countries = options.countries ?? [];
  const search = options.search ?? null;
  const [found, searched] = await Promise.all([
    fetchPerson(name, options.checkDate, options.languages ?? [], countries, fetchImpl),
    personFromSearch(name, options.checkDate, countries, search, fetchImpl),
  ]);
  return combinePerson(found, searched);
}

/** Wikipedia keeps the structured card. The extract the model reads must include the search biography. */
function combinePerson(wiki: PersonFact | null, searched: PersonFact | null): PersonFact | null {
  if (!wiki) return searched;
  if (!searched) return wiki;
  const searchText = searched.extract.trim();
  const wikiText = wiki.extract.trim();
  if (!searchText) return wiki;
  const extract = (searchText === wikiText ? searchText : `${searchText}\n${wikiText}`).slice(0, EXTRACT_LIMIT);
  return { ...wiki, extract };
}

async function personFromSearch(
  name: string,
  checkDate: string,
  countries: readonly string[],
  search: { baseUrl: string; apiKey: string } | null,
  fetchImpl: typeof fetch,
): Promise<PersonFact | null> {
  if (!isPersonName(name)) return null;
  const apiKey = search?.apiKey.trim() ?? '';
  if (!search || !apiKey) return null;
  const built = buildPersonSearch(name, countries, checkDate);
  const url = built ? deepSeekSearchUrl(search.baseUrl) : null;
  if (!built || !url) return null;
  try {
    const payload: Record<string, unknown> = { query: built.query, count: SEARCH_COUNT, need_content: false };
    if (built.oriQuestion) payload.ori_question = built.oriQuestion;
    const body = await postJsonSearch(url, apiKey, JSON.stringify(payload), fetchImpl);
    if (body == null) return null;
    return personFromSearchHits(name, checkDate, countries, readSearchHits(body));
  } catch {
    return null;
  }
}

function buildPersonSearch(
  name: string,
  countries: readonly string[],
  checkDate: string,
): { query: string; oriQuestion: string | null } | null {
  const country = countrySearchWord(countries);
  const query = biographySearchQuery(name, country, checkDate);
  if (!query) return null;
  return { query, oriQuestion: biographyQuestion(name, country, checkDate) };
}

function biographySearchQuery(name: string, country: string | null, checkDate: string): string | null {
  const place = country ? ` ${country}` : '';
  const dated = `"${name}"${place} spelling birth date age ${checkDate} gender occupation alive`;
  if (fitsSearchText(dated)) return dated;
  const undated = `"${name}"${place} spelling birth age gender occupation alive`;
  if (fitsSearchText(undated)) return undated;
  const short = `"${name}"${place} biography occupation alive`;
  if (fitsSearchText(short)) return short;
  return shortenSearchQuery(name, country);
}

function biographyQuestion(name: string, country: string | null, checkDate: string): string | null {
  const place = country ? ` in ${country}` : '';
  const full = `Canonical spelling, birth date, age on ${checkDate}, gender and occupation of ${name}${place}. Is ${name} alive?`;
  if (fitsSearchText(full)) return full;
  const mid = `Spelling, birth date, age on ${checkDate}, gender and occupation of ${name}${place}?`;
  if (fitsSearchText(mid)) return mid;
  const short = `Birth date, gender and occupation of ${name}?`;
  if (fitsSearchText(short)) return short;
  return null;
}

function shortenSearchQuery(name: string, country: string | null): string | null {
  const tail = country ? ` ${country}` : '';
  const chars = [...name];
  for (let length = chars.length - 1; length >= 1; length -= 1) {
    const cut = chars.slice(0, length).join('').trimEnd();
    if (!cut) continue;
    const query = `"${cut}"${tail}`;
    if (fitsSearchText(query) && query.includes(cut)) return query;
  }
  return null;
}

function fitsSearchText(value: string): boolean {
  const length = textLength(value);
  return length >= 1 && length <= SEARCH_TEXT_LIMIT && value.trim().length > 0;
}

function textLength(value: string): number {
  return [...value].length;
}

function countrySearchWord(countries: readonly string[]): string | null {
  for (const raw of countries) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/\s+/g, ' ');
    const norm = normalizeGeo(trimmed);
    if (!norm || isDialToken(norm)) continue;
    const group = GEO_BY_NAME.get(norm);
    if (!group) continue;
    const readable = group.slice(2);
    if (readable.includes(norm)) return presentCountry(trimmed);
    const preferred =
      readable.find((token) => textLength(token) > 3 && isLatinGeoName(token)) ??
      readable.find((token) => textLength(token) > 3);
    if (!preferred) continue;
    return geoLabel(preferred);
  }
  return null;
}

function presentCountry(shown: string): string {
  const trimmed = shown.trim().replace(/\s+/g, ' ');
  const lower = trimmed.toLocaleLowerCase('ru');
  const upper = trimmed.toLocaleUpperCase('ru');
  if (trimmed !== lower && trimmed !== upper) return trimmed;
  return geoLabel(lower);
}

function isLatinGeoName(name: string): boolean {
  return /^[\p{Script=Latin} ]+$/u.test(name);
}

function isDialToken(norm: string): boolean {
  return /^\+?\d+$/.test(norm);
}

function deepSeekSearchUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  const path = parsed.pathname.replace(/\/+$/, '');
  const base = `${parsed.origin}${path}`;
  return base.endsWith('/v1') ? `${base}/tools/search` : `${base}/v1/tools/search`;
}

async function postJsonSearch(url: string, apiKey: string, payload: string, fetchImpl: typeof fetch): Promise<unknown | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: payload,
      });
    } catch {
      return null;
    }
    if (response.ok) {
      try {
        return await response.json();
      } catch {
        return null;
      }
    }
    const retry = response.status === 429 || response.status >= 500;
    if (!retry || attempt === 1) return null;
  }
  return null;
}

function readSearchHits(body: unknown): SearchHit[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const results = (body as Record<string, unknown>).results;
  if (!Array.isArray(results)) return [];
  const hits: SearchHit[] = [];
  for (const row of results) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    hits.push({
      rerankScore: readScore(record.rerank_score, 0),
      authority: readScore(record.authority, -1),
      title: readText(record.title),
      url: readText(record.url),
      snippet: readText(record.snippet),
      summary: readText(record.summary),
      siteName: readText(record.site_name),
    });
  }
  return hits;
}

function readScore(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function personFromSearchHits(
  name: string,
  checkDate: string,
  countries: readonly string[],
  hits: readonly SearchHit[],
): PersonFact | null {
  const usable = hits.filter((hit) => keepSearchHit(hit, name, countries, checkDate));
  const chosen = chooseSearchHits(usable);
  if (!chosen.length) return null;
  const best = chosen[0];
  const text = chosen.map((hit) => [hit.title, hit.snippet, hit.summary].join('\n')).join('\n');
  const extract = chosen
    .map((hit) => hit.summary.trim() || hit.snippet.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, EXTRACT_LIMIT);
  return {
    name,
    source: best.url.trim(),
    description: searchDescription(best),
    extract,
    born: null,
    age_on_check_date: null,
    citizenship: citizenshipLabels(text),
    positions: [],
  };
}

function chooseSearchHits(hits: readonly SearchHit[]): SearchHit[] {
  const strong = hits.filter((hit) => hit.rerankScore >= 1.5 || hit.authority >= 3);
  const kept = strong.length ? strong : hits.filter((hit) => hit.rerankScore >= 1);
  return [...kept].sort((left, right) => right.rerankScore - left.rerankScore || right.authority - left.authority);
}

function keepSearchHit(hit: SearchHit, name: string, countries: readonly string[], checkDate: string): boolean {
  const url = hit.url.trim();
  if (!isHttpsHitUrl(url)) return false;
  const fields = [hit.title, hit.snippet, hit.summary];
  if (!fields.some((field) => titleMatchesPerson(name, field))) return false;
  const blob = fields.join('\n');
  if (isDeadHit(blob, checkDate)) return false;
  if (!listedCountries(countries).length) return true;
  return readableNamesFor(countries).some((token) => mentionsGeoName(blob, token));
}

function isHttpsHitUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  return true;
}

function isDeadHit(text: string, checkDate: string): boolean {
  if (hasDeathPhrase(text)) return true;
  const year = parseDate(checkDate)?.year;
  if (!year) return false;
  for (const match of text.matchAll(/(?<!\d)(\d{4})\s*[-–—]\s*(\d{4})(?!\d)/g)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start >= 1000 && start <= end && end < year) return true;
  }
  return false;
}

function hasDeathPhrase(text: string): boolean {
  const lower = text.toLowerCase();
  return DEATH_PHRASES.some((phrase) => phraseAtBoundary(lower, phrase));
}

function phraseAtBoundary(text: string, phrase: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(phrase, from);
    if (at < 0) return false;
    if (at === 0 || !isLetter(text[at - 1] ?? '')) return true;
    from = at + phrase.length;
  }
  return false;
}

function isLetter(char: string): boolean {
  return /[\p{L}\p{M}]/u.test(char);
}

function listedCountries(countries: readonly string[]): string[] {
  const out: string[] = [];
  for (const country of countries) {
    if (typeof country !== 'string') continue;
    const trimmed = country.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function readableNamesFor(countries: readonly string[]): string[] {
  const names: string[] = [];
  for (const country of listedCountries(countries)) {
    const norm = normalizeGeo(country);
    if (!norm || isDialToken(norm)) continue;
    const group = GEO_BY_NAME.get(norm);
    if (!group) continue;
    for (const name of group.slice(2)) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

function mentionsGeoName(text: string, name: string): boolean {
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}])${escapeRegExp(name)}(?![\\p{L}\\p{M}])`, 'iu');
  return pattern.test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function citizenshipLabels(text: string): string[] {
  const labels: string[] = [];
  for (const group of GEO_NAMES) {
    for (const name of group.slice(2)) {
      if (!mentionsGeoName(text, name)) continue;
      const label = geoLabel(name);
      if (!labels.includes(label)) labels.push(label);
    }
  }
  return labels;
}

function geoLabel(name: string): string {
  if (textLength(name) <= 3) return name.toLocaleUpperCase('ru');
  return name.replace(/\p{L}+/gu, (word) => {
    const chars = [...word];
    return (chars[0] ?? '').toLocaleUpperCase('ru') + chars.slice(1).join('');
  });
}

function searchDescription(hit: SearchHit): string {
  const title = hit.title.trim();
  if (title) return title;
  const site = hit.siteName.trim();
  if (site) return site;
  return firstSentence(hit.summary.trim() || hit.snippet.trim());
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const match = /^.+?[.!?。](?=\s|$)/.exec(trimmed);
  return (match?.[0] ?? trimmed).trim();
}

interface FoundPerson {
  name: string;
  source: string;
  description: string;
  extract: string;
  qid: string | null;
  wiki: { lang: string; title: string } | null;
}

async function fetchPerson(
  name: string,
  checkDate: string,
  languages: readonly string[],
  countries: readonly string[],
  fetchImpl: typeof fetch,
): Promise<PersonFact | null> {
  const trimmed = name.trim();
  if (!isPersonName(trimmed)) return null;
  const langs = wikiLangsFor(languages);
  try {
    const found = await findPerson(trimmed, langs, checkDate, countries, fetchImpl);
    if (!found) return null;
    const [birthBody, introBody, citizenshipBody, positionBody] = await Promise.all([
      found.qid ? getJsonRetry(claimsUrl(found.qid, 'P569'), fetchImpl) : Promise.resolve(null),
      found.wiki ? getJsonRetry(introUrl(found.wiki.lang, found.wiki.title), fetchImpl) : Promise.resolve(null),
      found.qid ? getJsonRetry(claimsUrl(found.qid, 'P27'), fetchImpl) : Promise.resolve(null),
      found.qid ? getJsonRetry(claimsUrl(found.qid, 'P39'), fetchImpl) : Promise.resolve(null),
    ]);
    const birth = readBirth(birthBody);
    const exact = birth && birth.precision >= 11 ? birth.iso : null;
    const citizenshipIds = readEntityIds(citizenshipBody);
    const positionIds = readEntityIds(positionBody);
    const ids = uniqueIds([...citizenshipIds, ...positionIds]);
    const labels = ids.length ? readLabels(await getJsonRetry(labelsUrl(ids, langs), fetchImpl), langs) : {};
    const intro = readIntro(introBody);
    return {
      name: found.name,
      source: found.source,
      description: found.description,
      extract: (intro ?? found.extract).slice(0, EXTRACT_LIMIT),
      born: exact,
      age_on_check_date: exact ? ageOn(exact, checkDate) : null,
      citizenship: labelsOf(citizenshipIds, labels),
      positions: labelsOf(positionIds, labels),
    };
  } catch {
    return null;
  }
}

async function findPerson(
  name: string,
  langs: string[],
  checkDate: string,
  countries: readonly string[],
  fetchImpl: typeof fetch,
): Promise<FoundPerson | null> {
  const geo = geoTokens(countries);
  const seen = new Set<string>();
  let count = 0;
  const consider = async (candidate: FoundPerson | null): Promise<FoundPerson | null> => {
    if (!candidate || count >= CANDIDATE_LIMIT) return null;
    const keys = candidateKeys(candidate);
    if (keys.some((key) => seen.has(key))) return null;
    for (const key of keys) seen.add(key);
    count += 1;
    if (!(await acceptsPerson(candidate, checkDate, geo, langs, fetchImpl))) return null;
    return candidate;
  };

  for (const lang of langs) {
    if (count >= CANDIDATE_LIMIT) return null;
    const direct = await consider(await summaryOf(lang, name, name, fetchImpl));
    if (direct) return direct;
    if (count >= CANDIDATE_LIMIT) return null;
    const titles = readOpenSearchTitles(await getJsonRetry(searchUrl(lang, name), fetchImpl));
    for (const title of titles) {
      if (!titleMatchesPerson(name, title) || seen.has(`${lang}:${title}`)) continue;
      if (count >= CANDIDATE_LIMIT) return null;
      const searched = await consider(await summaryOf(lang, title, name, fetchImpl));
      if (searched) return searched;
      if (count >= CANDIDATE_LIMIT) return null;
    }
  }

  for (const lang of langs) {
    if (count >= CANDIDATE_LIMIT) return null;
    const hits = readWikidataMatches(await getJsonRetry(wikidataSearchUrl(name, lang), fetchImpl), name);
    for (const hit of hits) {
      if (seen.has(hit.id)) continue;
      if (count >= CANDIDATE_LIMIT) return null;
      const fromData = await consider(await personFromWikidata(hit, name, langs, fetchImpl));
      if (fromData) return fromData;
      if (count >= CANDIDATE_LIMIT) return null;
    }
  }
  return null;
}

async function personFromWikidata(
  hit: { id: string; label: string; description: string },
  name: string,
  langs: string[],
  fetchImpl: typeof fetch,
): Promise<FoundPerson | null> {
  const entity = await getJsonRetry(entityUrl(hit.id, langs), fetchImpl);
  const sitelink = readSitelink(entity, hit.id, langs);
  if (sitelink) {
    const fromLink = await summaryOf(sitelink.lang, sitelink.title, name, fetchImpl);
    if (fromLink) return { ...fromLink, qid: fromLink.qid ?? hit.id };
  }
  const description = readEntityDescription(entity, hit.id, langs) || hit.description;
  const source = canonicalFactSource(`https://www.wikidata.org/wiki/${hit.id}`);
  if (!description || !source) return null;
  return {
    name: hit.label,
    source,
    description,
    extract: description.slice(0, EXTRACT_LIMIT),
    qid: hit.id,
    wiki: null,
  };
}

async function acceptsPerson(
  found: FoundPerson,
  checkDate: string,
  geo: ReadonlySet<string>,
  langs: readonly string[],
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (found.qid && (await diedOnOrBefore(found.qid, checkDate, fetchImpl))) return false;
  if (geo.size === 0) return true;
  if (!found.qid) return false;
  const body = await getJsonRetry(claimsUrl(found.qid, 'P27'), fetchImpl);
  if (body == null) return false;
  return citizenshipMatches(readEntityIds(body), geo, langs, fetchImpl);
}

async function diedOnOrBefore(qid: string, checkDate: string, fetchImpl: typeof fetch): Promise<boolean> {
  const body = await getJsonRetry(claimsUrl(qid, 'P570'), fetchImpl);
  if (body == null) return false;
  const death = readTimeClaim(body, 'P570');
  if (!death) return false;
  return isoOnOrBefore(death.iso, checkDate);
}

async function citizenshipMatches(
  ids: readonly string[],
  geo: ReadonlySet<string>,
  langs: readonly string[],
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (!ids.length) return false;
  const coded = await Promise.all(
    ids.map(async (id) => ({
      id,
      code: readCountryCode(await getJsonRetry(claimsUrl(id, 'P297'), fetchImpl)),
    })),
  );
  const needLabels: string[] = [];
  for (const row of coded) {
    if (row.code) {
      if (geo.has(row.code.toLowerCase())) return true;
      continue;
    }
    needLabels.push(row.id);
  }
  if (!needLabels.length) return false;
  const labels = readLabelLists(await getJsonRetry(labelsUrl(needLabels, langs), fetchImpl));
  for (const id of needLabels) {
    for (const label of labels[id] ?? []) {
      if (geo.has(normalizeGeo(label))) return true;
    }
  }
  return false;
}

function candidateKeys(candidate: FoundPerson): string[] {
  const keys: string[] = [];
  if (candidate.qid) keys.push(candidate.qid);
  if (candidate.wiki) keys.push(`${candidate.wiki.lang}:${candidate.wiki.title}`);
  if (!keys.length) keys.push(candidate.name.toLowerCase());
  return keys;
}

function geoTokens(countries: readonly string[]): Set<string> {
  const tokens = new Set<string>();
  for (const country of countries) {
    if (typeof country !== 'string') continue;
    const norm = normalizeGeo(country);
    if (!norm) continue;
    const names = GEO_BY_NAME.get(norm);
    if (!names) {
      tokens.add(norm);
      continue;
    }
    for (const name of names) tokens.add(name);
  }
  return tokens;
}

function normalizeGeo(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_|/]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function isoOnOrBefore(iso: string, onIso: string): boolean {
  const left = parseDate(iso);
  const right = parseDate(onIso);
  if (!left || !right) return false;
  if (left.year !== right.year) return left.year < right.year;
  if (left.month !== right.month) return left.month < right.month;
  return left.day <= right.day;
}

function readCountryCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const claims = (body as Record<string, unknown>).claims;
  if (!claims || typeof claims !== 'object') return null;
  const rows = (claims as Record<string, unknown>).P297;
  if (!Array.isArray(rows)) return null;
  let bestRank = -1;
  let code: string | null = null;
  for (const row of rows) {
    const rank = rankWeight(row);
    if (rank < 0) continue;
    if (code !== null && rank <= bestRank) continue;
    const value = stringClaim(row);
    if (!value || !/^[A-Za-z]{2}$/.test(value)) continue;
    bestRank = rank;
    code = value.toUpperCase();
  }
  return code;
}

function stringClaim(row: unknown): string | null {
  if (!row || typeof row !== 'object') return null;
  const snak = (row as Record<string, unknown>).mainsnak;
  if (!snak || typeof snak !== 'object') return null;
  const datavalue = (snak as Record<string, unknown>).datavalue;
  if (!datavalue || typeof datavalue !== 'object') return null;
  const value = (datavalue as Record<string, unknown>).value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function readLabelLists(body: unknown): Record<string, string[]> {
  if (!body || typeof body !== 'object') return {};
  const entities = (body as Record<string, unknown>).entities;
  if (!entities || typeof entities !== 'object') return {};
  const labels: Record<string, string[]> = {};
  for (const [id, entity] of Object.entries(entities as Record<string, unknown>)) {
    if (!entity || typeof entity !== 'object') continue;
    const bag = (entity as Record<string, unknown>).labels;
    if (!bag || typeof bag !== 'object') continue;
    const values: string[] = [];
    for (const entry of Object.values(bag as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const value = (entry as Record<string, unknown>).value;
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (trimmed && !values.includes(trimmed)) values.push(trimmed);
    }
    if (values.length) labels[id] = values;
  }
  return labels;
}

async function summaryOf(lang: string, title: string, wanted: string, fetchImpl: typeof fetch): Promise<FoundPerson | null> {
  const summary = readSummary(wanted, await getJsonRetry(summaryUrl(lang, title), fetchImpl));
  if (!summary) return null;
  const sourceLang = langFromSource(summary.source) ?? lang;
  return {
    name: summary.title,
    source: summary.source,
    description: summary.description,
    extract: summary.extract,
    qid: summary.qid,
    wiki: { lang: sourceLang, title: summary.title },
  };
}

async function fetchFx(checkDate: string, fetchImpl: typeof fetch): Promise<FxRates | null> {
  if (!CHECK_DATE.test(checkDate)) return null;
  const frankfurter = await fetchFrankfurter(checkDate, fetchImpl);
  const filler = await fetchCurrencyFiller(checkDate, fetchImpl);
  return mergeFx(checkDate, filler, frankfurter);
}

async function fetchFrankfurter(checkDate: string, fetchImpl: typeof fetch): Promise<FxRates | null> {
  const url = `https://api.frankfurter.app/${checkDate}?from=USD`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rates = readFrankfurter(await getJsonOnce(url, fetchImpl));
    if (rates) return rates;
  }
  return null;
}

async function fetchCurrencyFiller(checkDate: string, fetchImpl: typeof fetch): Promise<FxRates | null> {
  const jsDelivr = `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${checkDate}/v1/currencies/usd.json`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rates = readCurrencyApi(await getJsonOnce(jsDelivr, fetchImpl), checkDate);
    if (rates) return rates;
  }
  const pagesDev = `https://${checkDate}.currency-api.pages.dev/v1/currencies/usd.json`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rates = readCurrencyApi(await getJsonOnce(pagesDev, fetchImpl), checkDate);
    if (rates) return rates;
  }
  return null;
}

function mergeFx(checkDate: string, filler: FxRates | null, frankfurter: FxRates | null): FxRates | null {
  const rates: Record<string, number> = {};
  if (filler) {
    for (const [code, value] of Object.entries(filler.rates)) rates[code] = value;
  }
  if (frankfurter) {
    for (const [code, value] of Object.entries(frankfurter.rates)) rates[code] = value;
  }
  if (!Object.keys(rates).length) return null;
  return { date: checkDate, base: 'USD', rates };
}

function summaryUrl(lang: string, title: string): string {
  return `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`;
}

function searchUrl(lang: string, name: string): string {
  return `https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(name)}&limit=5&namespace=0&format=json`;
}

function introUrl(lang: string, title: string): string {
  return `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&titles=${encodeURIComponent(title)}&format=json`;
}

function wikidataSearchUrl(name: string, lang: string): string {
  return `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=${encodeURIComponent(lang)}&type=item&limit=5&format=json`;
}

function entityUrl(qid: string, languages: readonly string[]): string {
  const langs = languages.join('|');
  const sites = languages.map((lang) => `${lang}wiki`).join('|');
  return `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${qid}&props=sitelinks|descriptions&sitefilter=${sites}&languages=${langs}&format=json`;
}

function claimsUrl(qid: string, property: string): string {
  return `https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=${qid}&property=${property}&format=json`;
}

function labelsUrl(ids: string[], languages: readonly string[]): string {
  const langs = [...new Set([...languages, 'en'])].join('|');
  return `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids.join('|')}&props=labels&languages=${langs}&format=json`;
}

function entityIdOf(row: unknown): string | null {
  if (!row || typeof row !== 'object') return null;
  const snak = (row as Record<string, unknown>).mainsnak;
  if (!snak || typeof snak !== 'object') return null;
  const datavalue = (snak as Record<string, unknown>).datavalue;
  if (!datavalue || typeof datavalue !== 'object') return null;
  const value = (datavalue as Record<string, unknown>).value;
  if (!value || typeof value !== 'object') return null;
  const id = (value as Record<string, unknown>).id;
  return typeof id === 'string' && /^Q\d+$/.test(id) ? id : null;
}

function rankWeight(row: unknown): number {
  if (!row || typeof row !== 'object') return 0;
  const rank = (row as Record<string, unknown>).rank;
  if (rank === 'preferred') return 2;
  if (rank === 'normal') return 1;
  if (rank === 'deprecated') return -1;
  return 0;
}

function labelsOf(ids: string[], labels: Record<string, string>): string[] {
  return ids.map((id) => labels[id]).filter((label): label is string => !!label);
}

function uniqueIds(ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function entityOf(body: unknown, qid: string): Record<string, unknown> | null {
  if (!body || typeof body !== 'object') return null;
  const entities = (body as Record<string, unknown>).entities;
  if (!entities || typeof entities !== 'object') return null;
  const entity = (entities as Record<string, unknown>)[qid];
  if (!entity || typeof entity !== 'object') return null;
  return entity as Record<string, unknown>;
}

function readEntityDescription(body: unknown, qid: string, languages: readonly string[]): string {
  const entity = entityOf(body, qid);
  if (!entity) return '';
  const descriptions = entity.descriptions;
  if (!descriptions || typeof descriptions !== 'object') return '';
  for (const lang of [...languages, 'en']) {
    const entry = (descriptions as Record<string, unknown>)[lang];
    if (!entry || typeof entry !== 'object') continue;
    const value = (entry as Record<string, unknown>).value;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

async function getJsonRetry(url: string, fetchImpl: typeof fetch): Promise<unknown | null> {
  const first = await getJsonOnce(url, fetchImpl);
  if (first != null) return first;
  return getJsonOnce(url, fetchImpl);
}

async function getJsonOnce(url: string, fetchImpl: typeof fetch): Promise<unknown | null> {
  try {
    return await getJson(url, fetchImpl);
  } catch {
    return null;
  }
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<unknown | null> {
  if (!isAllowedFactUrl(url)) return null;
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
  });
  if (!response.ok) return null;
  return response.json();
}

function wikipediaSource(record: Record<string, unknown>): string | null {
  const content = record.content_urls;
  if (!content || typeof content !== 'object') return null;
  const desktop = (content as Record<string, unknown>).desktop;
  if (!desktop || typeof desktop !== 'object') return null;
  const page = (desktop as Record<string, unknown>).page;
  if (typeof page !== 'string') return null;
  return canonicalFactSource(page);
}

function canonicalFactSource(page: string): string | null {
  let url: URL;
  try {
    url = new URL(page);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  if (url.port && url.port !== '443') return null;
  if (isWikipediaHost(url.hostname)) {
    if (!url.pathname.startsWith('/wiki/')) return null;
    return url.origin + url.pathname;
  }
  if (url.hostname === 'www.wikidata.org' && /^\/wiki\/Q\d+$/.test(url.pathname)) return url.origin + url.pathname;
  return null;
}

function isWikipediaHost(hostname: string): boolean {
  const match = /^([a-z0-9-]+)\.wikipedia\.org$/.exec(hostname);
  return !!match && WIKI_LANG_SET.has(match[1]);
}

function langFromSource(source: string): string | null {
  try {
    const match = /^([a-z0-9-]+)\.wikipedia\.org$/.exec(new URL(source).hostname);
    return match && WIKI_LANG_SET.has(match[1]) ? match[1] : null;
  } catch {
    return null;
  }
}

function parseDate(iso: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}
