import sharp from 'sharp';
import { AppConfig, NANO_GPT_BASE_URL } from '../config';
import {
  CATEGORY_TIMEOUT_MS,
  DEEPSEEK_MAX_OUTPUT_TOKENS,
  DeepSeekAiClient,
  DeepSeekChatRequest,
} from './ai.client';

/**
 * One client for every NanoGPT profile. The model id is the catalog id for
 * that profile, not the DeepSeek or the unused NANO_GPT_* thinking models.
 * png, jpeg, jpg, webp, and gif data URLs are decoded for the NanoGPT body only.
 * jpeg and png whose longest side is at or under 1500 px stay as sent. A longer
 * side is rotated from EXIF and resized inside 1500 px, then stored as JPEG.
 * webp and gif are always re-encoded to JPEG, and resized the same way when
 * longer than 1500 px. A decode miss leaves that URL. https URLs stay.
 * DeepSeek sends reasoning_effort "low". GPT-4o mini and Gemini 2.5 Flash-Lite
 * omit the field: both reject "low" and "none". Qwen 3.7 Flash, Qwen 3.8 Flash,
 * and MiMo V2.6 Flash only accept none or high, and a rejected level fails every
 * checklist call. Those three get none. GLM 5.3 Flash keeps low: none is rejected.
 * DeepSeek V4.1 Flash, GLM 4.6V, and Claude Haiku 5.5 keep low.
 * String content wins. Empty content falls back to the JSON object in reasoning.
 * Text parts are joined. enable_thinking is not sent. thinking is not copied.
 */

/** JPEG bytes replace the data URL. 'keep' leaves it. A throw or any other value is a miss. */
export type NanoImageDecoder = (bytes: Buffer) => Buffer | 'keep' | Promise<Buffer | 'keep'>;

const NANO_IMAGE_DATA = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]*)$/i;
const NANO_IMAGE_MAX_SIDE = 1500;

async function sharpNanoJpeg(bytes: Buffer): Promise<Buffer | 'keep'> {
  const meta = await sharp(bytes).metadata();
  let width = meta.width;
  let height = meta.height;
  if (width == null || height == null || width < 1 || height < 1) {
    throw new Error('image dimensions');
  }
  const orientation = meta.orientation;
  if (typeof orientation === 'number' && orientation >= 5 && orientation <= 8) {
    const storedWidth = width;
    width = height;
    height = storedWidth;
  }
  const format = meta.format;
  const longest = Math.max(width, height);
  if ((format === 'jpeg' || format === 'png') && longest <= NANO_IMAGE_MAX_SIDE) return 'keep';
  if (format !== 'jpeg' && format !== 'png' && format !== 'webp' && format !== 'gif') {
    throw new Error('image format');
  }
  if (longest > NANO_IMAGE_MAX_SIDE) {
    return sharp(bytes)
      .rotate()
      .resize({
        width: NANO_IMAGE_MAX_SIDE,
        height: NANO_IMAGE_MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 80 })
      .toBuffer();
  }
  return sharp(bytes).jpeg({ quality: 80 }).toBuffer();
}

/**
 * Copy of the chat messages for the NanoGPT POST.
 * A Buffer becomes a jpeg data URL. 'keep', a throw, an empty buffer, or any
 * other return leaves that URL. One miss does not reject the rest.
 */
export async function rewriteNanoGptImageUrls(
  messages: DeepSeekChatRequest['messages'],
  decode: NanoImageDecoder = sharpNanoJpeg,
): Promise<DeepSeekChatRequest['messages']> {
  const rewritten: DeepSeekChatRequest['messages'] = [];
  for (const message of messages) {
    rewritten.push(await rewriteMessageImages(message, decode));
  }
  return rewritten;
}

async function rewriteMessageImages<T>(message: T, decode: NanoImageDecoder): Promise<T> {
  if (!message || typeof message !== 'object') return message;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return message;
  let changed = false;
  const parts: unknown[] = [];
  for (const part of content) {
    const url = imageUrlOf(part);
    if (url == null) {
      parts.push(part);
      continue;
    }
    let next = url;
    try {
      next = await jpegDataUrl(url, decode);
    } catch {
      next = url;
    }
    if (next === url) {
      parts.push(part);
      continue;
    }
    changed = true;
    const image = part as { image_url: { url: string } };
    parts.push({ ...image, image_url: { ...image.image_url, url: next } });
  }
  if (!changed) return message;
  return { ...(message as object), content: parts } as T;
}

function imageUrlOf(part: unknown): string | null {
  if (!part || typeof part !== 'object') return null;
  const typed = part as { type?: unknown; image_url?: { url?: unknown } };
  if (typed.type !== 'image_url') return null;
  const url = typed.image_url?.url;
  return typeof url === 'string' ? url : null;
}

