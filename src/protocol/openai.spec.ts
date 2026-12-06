import { ReadableStream } from 'node:stream/web';
import { describe, expect, it } from 'vitest';
import {
  anthropicMessageToOpenAi,
  anthropicToOpenAiSse,
  openAiMessageToSseText,
  openAiToAnthropicBody,
  summarizeOpenAiSse,
  toOpenAiErrorBody,
} from './openai.js';

function streamFromStrings(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close();
    },
  });
}

async function drainText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

describe('openAiToAnthropicBody：入站 OpenAI → 上游 Anthropic 请求体转换', () => {
  it('提取 system/developer 消息、默认 stream=false、透传采样与 max_completion_tokens', () => {
    const out = openAiToAnthropicBody({
      model: 'MiniMax-M4',
      messages: [
        { role: 'system', content: '系统设定' },
        { role: 'developer', content: [{ type: 'text', text: '补充规则' }] },
        { role: 'user', content: '你好' },
      ],
      max_completion_tokens: 2048,
      temperature: 0.7,
      top_p: 0.9,
      stop: ['END', 'STOP'],
      stream_options: { include_usage: true },
      presence_penalty: 0.5,
      n: 1,
      session_id: 'sess-123',
    });

    expect(out).toEqual({
      model: 'MiniMax-M4',
      system: '系统设定\n补充规则',
      messages: [{ role: 'user', content: '你好' }],
      stream: false,
      max_tokens: 2048,
      temperature: 0.7,
      top_p: 0.9,
      stop_sequences: ['END', 'STOP'],
      session_id: 'sess-123',
    });
    expect(out).not.toHaveProperty('stream_options');
    expect(out).not.toHaveProperty('presence_penalty');
    expect(out).not.toHaveProperty('n');
  });

  it('将连续 role=tool 折叠为单个 user 消息里的 tool_result 块，并合并相邻 user 消息', () => {
    const out = openAiToAnthropicBody({
      model: 'MiniMax-M3',
      stream: true,
      messages: [
        { role: 'user', content: '查天气' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Beijing"}' } },
            { id: 'call_2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '晴 25°C' },
        { role: 'tool', tool_call_id: 'call_2', content: '阴 22°C' },
        { role: 'user', content: '顺便总结一下' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: '查询城市天气',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        },
      ],
      tool_choice: 'required',
    });

    expect(out.stream).toBe(true);
    expect(out.tools).toEqual([
      {
        name: 'get_weather',
        description: '查询城市天气',
        input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ]);
    expect(out.tool_choice).toEqual({ type: 'any' });
    expect(out.messages).toEqual([
      { role: 'user', content: '查天气' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Beijing' } },
          { type: 'tool_use', id: 'call_2', name: 'get_weather', input: { city: 'Shanghai' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: '晴 25°C' },
          { type: 'tool_result', tool_use_id: 'call_2', content: '阴 22°C' },
          { type: 'text', text: '顺便总结一下' },
        ],
      },
    ]);
  });

  it('转换 image_url（base64 与 URL）并兜底坏 tool arguments JSON', () => {
    const out = openAiToAnthropicBody({
      model: 'MiniMax-M4',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } },
          ],
        },
        {
          role: 'assistant',
          content: '调用',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fn', arguments: '{not json' } }],
        },
      ],
      tool_choice: { type: 'function', function: { name: 'fn' } },
    });

    expect(out.tool_choice).toEqual({ type: 'tool', name: 'fn' });
    const msgs = out.messages as Array<{ role: string; content: unknown }>;
    expect(msgs[0]!.content).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } },
    ]);
    expect(msgs[1]!.content).toEqual([
      { type: 'text', text: '调用' },
      { type: 'tool_use', id: 'c1', name: 'fn', input: {} },
    ]);
  });
});

