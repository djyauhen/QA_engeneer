import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { safeResolveUnderLanding, stripLandingCdnMacro } from '../static/landing-utils';
import { transformHtml } from '../stand/transform';
import { OUTLET_SITES, matchOutlet } from './outlets';

export const MAX_PAGE_TEXT_CHARS = 200_000;
export const MAX_AI_IMAGES = 8;
export const MIN_IMAGE_BYTES = 2048;
export const MAX_IMAGE_BYTES = 350_000;
const CONTEXT_RADIUS = 90;

export type ImageKind = 'content' | 'comment';
export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export interface PersonClaim {
  from_land_name: string | null;
  from_page_text: string | null;
  resolved: string | null;
  conflict: boolean;
}

export interface MaterialImage {
  ref: string;
  file: string;
  alt: string;
  caption: string;
  context: string;
  kind: ImageKind;
  /** Comment image that is not an avatar: a screenshot inside the comment text. */
  proof: boolean;
  claims_person: string | null;
  mime: ImageMime;
  buffer: Buffer;
}

/** One comment avatar as it appears in the landing HTML, before image dedupe. */
export interface CommentAvatarOccurrence {
  /** index.html or index.php */
  file: string;
  /** Commenter name, whitespace collapsed. */
  name: string;
  /** Trimmed and casefolded. */
  nameKey: string;
  /** SHA-256 of the avatar bytes. Same path or same bytes share this key. */
  photoKey: string;
  placeholder: boolean;
  /** data URL of this avatar, for a finding card. */
  screenshot: string;
}

export type LandingIndexFile = 'index.html' | 'index.php';

export interface AiMaterials {
  pageText: string;
  textTruncated: boolean;
  person: PersonClaim;
  images: MaterialImage[];
  commentAvatars: CommentAvatarOccurrence[];
  /** Set when the landing index was read. Absent when the folder has neither index. */
  indexFile?: LandingIndexFile;
}

const NAME_RE = /\p{Lu}\p{Ll}+(?:[-\s]+\p{Lu}\p{Ll}+){1,3}/u;
/** News-brand stems. They are not given names or surnames: Noovo-Info stays off the person. */
const OUTLET_BRAND_PART_RE = /^(?:info|infos|news|nieuws|tv|radio|online|media|press|noovo)$/iu;
const SKIP_NAME_RE = /favicon|pixel|spacer|sprite|blank|logo|icon/i;
// Whole class/id tokens only. A substring match treats "review" inside "preview" as a comment frame.
const COMMENT_MARKER_TOKEN_RE = /^(?:comments?|reviews?|otzyvy?|отзывы?|feedback)$/iu;
const COMMENT_ITEM_TOKEN_RE = /^(?:comment|review|otzyv|отзыв|feedback)$/iu;
const COMMENT_SECTION_TOKEN_RE = /^(?:comments|reviews|otzyvy|отзывы)$/iu;
const AVATAR_TOKEN_RE = /^(?:avatar|userpic|ava|userphoto|profilephoto)$/i;
const BODY_TOKEN_RE = /^(?:text|body|message|content|attachment|attachments)$/i;
const NAME_TOKEN_RE = /^(?:name|author|user|username|nick|nickname)$/i;
const NAME_REJECT_RE = /text|body|message/i;
const PLACEHOLDER_RE =
  /(?:^|[^a-z0-9])(?:placeholder|default[-_]?avatar|no[-_]?photo|no[-_]?avatar|anon(?:ymous)?|silhouette|userpic|stub|blank|nophoto)(?:[^a-z0-9]|$)/i;
// Single-token controls (Reply, Répondre, Ответить, …). Jaime is a given name and stays out of this list.
// J'aime is already a non-name: the apostrophe fails PERSON_NAME_EXACT, and it is not stripped.
const NOT_A_PERSON_RE =
  /^(?:comments?|reviews?|repl(?:y|ies)|répondre|antworten|antwort|responder|responde|rispondi|ответить|yanıtla|antwoord|svara|partager|likes?|share|read|more|show|hide|users?|admin|guest|anonymous|feedback|otzyv|отзыв|отзывы)$/iu;
const PERSON_WORD = String.raw`\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)?`;
const PERSON_INITIAL = String.raw`\p{Lu}\.?`;
// One to three name words, then an optional trailing initial (Stéphane M.). A lone initial does not match.
const PERSON_NAME_EXACT = new RegExp(
  `^${PERSON_WORD}(?:[ \\u00a0]+${PERSON_WORD}){0,2}(?:[ \\u00a0]+${PERSON_INITIAL})?$`,
  'u',
);
/** Comment avatars above this size are skipped: the finding card stores the bytes as a data URL. */
const COMMENT_AVATAR_MAX_BYTES = 2_000_000;
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const MARK_OPEN = '\uE000';
const MARK_CLOSE = '\uE001';
const MARK_RE = /\uE000\d+\uE001/g;
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;

const EMPTY_PERSON: PersonClaim = { from_land_name: null, from_page_text: null, resolved: null, conflict: false };

