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

  it.each(['openai/gpt-4o-mini', 'gemini-2.5-flash-lite', 'z-ai/glm-4.6v', 'anthropic/claude-haiku-5.5'])(
    'posts jpeg and png unchanged and webp and gif as the stub jpeg for %s',
    async (model) => {
      const calls: Array<{ init?: RequestInit }> = [];
      const fetchImpl: typeof fetch = async (_url, init) => {
        calls.push({ init });
        return new Response(JSON.stringify(passBody()), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const webpJpeg = Buffer.from('stub-jpeg-webp');
      const gifJpeg = Buffer.from('stub-jpeg-gif');
      const jpegUrl = 'data:image/jpeg;base64,JPEGBYTES';
      const pngUrl = 'data:image/png;base64,AAAA';
      const webpUrl = `data:image/webp;base64,${Buffer.from('webp-bytes').toString('base64')}`;
      const gifUrl = `data:image/gif;base64,${Buffer.from('gif-bytes').toString('base64')}`;
      const expectedWebp = `data:image/jpeg;base64,${webpJpeg.toString('base64')}`;
      const expectedGif = `data:image/jpeg;base64,${gifJpeg.toString('base64')}`;
      const seen: string[] = [];
      const decode = async (bytes: Buffer) => {
        const raw = bytes.toString('utf8');
        seen.push(raw);
        if (raw === 'webp-bytes') return webpJpeg;
        if (raw === 'gif-bytes') return gifJpeg;
        throw new Error(`decoder saw ${raw}`);
      };
      const jpegPart = { type: 'image_url' as const, image_url: { url: jpegUrl } };
      const pngPart = { type: 'image_url' as const, image_url: { url: pngUrl } };
      const webpPart = { type: 'image_url' as const, image_url: { url: webpUrl } };
      const gifPart = { type: 'image_url' as const, image_url: { url: gifUrl } };
      const content = [
        { type: 'text' as const, text: 'JSON look' },
        jpegPart,
        pngPart,
        webpPart,
        gifPart,
      ];
      const exposed = new ExposedNano(nanoConfig(), model, fetchImpl, decode);
      await exposed.send({
        model: 'deepseek-v4-pro',
        stream: false,
        thinking: { type: 'enabled' },
        reasoning_effort: 'low',
        temperature: 1,
        max_tokens: 10,
        messages: [{ role: 'user', content }],
      });
      expect(seen).toEqual(['webp-bytes', 'gif-bytes']);
      expect(jpegPart.image_url.url).toBe(jpegUrl);
      expect(pngPart.image_url.url).toBe(pngUrl);
      expect(webpPart.image_url.url).toBe(webpUrl);
      expect(gifPart.image_url.url).toBe(gifUrl);
      const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
      assertNanoBody(body, model);
      expect(body.reasoning_effort).toBe('low');
      if (model === 'openai/gpt-4o-mini') {
        expect(body.max_tokens).toBe(12288);
        expect(body.response_format).toEqual({ type: 'json_object' });
      }
      const posted = JSON.stringify(body);
      expect(posted).not.toContain('image/webp');
      expect(posted).not.toContain('image/gif');
      const user = (body.messages as Array<{ role: string; content: unknown }>).find((message) => message.role === 'user');
      expect(user?.content).toEqual([
        { type: 'text', text: 'JSON look' },
        { type: 'image_url', image_url: { url: jpegUrl } },
        { type: 'image_url', image_url: { url: pngUrl } },
        { type: 'image_url', image_url: { url: expectedWebp } },
        { type: 'image_url', image_url: { url: expectedGif } },
      ]);
    },
  );

  it('leaves one data url unchanged when that buffer does not decode', async () => {
    const calls: Array<{ init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push({ init });
      return new Response(JSON.stringify(passBody()), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const good = Buffer.from('good-jpeg');
    const webpUrl = `data:image/webp;base64,${Buffer.from('good-webp').toString('base64')}`;
    const gifUrl = `data:image/gif;base64,${Buffer.from('bad-gif').toString('base64')}`;
    const decode = async (bytes: Buffer) => {
      const raw = bytes.toString('utf8');
      if (raw === 'bad-gif') throw new Error('not an image');
      if (raw === 'good-webp') return good;
      throw new Error(`decoder saw ${raw}`);
    };
    const webpPart = { type: 'image_url' as const, image_url: { url: webpUrl } };
    const gifPart = { type: 'image_url' as const, image_url: { url: gifUrl } };
    const content = [{ type: 'text' as const, text: 'JSON' }, webpPart, gifPart];
    const exposed = new ExposedNano(nanoConfig(), 'openai/gpt-4o-mini', fetchImpl, decode);
    await expect(
      exposed.send({
        model: 'deepseek-v4-pro',
        stream: false,
        thinking: { type: 'enabled' },
        reasoning_effort: 'low',
        temperature: 0,
        max_tokens: 10,
        messages: [{ role: 'user', content }],
      }),
    ).resolves.toEqual(expect.objectContaining({ content: expect.stringContaining('"status":"PASS"') }));
    expect(calls).toHaveLength(1);
    expect(webpPart.image_url.url).toBe(webpUrl);
    expect(gifPart.image_url.url).toBe(gifUrl);
    const posted = String(calls[0]?.init?.body);
    expect(posted).toContain(`data:image/jpeg;base64,${good.toString('base64')}`);
    expect(posted).toContain(gifUrl);
    expect(posted).not.toContain('image/webp');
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