describe('anthropicMessageToOpenAi：非流式响应转换', () => {
  it('转换 thinking、text、tool_use、stop_reason 与缓存命中 usage', () => {
    const openAi = anthropicMessageToOpenAi({
      id: 'msg_abc',
      type: 'message',
      role: 'assistant',
      model: 'MiniMax-M4',
      content: [
        { type: 'thinking', thinking: '先思考一下' },
        { type: 'text', text: '我来查一下。' },
        { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'Beijing' } },
      ],
      stop_reason: 'tool_use',
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 40,
        output_tokens: 15,
      },
    });

    expect(openAi.id).toBe('chatcmpl-msg_abc');
    expect(openAi.object).toBe('chat.completion');
    expect(openAi.model).toBe('MiniMax-M4');
    expect(openAi.choices).toEqual([
      {
        index: 0,
        message: {
          role: 'assistant',
          content: '我来查一下。',
          reasoning_content: '先思考一下',
          tool_calls: [
            {
              id: 'tu_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Beijing"}' },
            },
          ],
        },
        logprobs: null,
        finish_reason: 'tool_calls',
      },
    ]);
    expect(openAi.usage).toEqual({
      prompt_tokens: 160,
      completion_tokens: 15,
      total_tokens: 175,
      prompt_tokens_details: { cached_tokens: 40 },
    });
  });

  it('纯 tool_use 无 text 时 message.content 为 null', () => {
    const openAi = anthropicMessageToOpenAi({
      id: 'msg_2',
      content: [{ type: 'tool_use', id: 'tu_2', name: 'ping', input: {} }],
      stop_reason: 'tool_use',
    }, 'MiniMax-M3');

    const choices = openAi.choices as Array<{ message: { content: unknown } }>;
    expect(choices[0]!.message.content).toBeNull();
    expect(openAi.model).toBe('MiniMax-M3');
  });
});

describe('anthropicToOpenAiSse：流式 SSE 转换', () => {
  it('★ 将 Anthropic thinking / text / tool_use SSE 转为标准 OpenAI chat.completion.chunk SSE', async () => {
    const sse =
      'event: message_start\r\n' +
      'data: {"type":"message_start","message":{"id":"msg_s1","model":"MiniMax-M4","usage":{"input_tokens":50,"cache_read_input_tokens":30}}}\r\n\r\n' +
      'event: content_block_delta\r\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"思路"}}\r\n\r\n' +
      'event: content_block_delta\r\n' +
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"回答"}}\r\n\r\n' +
      'event: content_block_start\r\n' +
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_9","name":"search","input":{}}}\r\n\r\n' +
      'event: content_block_delta\r\n' +
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"ok\\"}"}}\r\n\r\n' +
      'event: message_delta\r\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}\r\n\r\n' +
      'event: message_stop\r\n' +
      'data: {"type":"message_stop"}\r\n\r\n';

    const outStream = streamFromStrings([sse.slice(0, 90), sse.slice(90, 220), sse.slice(220)]).pipeThrough(
      anthropicToOpenAiSse('MiniMax-M4', { includeUsage: true }),
    );
    const outText = await drainText(outStream);

    expect(outText).toContain('data: [DONE]\n\n');
    const dataPayloads = outText
      .split('\n\n')
      .map((f) => f.trim())
      .filter((f) => f.startsWith('data:') && !f.endsWith('[DONE]'))
      .map((f) => JSON.parse(f.slice(5).trim()) as Record<string, unknown>);

    expect(dataPayloads[0]!.object).toBe('chat.completion.chunk');
    expect(dataPayloads[0]!.id).toBe('chatcmpl-msg_s1');

    const summary = summarizeOpenAiSse(outText);
    expect(summary.text).toBe('思路回答');
    expect(summary.finishReason).toBe('tool_calls');
    expect(summary.toolCalls).toEqual([
      { id: 'tu_9', type: 'function', function: { name: 'search', arguments: '{"q":"ok"}' } },
    ]);
    expect(summary.fallbackUsage).toEqual({
      promptTokens: 80,
      completionTokens: 18,
      cachedTokens: 30,
      totalTokens: 98,
    });
  });

  it('上游流内 error 事件抛出 UpstreamError；openAiMessageToSseText 可兜底生成完整 SSE', async () => {
    const errSse = 'event: error\ndata: {"type":"error","error":{"message":"rate limited"}}\n\n';
    await expect(
      drainText(streamFromStrings([errSse]).pipeThrough(anthropicToOpenAiSse('MiniMax-M4'))),
    ).rejects.toThrow(/rate limited/);

    const fallbackSse = openAiMessageToSseText({
      id: 'chatcmpl-1',
      created: 1,
      model: 'MiniMax-M4',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
    const sum = summarizeOpenAiSse(fallbackSse);
    expect(sum.text).toBe('hi');
    expect(sum.finishReason).toBe('stop');
    expect(fallbackSse).toContain('data: [DONE]\n\n');
  });
});

describe('toOpenAiErrorBody：OpenAI 错误包装', () => {
  it('支持从 Anthropic 上游错误 JSON 解包并映射为 OpenAI 错误格式', () => {
    const body = toOpenAiErrorBody(
      429,
      'fallback',
      JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'too many requests' } }),
    );
    expect(body).toEqual({
      error: {
        message: 'too many requests',
        type: 'rate_limit_error',
        param: null,
        code: 'rate_limit_error',
      },
    });
  });
});
