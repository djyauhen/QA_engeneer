import { DeepSeekAiClient, DeepSeekChatRequest, StubAiClient, createAiClient } from '../src/ai/ai.client';
import { QA_CATEGORY_COUNT } from '../src/ai/qa-categories';
import { factSearchForCheck } from '../src/ai/facts';
import { QwenAiClient } from '../src/ai/qwen.client';
import { loadConfig } from '../src/config';

const required = {
  TL_LOGIN: 'env-tl',
  TL_PASSWORD: 'env-tl-pass',
  AIO_TOKEN: 'test-aio-token-value',
  FINGERPRINT_KEY: 'test-fingerprint-key',
  STORAGE: 'memory',
};

const QWEN_KEY = 'qwen-test-key';
const DEEPSEEK_KEY = 'deepseek-must-not-leave-this-process';

class ExposedQwen extends QwenAiClient {
  send(request: DeepSeekChatRequest): Promise<{ content: string; usage: Record<string, unknown> | null }> {
    return this.complete(request);
  }
}

function qwenConfig() {
  return loadConfig({
    ...required,
    AI_MODE: 'stub',
    QWEN_API_KEY: QWEN_KEY,
    DEEPSEEK_API_KEY: DEEPSEEK_KEY,
  });
}

function passBody() {
  return {
    choices: [
      {
        message: { role: 'assistant', content: JSON.stringify({ status: 'PASS', note: 'ok', findings: [] }) },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
}

describe('Qwen chat body', () => {
  it('boots a stub without a DeepSeek key and still builds DeepSeek when that key is set', () => {
    const stub = loadConfig({ ...required, AI_MODE: 'stub', QWEN_API_KEY: QWEN_KEY });
    expect(stub.aiMode).toBe('stub');
    expect(stub.qwenApiKey).toBe(QWEN_KEY);
    expect(stub.aiApiKey).toBe('');
    expect(createAiClient(stub)).toBeInstanceOf(StubAiClient);
    const real = loadConfig({ ...required, AI_MODE: 'real', DEEPSEEK_API_KEY: DEEPSEEK_KEY });
    expect(real.qwenApiKey).toBe('');
    expect(createAiClient(real)).toBeInstanceOf(DeepSeekAiClient);
    expect(factSearchForCheck({ ...qwenConfig(), aiMode: 'real' }, { id: 'qwen' })).toBeNull();
  });

  it('posts the Qwen shape from the checklist flow and keeps image_url bytes', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(passBody()), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const config = qwenConfig();
    const client = new QwenAiClient(config, fetchImpl);
    await client.review({
      name: 'Lander',
      languages: ['en'],
      countries: ['CA'],
      standUrl: 'https://example.invalid/stand',
      files: [{ path: 'index.html', text: '<html>Hello</html>' }],
      checkDate: '2026-10-26',
    });
    expect(calls.length).toBe(QA_CATEGORY_COUNT);
    const first = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    expect(calls[0].url).toBe('https://us-east-1.maas.qwencloudapi.com/compatible-mode/v1/chat/completions');
    expect(calls[0].url).not.toContain(QWEN_KEY);
    expect(calls[0].url).not.toContain(DEEPSEEK_KEY);
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe(`Bearer ${QWEN_KEY}`);
    expect(JSON.stringify(calls[0].init?.headers)).not.toContain(DEEPSEEK_KEY);
    assertQwenBody(first);
    for (const call of calls) assertQwenBody(JSON.parse(String(call.init?.body)) as Record<string, unknown>);

    const exposed = new ExposedQwen(config, fetchImpl);
    const pixel = 'data:image/png;base64,AAAA';
    await exposed.send({
      model: 'qwen3.7-plus',
      stream: false,
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
      temperature: 1,
      max_tokens: 10,
      messages: [
        { role: 'system', content: 'Проверь кадр.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: pixel } },
          ],
        },
      ],
    });
    const vision = JSON.parse(String(calls.at(-1)?.init?.body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    assertQwenBody(vision);
    const system = vision.messages.find((message) => message.role === 'system');
    expect(String(system?.content)).toContain('Проверь кадр.');
    expect(String(system?.content).toLowerCase()).toContain('json');
    const user = vision.messages.find((message) => message.role === 'user');
    expect(user?.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: pixel } },
    ]);
  });
});

function assertQwenBody(body: Record<string, unknown>): void {
  expect(body.model).toBe('qwen3.7-plus');
  expect(body.stream).toBe(false);
  expect(body.enable_thinking).toBe(true);
  expect(body.temperature).toBe(0);
  expect(body.max_completion_tokens).toBe(12288);
  expect(body.response_format).toEqual({ type: 'json_object' });
  expect(body.thinking).toBeUndefined();
  expect(body.reasoning_effort).toBeUndefined();
  expect(body.max_tokens).toBeUndefined();
  expect(body.tools).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain('reasoning_effort');
  expect(JSON.stringify(body)).not.toContain('web_search');
  expect(JSON.stringify(body).toLowerCase()).toContain('json');
}
