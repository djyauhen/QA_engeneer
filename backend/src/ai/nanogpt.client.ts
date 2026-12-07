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
 * image_url parts are copied as-is. DeepSeek sends reasoning_effort "low".
 * Qwen 3.7 Flash, Qwen 3.8 Flash, and MiMo V2.6 Flash only accept none or high,
 * and a rejected level fails every checklist call. Those three get none.
 * GLM 5.3 Flash keeps low: none is rejected. String content wins.
 * Empty content falls back to the JSON object in reasoning. Text parts are joined.
 * enable_thinking is not sent.
 */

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
  if (!REASONING_NONE_OR_HIGH.has(model)) return effort;
  return effort === 'high' ? 'high' : 'none';
}

export class NanoGptAiClient extends DeepSeekAiClient {
  private readonly http: typeof fetch;
  private readonly nanoModel: string;

  constructor(config: AppConfig, model: string, fetchImpl: typeof fetch = globalThis.fetch) {
    super(sdkConfig(config), fetchImpl);
    this.http = fetchImpl;
    this.nanoModel = model;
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
    const payload = nanoGptChatBody(request, this.nanoModel);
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
    if (!response.ok) throw httpError(response.status);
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

function httpError(status: number): Error {
  const error = new Error('NanoGptHttpError');
  error.name = 'NanoGptHttpError';
  Object.assign(error, { status });
  return error;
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
