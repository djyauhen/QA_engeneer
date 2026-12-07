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
    const choice = firstChoice(json);
    const content = choice?.message?.content;
    return {
      content: typeof content === 'string' ? content : '',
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

function firstChoice(json: unknown): { message?: { content?: unknown } } | null {
  if (!json || typeof json !== 'object') return null;
  const choices = 'choices' in json ? json.choices : null;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== 'object') return null;
  return choices[0] as { message?: { content?: unknown } };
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
