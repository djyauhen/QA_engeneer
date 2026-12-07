/**
 * Локальный probe Qwen3.7-Plus (регион us-east-1), по форме чеклиста DeepSeek
 * из backend/src/ai/ai.client.ts (chatRequest). Живой ключ в код не вшит.
 * Запуск: QWEN_API_KEY=... node backend/scripts/qwen37-plus.probe.mjs
 *
 * Проверено на странице модели (OpenAI / CompletionsAPI / cURL, регион US N.Virginia)
 * и в доках, на которые она ссылается (structured output, vision, thinking).
 *
 * Endpoint:
 *   POST https://us-east-1.maas.qwencloudapi.com/compatible-mode/v1/chat/completions
 * Auth:
 *   Authorization: Bearer <ключ>
 *   Имя в доках: DASHSCOPE_API_KEY. Скрипт читает только QWEN_API_KEY.
 * Model id на странице: qwen3.7-plus (без суффикса региона).
 *
 * DeepSeek -> Qwen (сырой JSON, не обёртка SDK):
 *   POST {base}/chat/completions     -> тот же path на compatible-mode/v1
 *   Authorization: Bearer            -> тот же заголовок, ключ не в URL и не в теле
 *   model                            -> model
 *   stream: false                    -> stream: false
 *     (пример на карточке модели ставит stream: true; док Thinking:
 *      non-streaming поддержан у Qwen3.7 Plus)
 *   thinking: { type: "enabled" }    -> enable_thinking: true
 *     (в cURL это поле верхнего уровня; в Python/Node OpenAI SDK его кладут
 *      в extra_body, потому что SDK выкидывает нестандартные поля)
 *   reasoning_effort: "low"          -> не отправляем
 *     (параметр есть, пример в доке — qwen3.8-max: low | medium | xhigh,
 *      default xhigh; «значения зависят от модели». Карточка qwen3.7-plus его не ставит)
 *   temperature: 0                   -> temperature: 0
 *     (в cURL карточки поля нет; запрета значения 0 на просмотренных страницах нет)
 *   max_tokens: 12288                -> max_completion_tokens: 12288
 *     (при enable_thinking: true у max_tokens диапазон [1, 32768], 12288 входит,
 *      но поле только режет финальный ответ и в доке помечено как устаревающее.
 *      max_completion_tokens режет цепочку плюс ответ и этого потолка не имеет.
 *      Док structured output просит не ставить max_tokens, чтобы не оборвать JSON)
 *   response_format json_object      -> response_format: { type: "json_object" }
 *     (в system или user обязано быть слово json, иначе 400)
 *   content image_url data URL       -> { type: "image_url", image_url: { url: "data:image/png;base64,..." } }
 *     (док vision: Data URL через image_url на OpenAI-compatible либо image на DashScope.
 *      Нативный DashScope этой модели — другой URL:
 *      POST /api/v1/services/aigc/multimodal-generation/generation
 *      и части { "image": "..." }, { "text": "..." }. Здесь он не используется)
 *   tools / web_search               -> не отправляем
 *
 * Ответ chat completion: choices[0].message.content, finish_reason, usage.
 * При thinking рядом лежит message.reasoning_content; в usage бывает reasoning_tokens.
 * qwen3.7-plus — hybrid, thinking включён по умолчанию (док Thinking).
 */

const DEFAULT_BASE = 'https://us-east-1.maas.qwencloudapi.com/compatible-mode/v1';
const DEFAULT_MODEL = 'qwen3.7-plus';
// DeepSeek DEEPSEEK_MAX_OUTPUT_TOKENS. Имя поля — qwen, не max_tokens.
const MAX_COMPLETION_TOKENS = 12288;
const PREVIEW = 240;
const ERROR_BODY = 800;
// Док Thinking: при включённом thinking таймаут клиента 180 с и больше.
const TIMEOUT_MS = 180_000;

// 1x1 PNG. Док vision: data:<MIME>;base64,<payload>, MIME image/png.
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const key = process.env.QWEN_API_KEY;
if (!key || !key.trim()) {
  console.error('QWEN_API_KEY is not set. Export it and rerun. No key is built into this script.');
  process.exit(1);
}

const base = (process.env.QWEN_API_BASE || DEFAULT_BASE).replace(/\/$/, '');
const model = process.env.QWEN_MODEL || DEFAULT_MODEL;
const url = `${base}/chat/completions`;

function redact(text) {
  const raw = String(text ?? '');
  const hidden = raw.split(key).join('[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return hidden.length > ERROR_BODY ? `${hidden.slice(0, ERROR_BODY)}…` : hidden;
}

function preview(text) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  return raw.length > PREVIEW ? `${raw.slice(0, PREVIEW)}…` : raw;
}

function checklistMessages() {
  return [
    { role: 'system', content: 'Reply with a JSON object only.' },
    {
      role: 'user',
      content: [
        'Return {"status":"PASS","note":"ok"}.',
        JSON.stringify({ category: 1, page_text: 'Hello' }),
      ].join('\n'),
    },
  ];
}

function body(messages, { thinking }) {
  return {
    model,
    stream: false,
    // DeepSeek thinking: { type: "enabled" }. В JSON Qwen это boolean enable_thinking.
    enable_thinking: thinking,
    temperature: 0,
    // DeepSeek max_tokens. При thinking док просит max_completion_tokens.
    max_completion_tokens: MAX_COMPLETION_TOKENS,
    response_format: { type: 'json_object' },
    messages,
  };
}

async function post(name, payload) {
  console.log(`\n== ${name} ==`);
  const fields = Object.keys(payload).join(', ');
  console.log(`POST ${url} model=${payload.model} fields=${fields}`);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`request failed: ${redact(error instanceof Error ? error.message : error)}`);
    return false;
  }
  const text = await response.text();
  if (!response.ok) {
    console.error(`status ${response.status}`);
    console.error(redact(text));
    return false;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    console.error(`status ${response.status} non-json body`);
    console.error(redact(text));
    return false;
  }
  const choice = json.choices?.[0] ?? {};
  const message = choice.message ?? {};
  console.log(`status ${response.status}`);
  console.log(`finish_reason ${choice.finish_reason ?? ''}`);
  console.log(`content ${preview(message.content)}`);
  if (typeof message.reasoning_content === 'string') {
    console.log(`reasoning_content ${preview(message.reasoning_content)}`);
  }
  console.log(`usage ${JSON.stringify(json.usage ?? null)}`);
  return true;
}

const checks = [];

checks.push(
  await post(
    '1 text json (thinking off; default for qwen3.7-plus is on)',
    body(checklistMessages(), { thinking: false }),
  ),
);

checks.push(
  await post(
    '2 text json with enable_thinking true',
    body(checklistMessages(), { thinking: true }),
  ),
);

checks.push(
  await post(
    '3 vision json (OpenAI image_url data URL, enable_thinking true)',
    body(
      [
        { role: 'system', content: 'Reply with a JSON object only.' },
        {
          role: 'user',
          // Док vision перечисляет image_url перед text. Форма та же, что у DeepSeek.
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PIXEL}` } },
            {
              type: 'text',
              text: 'Return {"observations":[{"ref":"preview","note":"seen"}]}.',
            },
          ],
        },
      ],
      { thinking: true },
    ),
  ),
);

if (checks.some((ok) => !ok)) process.exit(1);