async function jpegDataUrl(url: string, decode: NanoImageDecoder): Promise<string> {
  const match = NANO_IMAGE_DATA.exec(url);
  if (!match) return url;
  try {
    const decoded = await decode(Buffer.from(match[2], 'base64'));
    if (decoded === 'keep') return url;
    if (!Buffer.isBuffer(decoded) || decoded.length === 0) return url;
    return `data:image/jpeg;base64,${decoded.toString('base64')}`;
  } catch {
    return url;
  }
}

/** These catalog ids reject reasoning_effort entirely, including "low" and "none". */
const OMIT_REASONING_EFFORT = new Set(['openai/gpt-4o-mini', 'gemini-2.5-flash-lite']);

/** These catalog ids reject reasoning_effort "low" with HTTP 400. */
const REASONING_NONE_OR_HIGH = new Set([
  'qwen/qwen3.7-flash',
  'xiaomi/mimo-v2.6-flash',
  'qwen/qwen3.8-flash',
]);
export function nanoGptChatBody(
  request: DeepSeekChatRequest,
  model: string,
): {
  model: string;
  stream: false;
  temperature: 0;
  max_tokens: number;
  response_format: { type: 'json_object' };
  messages: DeepSeekChatRequest['messages'];
  reasoning_effort?: DeepSeekChatRequest['reasoning_effort'];
} {
  const body = {
    model,
    stream: false as const,
    temperature: 0 as const,
    max_tokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
    response_format: { type: 'json_object' as const },
    messages: withJsonWord(request.messages),
  };
  const reasoning = nanoReasoningEffort(model, request.reasoning_effort);
  if (reasoning == null) return body;
  return { ...body, reasoning_effort: reasoning };
}

function nanoReasoningEffort(
  model: string,
  effort: DeepSeekChatRequest['reasoning_effort'],
): DeepSeekChatRequest['reasoning_effort'] | undefined {
  if (effort == null) return undefined;
  if (OMIT_REASONING_EFFORT.has(model)) return undefined;
  if (!REASONING_NONE_OR_HIGH.has(model)) return effort;
  return effort === 'high' ? 'high' : 'none';
}

export class NanoGptAiClient extends DeepSeekAiClient {
  private readonly http: typeof fetch;
  private readonly nanoModel: string;
  private readonly decodeImage: NanoImageDecoder;

  constructor(
    config: AppConfig,
    model: string,
    fetchImpl: typeof fetch = globalThis.fetch,
    decodeImage: NanoImageDecoder = sharpNanoJpeg,
  ) {
    super(sdkConfig(config), fetchImpl);
    this.http = fetchImpl;
    this.nanoModel = model;
    this.decodeImage = decodeImage;
  }

  protected model(): string {
    return this.nanoModel;
  }

  protected visionModel(): string {
    return this.nanoModel;
  }

  protected async complete(
    request: DeepSeekChatRequest,
  ): Promise<{ content: string; usage: Record<string, unknown> | null }> {
    const messages = await rewriteNanoGptImageUrls(request.messages, this.decodeImage);
    const payload = nanoGptChatBody({ ...request, messages }, this.nanoModel);
    const base = (this.config.nanoGptBaseUrl || NANO_GPT_BASE_URL).replace(/\/$/, '');
    const response = await this.http(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.nanoGptApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(CATEGORY_TIMEOUT_MS),
    });
    if (!response.ok) throw await nanoHttpError(response, this.config.nanoGptApiKey);
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw httpError(response.status);
    }
    return {
      content: nanoGptMessageText(firstChoice(json)?.message),
      usage: plainUsage(recordField(json, 'usage')),
    };
  }
}

/** The parent constructor demands some key for the unused SDK client. The POST uses nanoGptApiKey only. */
function sdkConfig(config: AppConfig): AppConfig {
  if (config.nanoGptApiKey.trim()) return { ...config, aiApiKey: config.nanoGptApiKey };
  if (config.aiApiKey.trim()) return config;
  return { ...config, aiApiKey: 'nanogpt-sdk-unused' };
}

const HTTP_ERROR_BODY_LIMIT = 2048;
const API_ERROR_CODE = /^[a-z0-9_]{1,40}$/i;
const API_ERROR_PARAM = /^[A-Za-z0-9_.-]{1,64}$/;

interface SanitizedApiError {
  code?: string;
  param?: string;
  apiMessage?: string;
}

function httpError(status: number, fields: SanitizedApiError = {}): Error {
  const error = new Error('NanoGptHttpError');
  error.name = 'NanoGptHttpError';
  const extra: SanitizedApiError = {};
  if (fields.code) extra.code = fields.code;
  if (fields.param) extra.param = fields.param;
  if (fields.apiMessage) extra.apiMessage = fields.apiMessage;
  Object.assign(error, { status, ...extra });
  return error;
}

