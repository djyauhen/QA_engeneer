import { AppConfig } from '../config';
import {
  CATEGORY_TIMEOUT_MS,
  DEEPSEEK_MAX_OUTPUT_TOKENS,
  DeepSeekAiClient,
  DeepSeekChatRequest,
} from './ai.client';

export const DEFAULT_QWEN_API_BASE = 'https://us-east-1.maas.qwencloudapi.com/compatible-mode/v1';
export const DEFAULT_QWEN_MODEL = 'qwen3.7-plus';

/**
 * DeepSeek chatRequest stays unchanged. This maps that object onto the Qwen
 * compatible-mode body and posts it with fetch, so the OpenAI SDK cannot drop
 * enable_thinking or rename max_completion_tokens.
 *
 * thinking { type: "enabled" } -> enable_thinking: true
 * reasoning_effort is omitted (levels are model-specific; qwen3.7-plus sample does not send it)
 * max_tokens -> max_completion_tokens (12288 is inside the thinking max_tokens cap)
 * image_url parts are copied as-is
 */
export function qwenChatBody(request: DeepSeekChatRequest): {
  model: DeepSeekChatRequest['model'];
  stream: false;
  enable_thinking: true;
  temperature: 0;
  max_completion_tokens: number;
  response_format: { type: 'json_object' };
  messages: DeepSeekChatRequest['messages'];
} {
  return {
    model: request.model,
    stream: false,
    enable_thinking: true,
    temperature: 0,
    max_completion_tokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
    response_format: { type: 'json_object' },
    messages: withJsonWord(request.messages),
  };
}

export class QwenAiClient extends DeepSeekAiClient {
  private readonly http: typeof fetch;

  constructor(config: AppConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    super(sdkConfig(config), fetchImpl);
    this.http = fetchImpl;
  }

  protected model(): string {
    return this.config.qwenModel || DEFAULT_QWEN_MODEL;
  }

  protected visionModel(): string {
    return this.model();
  }

  protected async complete(
    request: DeepSeekChatRequest,
  ): Promise<{ content: string; usage: Record<string, unknown> | null }> {
    const payload = qwenChatBody(request);
    const base = (this.config.qwenBaseUrl || DEFAULT_QWEN_API_BASE).replace(/\/$/, '');
    const response = await this.http(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.qwenApiKey}`,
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

/** The parent constructor demands some key for the unused SDK client. The POST uses qwenApiKey only. */
function sdkConfig(config: AppConfig): AppConfig {
  if (config.qwenApiKey.trim()) return { ...config, aiApiKey: config.qwenApiKey };
  if (config.aiApiKey.trim()) return config;
  return { ...config, aiApiKey: 'qwen-sdk-unused' };
}

function httpError(status: number): Error {
  const error = new Error('QwenHttpError');
  error.name = 'QwenHttpError';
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