export function buildAiMaterials(landingFolder: string, landName: string, _checkDateIso?: string): AiMaterials {
  const index = readLandingIndex(landingFolder);
  if (index === null) {
    const person = resolvePerson(landName, null, '');
    return { pageText: '', textTruncated: false, person, images: [], commentAvatars: [] };
  }
  const cleaned = cleanHtml(index.html);
  const parsed = parseTags(cleaned);
  const extracted = visibleText(parsed);
  const person = resolvePerson(landName, firstH1(cleaned), extracted.pageText);
  const celebrity = person.from_land_name ?? person.resolved;
  const images = selectImages(landingFolder, cleaned, parsed, person.resolved, celebrity);
  const commentAvatars = collectCommentAvatars(landingFolder, cleaned, parsed, celebrity, index.file);
  return {
    pageText: extracted.pageText,
    textTruncated: extracted.textTruncated,
    person,
    images,
    commentAvatars,
    indexFile: index.file,
  };
}

export interface AiPageText {
  pageText: string;
  textTruncated: boolean;
  source: 'rendered' | 'transformed';
}

/** Rendered stand text wins. Otherwise the archive is transformed the same way the stand serves it. */
export function pageTextForAi(
  rawHtml: string,
  options: { formHtml: string; brandName: string; cdnBase: string; isolated: boolean; keitaro?: boolean },
  rendered: string | null,
): AiPageText {
  const renderedText = collapse(rendered ?? '');
  if (renderedText) {
    const textTruncated = renderedText.length > MAX_PAGE_TEXT_CHARS;
    return {
      pageText: textTruncated ? renderedText.slice(0, MAX_PAGE_TEXT_CHARS) : renderedText,
      textTruncated,
      source: 'rendered',
    };
  }
  const transformed = extractPageText(transformHtml(rawHtml, options));
  return { ...transformed, source: 'transformed' };
}

export function extractPageText(html: string): { pageText: string; textTruncated: boolean } {
  return visibleText(parseTags(cleanHtml(html)));
}

