import { DeepSeekChatRequest } from '../src/ai/ai.client';
import { QA_CATEGORY_COUNT } from '../src/ai/qa-categories';
import { NanoGptAiClient } from '../src/ai/nanogpt.client';
import { NANO_GPT_BASE_URL, loadConfig } from '../src/config';

const required = {
  TL_LOGIN: 'env-tl',
  TL_PASSWORD: 'env-tl-pass',
  AIO_TOKEN: 'test-aio-token-value',
  FINGERPRINT_KEY: 'test-fingerprint-key',
  STORAGE: 'memory',
};

const NANO_KEY = 'nano-test-key';
const DEEPSEEK_KEY = 'deepseek-must-not-leave-this-process';
const MODEL = 'qwen/qwen3.7-flash';

class ExposedNano extends NanoGptAiClient {
  send(request: DeepSeekChatRequest): Promise<{ content: string; usage: Record<string, unknown> | null }> {
    return this.complete(request);
  }
}

function nanoConfig() {
  return loadConfig({
    ...required,
    AI_MODE: 'stub',
    NANO_GPT_API_KEY: NANO_KEY,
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

describe('NanoGPT chat body', () => {
  it('posts the profile model to the NanoGPT root and keeps image_url bytes', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(passBody()), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const config = nanoConfig();
    const client = new NanoGptAiClient(config, MODEL, fetchImpl);
    await client.review({
      name: 'Lander',
      languages: ['en'],
      countries: ['CA'],
      standUrl: 'https://example.invalid/stand',
      files: [{ path: 'index.html', text: '<html>Hello</html>' }],
      checkDate: '2026-10-26',
    });
    expect(calls.length).toBe(QA_CATEGORY_COUNT);
    expect(calls[0].url).toBe(`${NANO_GPT_BASE_URL}/chat/completions`);
    expect(calls[0].url).not.toContain(NANO_KEY);
    expect(calls[0].url).not.toContain(DEEPSEEK_KEY);
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe(`Bearer ${NANO_KEY}`);
    expect(JSON.stringify(calls[0].init?.headers)).not.toContain(DEEPSEEK_KEY);
    for (const call of calls) assertNanoBody(JSON.parse(String(call.init?.body)) as Record<string, unknown>, MODEL);

    const exposed = new ExposedNano(config, MODEL, fetchImpl);
    const pixel = 'data:image/png;base64,AAAA';
    await exposed.send({
      model: 'deepseek-v4-pro',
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
      reasoning_effort?: string;
    };
    assertNanoBody(vision, MODEL);
    expect(vision.reasoning_effort).toBe('none');
    const system = vision.messages.find((message) => message.role === 'system');
    expect(String(system?.content)).toContain('Проверь кадр.');
    expect(String(system?.content).toLowerCase()).toContain('json');
    const user = vision.messages.find((message) => message.role === 'user');
    expect(user?.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: pixel } },
    ]);

    await exposed.send({
      model: 'deepseek-v4-pro',
      stream: false,
      thinking: { type: 'enabled' },
      temperature: 0,
      max_tokens: 10,
      messages: [{ role: 'user', content: 'Ответ JSON' }],
    });
    const plain = JSON.parse(String(calls.at(-1)?.init?.body)) as Record<string, unknown>;
    assertNanoBody(plain, MODEL);
    expect(plain.reasoning_effort).toBeUndefined();
  });

  it('keeps reasoning_effort low for GLM 5.3 Flash', async () => {
    const calls: Array<{ init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push({ init });
      return new Response(JSON.stringify(passBody()), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const exposed = new ExposedNano(nanoConfig(), 'z-ai/glm-5.3-flash', fetchImpl);
    await exposed.send({
      model: 'deepseek-v4-pro',
      stream: false,
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
      temperature: 0,
      max_tokens: 10,
      messages: [{ role: 'user', content: 'JSON' }],
    });
    const body = JSON.parse(String(calls[0]?.init?.body)) as { model?: string; reasoning_effort?: string };
    expect(body.model).toBe('z-ai/glm-5.3-flash');
    expect(body.reasoning_effort).toBe('low');
  });

  it('reads string content, joins text parts, and uses reasoning only when content is empty', async () => {
    const verdict = '{"status":"PASS","note":"from-reasoning","findings":[]}';
    const cases: Array<{ message: Record<string, unknown>; expected: string }> = [
      {
        message: { role: 'assistant', content: verdict, reasoning: '{"status":"FAIL","note":"ignore","findings":[]}' },
        expected: verdict,
      },
      {
        message: { role: 'assistant', content: '', reasoning: `thought ${verdict} done` },
        expected: verdict,
      },
      {
        message: { role: 'assistant', content: null, reasoning_content: verdict },
        expected: verdict,
      },
      {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '{"status":"PASS",' },
            { type: 'text', text: '"note":"parts","findings":[]}' },
          ],
          reasoning: verdict,
        },
        expected: '{"status":"PASS","note":"parts","findings":[]}',
      },
      {
        message: { role: 'assistant', content: '   ', reasoning: 'no json here' },
        expected: '',
      },
    ];
    for (const item of cases) {
      const fetchImpl: typeof fetch = async () =>
        new Response(JSON.stringify({ choices: [{ message: item.message }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const exposed = new ExposedNano(nanoConfig(), 'z-ai/glm-5.3-flash', fetchImpl);
      const seen = await exposed.send({
        model: 'deepseek-v4-pro',
        stream: false,
        thinking: { type: 'enabled' },
        reasoning_effort: 'low',
        temperature: 0,
        max_tokens: 10,
        messages: [{ role: 'user', content: 'JSON' }],
      });
      expect(seen.content).toBe(item.expected);
    }
  });

  it('throws the status without the response body or the key', async () => {
    const fetchImpl: typeof fetch = async () => new Response(`denied ${NANO_KEY}`, { status: 401 });
    const exposed = new ExposedNano(nanoConfig(), MODEL, fetchImpl);
    await expect(
      exposed.send({
        model: 'deepseek-v4-pro',
        stream: false,
        thinking: { type: 'enabled' },
        temperature: 0,
        max_tokens: 10,
        messages: [{ role: 'user', content: 'JSON' }],
      }),
    ).rejects.toMatchObject({ name: 'NanoGptHttpError', status: 401, message: 'NanoGptHttpError' });
  });
});

function assertNanoBody(body: Record<string, unknown>, model: string): void {
  expect(body.model).toBe(model);
  expect(body.model).not.toBe('qwen/qwen4-max:thinking');
  expect(body.model).not.toBe('x-ai/grok-4.7');
  expect(body.model).not.toBe('deepseek-v4-pro');
  expect(body.stream).toBe(false);
  expect(body.temperature).toBe(0);
  expect(body.max_tokens).toBe(12288);
  expect(body.max_completion_tokens).toBeUndefined();
  expect(body.response_format).toEqual({ type: 'json_object' });
  expect(body.enable_thinking).toBeUndefined();
  expect(body.thinking).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain('enable_thinking');
  expect(JSON.stringify(body)).not.toContain('max_completion_tokens');
  expect(JSON.stringify(body).toLowerCase()).toContain('json');
}