async function nanoHttpError(response: Response, apiKey: string): Promise<Error> {
  let raw = '';
  try {
    raw = await readBodyPrefix(response, HTTP_ERROR_BODY_LIMIT);
  } catch {
    raw = '';
  }
  return httpError(response.status, sanitizeApiError(raw, apiKey));
}

async function readBodyPrefix(response: Response, limit: number): Promise<string> {
  const stream = response.body;
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const room = limit - total;
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
      total += Math.min(value.byteLength, room);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The prefix is enough for the sanitized fields.
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sanitizeApiError(raw: string, apiKey: string): SanitizedApiError {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return {};
  }
  const source = apiErrorSource(json);
  if (!source) return {};
  const fields: SanitizedApiError = {};
  if (typeof source.code === 'string' && API_ERROR_CODE.test(source.code)) fields.code = source.code;
  if (typeof source.param === 'string' && API_ERROR_PARAM.test(source.param)) fields.param = source.param;
  const apiMessage = sanitizeApiMessage(source.message, apiKey);
  if (apiMessage) fields.apiMessage = apiMessage;
  return fields;
}

function apiErrorSource(json: unknown): Record<string, unknown> | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  const nested = record.error;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) return nested as Record<string, unknown>;
  return record;
}

function sanitizeApiMessage(value: unknown, apiKey: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || textHasSecret(cleaned, apiKey)) return undefined;
  const truncated = cleaned.slice(0, 160);
  if (textHasSecret(truncated, apiKey)) return undefined;
  return truncated;
}

function textHasSecret(text: string, apiKey: string): boolean {
  if (text.includes('Bearer') || text.includes('data:image') || text.includes('sk-')) return true;
  return Boolean(apiKey) && text.includes(apiKey);
}

function firstChoice(json: unknown): { message?: NanoGptMessage } | null {
  if (!json || typeof json !== 'object') return null;
  const choices = 'choices' in json ? json.choices : null;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== 'object') return null;
  return choices[0] as { message?: NanoGptMessage };
}

interface NanoGptMessage {
  content?: unknown;
  reasoning?: unknown;
  reasoning_content?: unknown;
}

/**
 * String content wins. An array of text parts is joined.
 * Reasoning is used only when that text is empty, and only as its JSON object.
 */
export function nanoGptMessageText(message: NanoGptMessage | null | undefined): string {
  const content = textParts(message?.content);
  if (content.trim()) return content;
  const reasoning = message?.reasoning ?? message?.reasoning_content;
  return jsonObjectFromText(textParts(reasoning));
}

function textParts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object' || Array.isArray(part)) return '';
      const text = (part as { text?: unknown }).text;
      return typeof text === 'string' ? text : '';
    })
    .join('');
}

/** Last JSON object in the text. An object with a status string wins over a later object that has none. */
function jsonObjectFromText(text: string): string {
  let inString = false;
  let escape = false;
  const starts: number[] = [];
  let lastObject = '';
  let lastWithStatus = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      starts.push(index);
      continue;
    }
    if (char !== '}' || starts.length === 0) continue;
    const start = starts.pop() as number;
    const slice = text.slice(start, index + 1);
    try {
      const parsed = JSON.parse(slice) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      lastObject = slice;
      const status = (parsed as { status?: unknown }).status;
      if (typeof status === 'string' && status.trim()) lastWithStatus = slice;
    } catch {
      // A brace pair is not always one JSON value.
    }
  }
  return lastWithStatus || lastObject;
}

function recordField(json: unknown, key: string): unknown {
  if (!json || typeof json !== 'object' || !(key in json)) return null;
  return (json as Record<string, unknown>)[key];
}

function plainUsage(usage: unknown): Record<string, unknown> | null {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  return usage as Record<string, unknown>;
}

function withJsonWord(messages: DeepSeekChatRequest['messages']): DeepSeekChatRequest['messages'] {
  if (messages.some((message) => textOf(message.content).toLowerCase().includes('json'))) return messages;
  const copy = messages.map((message) => ({ ...message }));
  const system = copy.find((message) => message.role === 'system');
  if (system && typeof system.content === 'string') {
    system.content = `${system.content}\nJSON`;
    return copy;
  }
  if (system && Array.isArray(system.content)) {
    system.content = [...system.content, { type: 'text', text: 'JSON' }];
    return copy;
  }
  copy.unshift({ role: 'system', content: 'JSON' });
  return copy;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object' || !('text' in part)) return '';
      return typeof part.text === 'string' ? part.text : '';
    })
    .join('\n');
}