function readLandingIndex(landingFolder: string): { file: 'index.html' | 'index.php'; html: string } | null {
  for (const name of ['index.html', 'index.php'] as const) {
    const file = path.join(landingFolder, name);
    try {
      if (fs.statSync(file).isFile()) {
        return { file: name, html: fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') };
      }
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

export function readLandingIndexHtml(landingFolder: string): string | null {
  return readLandingIndex(landingFolder)?.html ?? null;
}

function cleanHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\?[\s\S]*?\?>/g, ' ')
    .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, ' ');
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x27;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function collapse(text: string): string {
  return text.replace(/[\s\u00a0]+/g, ' ').trim();
}

function visibleText(parsed: ParsedTags): { pageText: string; textTruncated: boolean } {
  const fullText = collapse(decodeEntities(parsed.marked.replace(MARK_RE, ' ')));
  const textTruncated = fullText.length > MAX_PAGE_TEXT_CHARS;
  return {
    pageText: textTruncated ? fullText.slice(0, MAX_PAGE_TEXT_CHARS) : fullText,
    textTruncated,
  };
}

function firstH1(cleaned: string): string | null {
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(cleaned);
  if (!match) return null;
  const text = collapse(decodeEntities(match[1].replace(TAG_RE, ' ')));
  return text || null;
}

interface TagFrame {
  name: string;
  comment: boolean;
  tokens: string[];
  start: number;
  end: number;
}

interface RawImg {
  tag: string;
  offset: number;
  inComment: boolean;
  /** The picture next to the commenter name. An image inside the comment text is not an avatar. */
  avatar: boolean;
  /**
   * Innermost single comment item that contains this image.
   * A wide comments/reviews/preview wrapper is not an item, so an article image
   * in that wrapper does not become a comment avatar.
   */
  commentFrame: TagFrame | null;
}

interface ParsedTags {
  marked: string;
  imgs: RawImg[];
}

function isCommentMarker(marker: string): boolean {
  return markerTokens(marker).some((token) => COMMENT_MARKER_TOKEN_RE.test(token));
}

function containsNestedComment(region: TagFrame, regions: TagFrame[]): boolean {
  return regions.some((other) => other !== region && other.start > region.start && other.end <= region.end);
}

/**
 * A comment-marked leaf that also holds the article (several figures, a figure plus
 * other images, or a section class wrapped around a figure) is not one comment item.
 * A flat comment list with no figures stays a leaf so each avatar can still be named.
 */
function leafMixesArticle(block: string, tokens: string[]): boolean {
  if (tokens.some((token) => COMMENT_ITEM_TOKEN_RE.test(token))) return false;
  const figureCount = (block.match(/<figure\b/gi) ?? []).length;
  if (figureCount === 0) return false;
  const outside = block.replace(/<figure\b[\s\S]*?<\/figure\s*>/gi, ' ');
  if (/<img\b/i.test(outside)) return true;
  if (figureCount >= 2) return true;
  const sectionOnly = tokens.some((token) => COMMENT_SECTION_TOKEN_RE.test(token)) && !tokens.some((token) => COMMENT_ITEM_TOKEN_RE.test(token));
  return sectionOnly;
}

/** Innermost comment item for this image, or null when it only sits in a wide wrapper. */
function commentItemFrame(offset: number, regions: TagFrame[], cleaned: string): TagFrame | null {
  const containing = regions
    .filter((region) => offset >= region.start && offset < region.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start) || b.start - a.start);
  for (const region of containing) {
    if (containsNestedComment(region, regions)) continue;
    const block = cleaned.slice(region.start, region.end);
    if (leafMixesArticle(block, region.tokens)) continue;
    return region;
  }
  return null;
}

function figureRangesOf(cleaned: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const figureRe = /<figure\b[\s\S]*?<\/figure\s*>/gi;
  let figure: RegExpExecArray | null;
  while ((figure = figureRe.exec(cleaned)) !== null) ranges.push([figure.index, figure.index + figure[0].length]);
  return ranges;
}

/**
 * A comment row without class "comment" (a name plus pictures inside a comments wrapper).
 * An article figure stays out. The picture beside the name is still the only avatar.
 */
function assignCommentRows(cleaned: string, imgs: RawImg[], regions: TagFrame[]): void {
  const figures = figureRangesOf(cleaned);
  const cache = new Map<string, TagFrame>();
  for (const img of imgs) {
    if (img.commentFrame) continue;
    if (figures.some(([start, end]) => img.offset >= start && img.offset < end)) continue;
    const region = regions
      .filter((item) => img.offset >= item.start && img.offset < item.end)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    if (!region) continue;
    const block = cleaned.slice(region.start, region.end);
    const imgRel = img.offset - region.start;
    const anchors = nameAnchors(block);
    if (!anchors.length) continue;
    const rows = scanElements(block).filter((element) => {
      if (imgRel < element.contentStart || imgRel >= element.contentEnd) return false;
      const inside = anchors.filter(
        (anchor) => anchor.contentStart >= element.contentStart && anchor.contentEnd <= element.contentEnd,
      );
      return inside.length === 1;
    });
    if (!rows.length) continue;
    rows.sort((a, b) => a.contentEnd - a.contentStart - (b.contentEnd - b.contentStart));
    const row = rows[0];
    const start = region.start + row.contentStart;
    const end = region.start + row.contentEnd;
    const key = `${start}:${end}`;
    let frame = cache.get(key);
    if (!frame) {
      frame = { name: 'div', comment: true, tokens: ['comment'], start, end };
      cache.set(key, frame);
    }
    img.commentFrame = frame;
  }
}

function imgHasAvatarToken(tag: string): boolean {
  const marker = `${attrOf(tag, 'class') ?? ''} ${attrOf(tag, 'id') ?? ''}`;
  return markerTokens(marker).some((token) => AVATAR_TOKEN_RE.test(token));
}

function nameAnchors(block: string): ElementSpan[] {
  const elements = scanElements(block);
  const authors = elements.filter((element) => element.author && acceptName(elementText(block, element), null));
  if (authors.length) return authors;
  return elements.filter(
    (element) => !element.reject && !insideReject(element, elements) && acceptName(elementText(block, element), null),
  );
}

function bodyStartAfter(elements: ElementSpan[], nameEnd: number): number | null {
  let start: number | null = null;
  for (const element of elements) {
    if (!element.body || element.contentStart < nameEnd) continue;
    if (start === null || element.contentStart < start) start = element.contentStart;
  }
  return start;
}

function insideAvatarBox(elements: ElementSpan[], imgAt: number): boolean {
  return elements.some((element) => element.avatar && imgAt >= element.contentStart && imgAt <= element.contentEnd);
}

/** Beside the name: before it, inside it, or in the header row before the comment text. */
function besideName(imgAt: number, name: ElementSpan, bodyAt: number | null, explicitAvatar: boolean): boolean {
  if (bodyAt !== null && imgAt >= bodyAt) return false;
  if (imgAt <= name.contentEnd) return true;
  if (bodyAt !== null && imgAt < bodyAt) return true;
  return explicitAvatar;
}

/**
 * One photo per commenter: the image next to the name.
 * A later image in the same comment is an attachment and is not that user's photo.
 */
function markCommentAvatars(cleaned: string, imgs: RawImg[]): void {
  const groups = new Map<TagFrame, RawImg[]>();
  for (const img of imgs) {
    if (!img.commentFrame) continue;
    const list = groups.get(img.commentFrame) ?? [];
    list.push(img);
    groups.set(img.commentFrame, list);
  }
  const chosen = new Set<RawImg>();
  for (const [frame, group] of groups) {
    const block = cleaned.slice(frame.start, frame.end);
    const elements = scanElements(block);
    const anchors = nameAnchors(block).sort((a, b) => a.contentStart - b.contentStart || a.contentEnd - b.contentEnd);
    if (!anchors.length) {
      if (group.length === 1) chosen.add(group[0]);
      continue;
    }
    const used = new Set<RawImg>();
    for (const anchor of anchors) {
      const bodyAt = bodyStartAfter(elements, anchor.contentEnd);
      let best: RawImg | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      let bestClassed = false;
      for (const img of group) {
        if (used.has(img)) continue;
        const at = img.offset - frame.start;
        const classed = imgHasAvatarToken(img.tag) || insideAvatarBox(elements, at);
        if (!besideName(at, anchor, bodyAt, classed)) continue;
        const distance = distanceToElement(anchor, at);
        const closer = best === null || (classed === bestClassed ? distance < bestDistance : classed);
        if (!closer) continue;
        best = img;
        bestDistance = distance;
        bestClassed = classed;
      }
      if (!best) continue;
      chosen.add(best);
      used.add(best);
    }
  }
  for (const img of imgs) {
    const inside = img.commentFrame !== null;
    const avatar = chosen.has(img);
    img.avatar = avatar;
    img.inComment = inside;
    if (!avatar) img.commentFrame = null;
  }
}

function parseTags(cleaned: string): ParsedTags {
  const imgs: RawImg[] = [];
  const stack: TagFrame[] = [];
  const commentRegions: TagFrame[] = [];
  const marked = cleaned.replace(TAG_RE, (full: string, slash: string, name: string, attrs: string, offset: number) => {
    const tag = name.toLowerCase();
    if (tag === 'img') {
      imgs.push({ tag: full, offset, inComment: false, avatar: false, commentFrame: null });
      return ` ${MARK_OPEN}${imgs.length - 1}${MARK_CLOSE} `;
    }
    if (VOID_TAGS.has(tag) || full.endsWith('/>')) return ' ';
    if (slash) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === tag) {
          stack[i].end = offset;
          stack.length = i;
          break;
        }
      }
      return ' ';
    }
    const marker = `${attrOf(attrs, 'class') ?? ''} ${attrOf(attrs, 'id') ?? ''}`;
    const tokens = markerTokens(marker);
    const comment = isCommentMarker(marker);
    const frame: TagFrame = { name: tag, comment, tokens, start: offset, end: cleaned.length };
    if (comment) commentRegions.push(frame);
    stack.push(frame);
    return ' ';
  });
  for (const img of imgs) {
    img.commentFrame = commentItemFrame(img.offset, commentRegions, cleaned);
  }
  assignCommentRows(cleaned, imgs, commentRegions);
  markCommentAvatars(cleaned, imgs);
  return { marked, imgs };
}

function attrOf(source: string, name: string): string | null {
  const re = new RegExp(`(?:^|[\\s"'/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = re.exec(source);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function tokens(name: string): string[] {
  return name.split(/[-\s]+/).filter(Boolean);
}

function personKey(name: string): string {
  return tokens(name).join(' ').toLowerCase();
}

const LAND_NAME_JOIN = ' + ';

function splitLandNames(name: string): string[] {
  return name.split(LAND_NAME_JOIN).map((part) => collapse(part)).filter(Boolean);
}

/**
 * NAME_RE stops a word at the next capital, so "McSween" is only "Mc".
 * Glue that capital back when the cut word is the Mc/Mac prefix.
 */
function nameMatch(text: string): string | null {
  const match = NAME_RE.exec(text);
  if (!match) return null;
  let found = match[0];
  const rest = text.slice((match.index ?? 0) + found.length);
  const tail = /^\p{Lu}\p{Ll}+/u.exec(rest);
  const last = found.split(/[-\s]+/).pop() ?? '';
  if (tail && /^(?:Mc|Mac)$/u.test(last)) found += tail[0];
  return found;
}

/** One field may list several celebrities as "A + B + C". Hyphens stay inside a name. */
function namesInField(field: string): string[] {
  const pieces = field.includes(LAND_NAME_JOIN) ? field.split(LAND_NAME_JOIN) : [field];
  const names: string[] = [];
  for (const piece of pieces) {
    const text = collapse(piece);
    if (!text) continue;
    const name = personalName(nameMatch(text), text);
    if (name) names.push(name);
  }
  return names;
}

// Pipe fields stay separate (GEO|…|Outlet|Person|Amount). Without a pipe, only underscores are normalized.
function personFromLand(landName: string): { name: string | null; outlet: string | null } {
  const raw = landName ?? '';
  if (!raw.includes('|')) {
    const names = namesInField(collapse(raw.replace(/_/g, ' ')));
    return { name: names.length ? names.join(LAND_NAME_JOIN) : null, outlet: null };
  }
  const segments = raw.split('|').map((segment) => collapse(segment.replace(/_/g, ' ')));
  let name: string | null = null;
  let outlet: string | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const names = namesInField(segments[i]);
    if (!names.length) continue;
    name = names.join(LAND_NAME_JOIN);
    outlet = segments[i - 1] || null;
  }
  return { name, outlet };
}

/** Same outlet segment `personFromLand` keeps out of the person name. No pipes → null. */
export function outletFromCardName(cardName: string): string | null {
  return personFromLand(cardName).outlet;
}

/** Person from the land title: drop a catalog outlet, then a trailing brand that the catalog missed. */
function personalName(match: string | null, context: string): string | null {
  if (!match) return null;
  let current = match.trim();
  const listed = matchOutlet(context);
  if (listed) {
    const site = OUTLET_SITES.find((item) => item.name === listed.name);
    const phrases = site ? [site.name, ...site.phrases, ...site.tokens] : [listed.name];
    current = cutOutletEdges(current, phrases);
  }
  if (!current) return null;
  return stripUnlistedBrandTail(current);
}

function cutOutletEdges(name: string, phrases: readonly string[]): string {
  let current = name.trim();
  const suffix = edgePhrase(current, phrases, 'end');
  if (suffix) current = current.slice(0, current.length - suffix.length).trim();
  const prefix = edgePhrase(current, phrases, 'start');
  if (prefix) current = current.slice(prefix.length).trim();
  return current;
}

function edgePhrase(name: string, phrases: readonly string[], edge: 'start' | 'end'): string | null {
  const lowerHay = name.toLowerCase();
  let best: string | null = null;
  for (const phrase of phrases) {
    const needle = phrase.trim();
    if (!needle) continue;
    const at = edge === 'start' ? 0 : name.length - needle.length;
    if (at < 0 || lowerHay.slice(at, at + needle.length) !== needle.toLowerCase()) continue;
    const boundary = edge === 'start' ? name[needle.length] : name[at - 1];
    if (boundary && /[\p{L}\p{N}]/u.test(boundary)) continue;
    if (!best || needle.length > best.length) best = name.slice(at, at + needle.length);
  }
  return best;
}

function isPersonalNamePart(part: string): boolean {
  if (OUTLET_BRAND_PART_RE.test(part)) return false;
  if (/^\p{Lu}\p{Ll}+$/u.test(part)) return true;
  return /^(?:Mc|Mac)\p{Lu}\p{Ll}+$/u.test(part);
}

function looksLikePersonalNameWord(word: string): boolean {
  const parts = word.split('-').filter(Boolean);
  return parts.length > 0 && parts.length <= 4 && parts.every((part) => isPersonalNamePart(part));
}

/** Last one or two words that are a brand (Noovo, Info), not a given name or a surname. */
function stripUnlistedBrandTail(name: string): string | null {
  const words = name.split(/\s+/).filter(Boolean);
  let dropped = 0;
  while (words.length > 0 && dropped < 2) {
    const last = words[words.length - 1] ?? '';
    if (looksLikePersonalNameWord(last)) break;
    const trimmed = trimBrandParts(last);
    if (trimmed && trimmed !== last) {
      words[words.length - 1] = trimmed;
      dropped += 1;
      continue;
    }
    words.pop();
    dropped += 1;
  }
  if (!words.length || !words.some((word) => looksLikePersonalNameWord(word))) return null;
  return words.join(' ');
}

function trimBrandParts(word: string): string | null {
  const parts = word.split('-').filter(Boolean);
  let end = parts.length;
  let cut = 0;
  while (end > 0 && cut < 2 && !isPersonalNamePart(parts[end - 1] ?? '')) {
    end -= 1;
    cut += 1;
  }
  if (end === parts.length) return word;
  if (end === 0) return null;
  return parts.slice(0, end).join('-');
}

function nameOccurs(text: string, name: string): boolean {
  const parts = tokens(name);
  if (!parts.length || !text) return false;
  const body = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]+');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'u').test(text);
}

/** Name words in order. A hyphen and a space are the same separator, and the whole string is not one includes. */
function personMentioned(text: string, name: string): boolean {
  const parts = tokens(name);
  if (!parts.length || !text) return false;
  const body = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]+');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

function scanPerson(text: string, person: string | null, outlet: string | null): string | null {
  if (!text) return null;
  const re = new RegExp(NAME_RE.source, 'gu');
  const outletKey = outlet ? collapse(outlet).toLowerCase() : '';
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const found = match[0];
    // A run of title-case words is a menu (Nouvelles Vidéos Chroniques Régions), not a person.
    if (found.split(/\s+/).filter(Boolean).length >= 4) continue;
    if (!tokens(found).some((token) => isPersonalNamePart(token))) continue;
    const first = tokens(found)[0]?.toLowerCase() ?? '';
    // Outlet label plus section names (Index Zid Vijesti Sport) is not a person. Keep looking.
    if (outletKey && first === outletKey && !splitLandNames(person ?? '').some((name) => personKey(name) === personKey(found))) continue;
    return found;
  }
  return null;
}

function nameTokenSlice(whole: string, part: string): boolean {
  const haystack = tokens(whole);
  const needle = tokens(part).map((token) => token.toLowerCase());
  if (!needle.length || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    if (needle.every((token, j) => haystack[i + j].toLowerCase() === token)) return true;
  }
  return false;
}

function pagePerson(h1: string | null, pageText: string, person: string | null, outlet: string | null): string | null {
  const names = person ? splitLandNames(person) : [];
  // h1 that is a contiguous slice of a land name (often shorter, without the offer) is the page person.
  if (person && h1) {
    const fromHeading = scanPerson(h1, person, outlet);
    if (fromHeading && names.some((name) => nameTokenSlice(name, fromHeading))) return fromHeading;
    const inHeading = names.filter((name) => nameOccurs(h1, name));
    if (names.length === 1 && inHeading.length) return person;
    if (inHeading.length === 1) return inHeading[0];
    if (inHeading.length > 1) return person;
  }
  const mentioned = names.filter((name) => (h1 && nameOccurs(h1, name)) || nameOccurs(pageText, name));
  if (names.length === 1 && mentioned.length) return person;
  if (mentioned.length === 1) return mentioned[0];
  if (mentioned.length > 1 && person) return person;
  return scanPerson(h1 ?? '', person, outlet) ?? scanPerson(pageText, person, outlet);
}

/** Page name that is one land celebrity, trimmed the same way a single land name is trimmed to the page. */
function confirmedLandName(pageName: string, landNames: string[]): string | null {
  const pageKey = personKey(pageName);
  for (const land of landNames) {
    if (personKey(land) === pageKey) return collapse(pageName);
    if (!nameTokenSlice(land, pageName)) continue;
    const landTokens = tokens(land);
    const pageTokens = tokens(pageName).map((token) => token.toLowerCase());
    if (pageTokens.length >= landTokens.length) continue;
    for (let i = 0; i + pageTokens.length <= landTokens.length; i += 1) {
      if (pageTokens.every((token, j) => landTokens[i + j].toLowerCase() === token)) {
        return landTokens.slice(i, i + pageTokens.length).join(' ');
      }
    }
  }
  return null;
}

function resolvePerson(landName: string, h1: string | null, pageText: string): PersonClaim {
  const landHit = personFromLand(landName);
  let fromLand = landHit.name;
  const landNames = fromLand ? splitLandNames(fromLand) : [];
  const fromPage = pagePerson(h1, pageText, fromLand, landHit.outlet);
  if (landNames.length <= 1 && fromLand && fromPage) {
    // The land name often ends with the offer (PL_Andrzej_Duda_Mifix); keep only the part the page confirms.
    const land = tokens(fromLand);
    const page = tokens(fromPage).map((token) => token.toLowerCase());
    if (land.length > page.length) {
      for (let i = 0; i + page.length <= land.length; i += 1) {
        if (page.every((token, j) => land[i + j].toLowerCase() === token)) {
          fromLand = land.slice(i, i + page.length).join(' ');
          break;
        }
      }
    }
  }
  if (!fromLand && !fromPage) return { ...EMPTY_PERSON };
  const confirmed = landNames.length > 1 && fromPage ? confirmedLandName(fromPage, landNames) : null;
  const resolved = collapse(confirmed ?? fromLand ?? fromPage ?? '');
  const conflict =
    landNames.length > 1
      ? !!fromLand && !!fromPage && !confirmed && personKey(fromLand) !== personKey(fromPage)
      : !!fromLand && !!fromPage && personKey(fromLand) !== personKey(fromPage);
  return {
    from_land_name: fromLand ? collapse(fromLand) : null,
    from_page_text: fromPage ? collapse(fromPage) : null,
    resolved: resolved || null,
    conflict,
  };
}

function sniffMime(buffer: Buffer, ext: string): ImageMime | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('latin1') === '\x89PNG') return 'image/png';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.length >= 4 && buffer.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return null;
}

function resolveImageFile(landingFolder: string, raw: string): string | null {
  let ref = decodeEntities(raw.trim());
  const withoutCdn = stripLandingCdnMacro(ref);
  // Other leading {{...}} macros stay a single strip. Do not run that strip after {{cdn}}, or a second macro would be eaten.
  ref = withoutCdn === ref || withoutCdn.startsWith('//') ? ref.replace(/^\{\{[^}]*\}\}\/?/, '') : withoutCdn;
  ref = ref.split('#')[0].split('?')[0].trim();
  ref = ref.replace(/^\.\//, '');
  if (/^\/(?!\/)/.test(ref)) ref = ref.replace(/^\/+/, '');
  try {
    ref = decodeURIComponent(ref);
  } catch {
    /* keep raw reference */
  }
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return null;
  const resolved = safeResolveUnderLanding(landingFolder, ref);
  if (!resolved) return null;
  const ext = path.extname(resolved).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return null;
  if (SKIP_NAME_RE.test(path.basename(resolved))) return null;
  return resolved;
}

function candidateSources(tag: string): string[] {
  const out: string[] = [];
  const src = attrOf(tag, 'src');
  const dataSrc = attrOf(tag, 'data-src');
  const srcset = attrOf(tag, 'srcset');
  if (src) out.push(src);
  if (dataSrc) out.push(dataSrc);
  const first = srcset?.split(',')[0]?.trim().split(/\s+/)[0];
  if (first) out.push(first);
  return out;
}

interface Candidate {
  file: string;
  alt: string;
  caption: string;
  context: string;
  kind: ImageKind;
  avatar: boolean;
  buffer: Buffer;
  mime: ImageMime;
  order: number;
}

function figureCaption(cleaned: string, ranges: Array<[number, number]>, offset: number): string {
  const range = ranges.find(([start, end]) => offset > start && offset < end);
  if (!range) return '';
  const inner = cleaned.slice(range[0], range[1]);
  const match = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption\s*>/i.exec(inner);
  return match ? collapse(decodeEntities(match[1].replace(TAG_RE, ' '))) : '';
}

function selectImages(
  landingFolder: string,
  cleaned: string,
  parsed: ParsedTags,
  resolved: string | null,
  celebrity: string | null,
): MaterialImage[] {
  const figureRanges: Array<[number, number]> = [];
  const figureRe = /<figure\b[\s\S]*?<\/figure\s*>/gi;
  let figure: RegExpExecArray | null;
  while ((figure = figureRe.exec(cleaned)) !== null) figureRanges.push([figure.index, figure.index + figure[0].length]);

  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  parsed.imgs.forEach((img, order) => {
    for (const source of candidateSources(img.tag)) {
      const file = resolveImageFile(landingFolder, source);
      if (!file) continue;
      let buffer: Buffer;
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size < MIN_IMAGE_BYTES || stat.size > MAX_IMAGE_BYTES) continue;
        buffer = fs.readFileSync(file);
      } catch {
        continue;
      }
      const mime = sniffMime(buffer, path.extname(file).toLowerCase());
      if (!mime) continue;
      const hash = createHash('sha256').update(buffer).digest('hex');
      if (seen.has(hash)) return;
      seen.add(hash);
      const marker = `${MARK_OPEN}${order}${MARK_CLOSE}`;
      const at = parsed.marked.indexOf(marker);
      const before = parsed.marked.slice(Math.max(0, at - CONTEXT_RADIUS * 4), at).replace(MARK_RE, ' ');
      const after = parsed.marked.slice(at + marker.length, at + marker.length + CONTEXT_RADIUS * 4).replace(MARK_RE, ' ');
      const beforeText = collapse(decodeEntities(before)).slice(-CONTEXT_RADIUS);
      const afterText = collapse(decodeEntities(after)).slice(0, CONTEXT_RADIUS);
      const alt = collapse(decodeEntities(attrOf(img.tag, 'alt') ?? ''));
      const title = collapse(decodeEntities(attrOf(img.tag, 'title') ?? ''));
      candidates.push({
        file: path.relative(landingFolder, file).split(path.sep).join('/'),
        alt,
        caption: figureCaption(cleaned, figureRanges, img.offset) || title,
        context: collapse(`${beforeText} ${afterText}`),
        kind: img.inComment ? 'comment' : 'content',
        avatar: img.avatar,
        buffer,
        mime,
        order,
      });
      return;
    }
  });

  const mentionNames = splitLandNames(celebrity ?? resolved ?? '');
  const mentions = (candidate: Candidate): boolean =>
    mentionNames.some((name) => personMentioned(`${candidate.alt} ${candidate.caption} ${candidate.context}`, name));
  const content = candidates.filter((candidate) => candidate.kind === 'content');
  const comments = candidates.filter((candidate) => candidate.kind === 'comment');
  const proofs = comments.filter((candidate) => !candidate.avatar);
  const avatars = comments.filter((candidate) => candidate.avatar);
  const nearby = content.find((candidate) => mentions(candidate)) ?? null;
  const hero = nearby ?? (resolved ? content[0] ?? null : null);
  const contentOrdered = [...content.filter(mentions), ...content.filter((candidate) => !mentions(candidate))];
  // Proof screenshots follow content and precede avatars. They keep a slot inside the cap:
  // trailing article images yield, the cap stays MAX_AI_IMAGES, and avatars stay last.
  const proofTake = proofs.slice(0, MAX_AI_IMAGES);
  const contentTake = contentOrdered.slice(0, Math.max(0, MAX_AI_IMAGES - proofTake.length));
  const avatarTake = avatars.slice(0, Math.max(0, MAX_AI_IMAGES - contentTake.length - proofTake.length));
  const ordered = [...contentTake, ...proofTake, ...avatarTake];

  return ordered.map((candidate, index) => ({
    ref: `I${index + 1}`,
    file: candidate.file,
    alt: candidate.alt,
    caption: candidate.caption,
    context: candidate.context,
    kind: candidate.kind,
    proof: candidate.kind === 'comment' && !candidate.avatar,
    claims_person: resolved && hero && candidate.kind === 'content' && candidate.order === hero.order ? resolved : null,
    mime: candidate.mime,
    buffer: candidate.buffer,
  }));
}

function nameKeyOf(name: string): string {
  return collapse(name).toLocaleLowerCase();
}

function markerTokens(marker: string): string[] {
  return marker.split(/[^A-Za-z0-9\u0400-\u04FF]+/).filter(Boolean);
}

function isNameToken(token: string): boolean {
  if (NAME_TOKEN_RE.test(token)) return true;
  return token.length > 4 && /name$/i.test(token);
}

function isAuthorMarker(marker: string): boolean {
  if (!marker.trim() || NAME_REJECT_RE.test(marker)) return false;
  return markerTokens(marker).some((token) => isNameToken(token));
}

function looksLikePerson(name: string): boolean {
  if (!PERSON_NAME_EXACT.test(name)) return false;
  const words = name.split(/[ \u00a0]+/);
  return words.some((word) => !NOT_A_PERSON_RE.test(word));
}

function acceptName(name: string, celebrityKey: string | null): boolean {
  if (!looksLikePerson(name)) return false;
  if (!celebrityKey) return true;
  const mine = nameKeyOf(name);
  if (splitLandNames(celebrityKey).some((celebrity) => nameKeyOf(celebrity) === mine)) return false;
  return true;
}

function distanceToElement(element: ElementSpan, imgAt: number): number {
  if (imgAt >= element.contentStart && imgAt <= element.contentEnd) return 0;
  if (imgAt < element.contentStart) return element.contentStart - imgAt;
  return imgAt - element.contentEnd;
}

function nearestName(items: Array<{ element: ElementSpan; text: string }>, imgAt: number): string | null {
  if (!items.length) return null;
  const ranked = [...items].sort((a, b) => {
    const distance = distanceToElement(a.element, imgAt) - distanceToElement(b.element, imgAt);
    if (distance !== 0) return distance;
    return a.text.length - b.text.length || a.text.localeCompare(b.text);
  });
  return ranked[0].text;
}

interface ElementSpan {
  name: string;
  author: boolean;
  avatar: boolean;
  body: boolean;
  reject: boolean;
  contentStart: number;
  contentEnd: number;
}

function scanElements(block: string): ElementSpan[] {
  const elements: ElementSpan[] = [];
  const stack: ElementSpan[] = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const full = match[0];
    const slash = match[1];
    const tag = match[2].toLowerCase();
    const attrs = match[3] ?? '';
    if (slash) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === tag) {
          stack[i].contentEnd = match.index;
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (VOID_TAGS.has(tag) || full.endsWith('/>')) continue;
    const marker = `${attrOf(attrs, 'class') ?? ''} ${attrOf(attrs, 'id') ?? ''}`;
    const tokens = markerTokens(marker);
    const author = isAuthorMarker(marker);
    const element: ElementSpan = {
      name: tag,
      author,
      avatar: tokens.some((token) => AVATAR_TOKEN_RE.test(token)),
      body: !author && (tag === 'p' || tokens.some((token) => BODY_TOKEN_RE.test(token))),
      reject: NAME_REJECT_RE.test(marker),
      contentStart: match.index + full.length,
      contentEnd: block.length,
    };
    stack.push(element);
    elements.push(element);
  }
  return elements;
}

function elementText(block: string, element: ElementSpan): string {
  const inner = block.slice(element.contentStart, element.contentEnd);
  return collapse(decodeEntities(inner.replace(/<[^>]+>/g, ' ')));
}

function insideReject(element: ElementSpan, elements: ElementSpan[]): boolean {
  return elements.some(
    (other) =>
      other.reject &&
      other !== element &&
      element.contentStart >= other.contentStart &&
      element.contentEnd <= other.contentEnd,
  );
}

function commenterName(block: string, imgAt: number, celebrityKey: string | null): string | null {
  const elements = scanElements(block);
  const authors = elements
    .filter((element) => element.author)
    .map((element) => ({ element, text: elementText(block, element) }))
    .filter((item) => acceptName(item.text, null));
  const author = nearestName(authors, imgAt);
  if (author) return author;
  const nearby = elements
    .filter((element) => !element.reject && !insideReject(element, elements))
    .map((element) => ({ element, text: elementText(block, element) }))
    .filter((item) => acceptName(item.text, celebrityKey));
  return nearestName(nearby, imgAt);
}

function isPlaceholderAvatar(filePath: string, marker: string, alt: string): boolean {
  const fileName = path.basename(filePath);
  return PLACEHOLDER_RE.test(fileName) || PLACEHOLDER_RE.test(marker) || PLACEHOLDER_RE.test(alt);
}

function collectCommentAvatars(
  landingFolder: string,
  cleaned: string,
  parsed: ParsedTags,
  celebrity: string | null,
  landingFile: string,
): CommentAvatarOccurrence[] {
  const celebrityKey = celebrity ? nameKeyOf(celebrity) : null;
  const occurrences: CommentAvatarOccurrence[] = [];
  for (const img of parsed.imgs) {
    if (!img.commentFrame) continue;
    const block = cleaned.slice(img.commentFrame.start, img.commentFrame.end);
    const name = commenterName(block, img.offset - img.commentFrame.start, celebrityKey);
    if (!name) continue;
    let resolved: string | null = null;
    for (const source of candidateSources(img.tag)) {
      resolved = resolveImageFile(landingFolder, source);
      if (resolved) break;
    }
    if (!resolved) continue;
    let buffer: Buffer;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size <= 0 || stat.size > COMMENT_AVATAR_MAX_BYTES) continue;
      buffer = fs.readFileSync(resolved);
    } catch {
      continue;
    }
    const mime = sniffMime(buffer, path.extname(resolved).toLowerCase());
    if (!mime) continue;
    const marker = `${attrOf(img.tag, 'class') ?? ''} ${attrOf(img.tag, 'id') ?? ''}`;
    const alt = collapse(decodeEntities(attrOf(img.tag, 'alt') ?? ''));
    occurrences.push({
      file: landingFile,
      name,
      nameKey: nameKeyOf(name),
      photoKey: createHash('sha256').update(buffer).digest('hex'),
      placeholder: isPlaceholderAvatar(resolved, marker, alt),
      screenshot: `data:${mime};base64,${buffer.toString('base64')}`,
    });
  }
  return occurrences;
}
