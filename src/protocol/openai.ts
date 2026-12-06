/**
 * OpenAI Chat Completions ↔ Anthropic Messages 协议兼容层。
 *
 * ## 为什么存在这一层
 * 本反代默认并优先提供原生 Anthropic 透传（`/v1/messages` 与 `/v1/messages/count_tokens`），
 * 因为 MiniMax Code 上游本身就是原生 Anthropic 协议，直通可完整保留 `thinking`、
 * `cache_control` 等特性。但部分客户端（如 Cursor、Cherry Studio、OpenAI SDK 等）
 * 只认 OpenAI `/v1/chat/completions` 接口，因此本模块提供轻量、无状态的双向转译：
 *   - 入站：`openAiToAnthropicBody` —— OpenAI 请求体 → Anthropic `/v1/messages` 请求体；
 *   - 出站（流式）：`anthropicToOpenAiSse` —— Anthropic SSE → OpenAI `chat.completion.chunk` SSE；
 *   - 出站（非流式）：`anthropicMessageToOpenAi` —— Anthropic Message JSON → OpenAI `chat.completion` JSON；
 *   - 错误体：`toOpenAiErrorBody` —— 统一转换为 OpenAI `{ error: { message, type, param, code } }` 形状。
 */

import { UpstreamError } from '../errors.js';
import { parseAnthropicUsage, type StreamUsage } from './usage.js';

export interface OpenAiErrorBody {
  error: {
    message: string;
    type: string;
    param: null;
    code: string;
  };
}

function openAiErrorMeta(status: number): { type: string; code: string } {
  switch (status) {
    case 400:
      return { type: 'invalid_request_error', code: 'invalid_request_error' };
    case 401:
      return { type: 'authentication_error', code: 'invalid_api_key' };
    case 403:
      return { type: 'permission_error', code: 'permission_denied' };
    case 404:
      return { type: 'not_found_error', code: 'not_found' };
    case 413:
      return { type: 'invalid_request_error', code: 'request_too_large' };
    case 429:
      return { type: 'rate_limit_error', code: 'rate_limit_exceeded' };
    default:
      return status >= 500
        ? { type: 'server_error', code: 'upstream_error' }
        : { type: 'invalid_request_error', code: 'invalid_request_error' };
  }
}

/**
 * 构造标准 OpenAI 错误响应体。
 * 若上游返回的是 Anthropic 错误 JSON（`{ type: 'error', error: { type, message } }`），
 * 提取其中的错误描述并映射为 OpenAI 错误形状。
 */
export function toOpenAiErrorBody(status: number, message: string, rawBody?: string): OpenAiErrorBody {
  let finalMessage = message;
  const meta = openAiErrorMeta(status);
  let errorType = meta.type;
  let errorCode = meta.code;

  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as {
        type?: unknown;
        error?: { type?: unknown; message?: unknown; code?: unknown };
      };
      if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
        if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
          finalMessage = parsed.error.message;
        }
        if (typeof parsed.error.code === 'string' && parsed.error.code.trim()) {
          errorCode = parsed.error.code;
        } else if (typeof parsed.error.type === 'string' && parsed.error.type.trim()) {
          errorCode = parsed.error.type;
        }
        if (typeof parsed.error.type === 'string' && parsed.error.type.trim() && parsed.type !== 'error') {
          errorType = parsed.error.type;
        }
      }
    } catch {
      // 上游错误体非 JSON，沿用传入 message
    }
  }

  return {
    error: {
      message: finalMessage,
      type: errorType,
      param: null,
      code: errorCode,
    },
  };
}

function toOpenAiCompletionId(rawId: unknown): string {
  if (typeof rawId === 'string' && rawId.trim()) {
    return rawId.startsWith('chatcmpl-') ? rawId : `chatcmpl-${rawId}`;
  }
  return `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Anthropic `stop_reason` → OpenAI `finish_reason`。 */
export function mapAnthropicStopReason(stopReason: unknown, hasToolCalls = false): string {
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return hasToolCalls ? 'tool_calls' : 'stop';
  }
}

function extractTextFromParts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as { type?: unknown; text?: unknown };
    if ((p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string') {
      parts.push(p.text);
    }
  }
  return parts.join('');
}

function convertUserContent(content: unknown): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if ((p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string') {
      const block: Record<string, unknown> = { type: 'text', text: p.text };
      if (p.cache_control !== undefined) block.cache_control = p.cache_control;
      blocks.push(block);
    } else if (p.type === 'image_url') {
      const urlObj = p.image_url;
      const url = typeof urlObj === 'string'
        ? urlObj
        : urlObj && typeof urlObj === 'object' && typeof (urlObj as { url?: unknown }).url === 'string'
          ? (urlObj as { url: string }).url
          : '';
      const m = /^data:([^;]+);base64,(.+)$/s.exec(url);
      if (m) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      } else if (url) {
        blocks.push({ type: 'image', source: { type: 'url', url } });
      }
    } else if (p.type === 'image' && p.source && typeof p.source === 'object') {
      blocks.push(p);
    }
  }
  if (blocks.length === 0) return '';
  const plainTextsOnly = blocks.every((b) => b.type === 'text' && b.cache_control === undefined);
  if (plainTextsOnly) {
    return blocks.map((b) => String(b.text)).join('');
  }
  return blocks;
}

function convertToolResultContent(content: unknown): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const converted = convertUserContent(content);
    return converted;
  }
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function parseToolArguments(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      // 上游 Anthropic 要求 tool_use.input 必须是对象；坏 JSON 时退化为空对象避免整请求 400
      return {};
    }
  }
  return {};
}

function convertAssistantMessage(msg: Record<string, unknown>): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const text = extractTextFromParts(msg.content);
  if (text) {
    blocks.push({ type: 'text', text });
  }
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    const c = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const fn = c.function ?? {};
    blocks.push({
      type: 'tool_use',
      id: typeof c.id === 'string' && c.id ? c.id : `toolu_${Math.random().toString(36).slice(2, 10)}`,
      name: typeof fn.name === 'string' ? fn.name : '',
      input: parseToolArguments(fn.arguments),
    });
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' });
  }
  return blocks;
}

function convertOpenAiTools(tools: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(tools)) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue;
    const t = raw as {
      type?: unknown;
      name?: unknown;
      description?: unknown;
      input_schema?: unknown;
      function?: { name?: unknown; description?: unknown; parameters?: unknown };
    };
    if (t.type === 'function' && t.function && typeof t.function === 'object') {
      const name = typeof t.function.name === 'string' ? t.function.name.trim() : '';
      if (!name) continue;
      const entry: Record<string, unknown> = {
        name,
        input_schema: t.function.parameters ?? { type: 'object', properties: {} },
      };
      if (typeof t.function.description === 'string') {
        entry.description = t.function.description;
      }
      out.push(entry);
    } else if (typeof t.name === 'string' && t.name.trim()) {
      const entry: Record<string, unknown> = {
        name: t.name.trim(),
        input_schema: t.input_schema ?? { type: 'object', properties: {} },
      };
      if (typeof t.description === 'string') {
        entry.description = t.description;
      }
      out.push(entry);
    }
  }
  return out.length > 0 ? out : undefined;
}

function convertOpenAiToolChoice(choice: unknown): Record<string, unknown> | undefined {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === 'string') {
    if (choice === 'auto' || choice === 'none') return { type: choice };
    if (choice === 'required') return { type: 'any' };
    if (choice === 'any') return { type: 'any' };
    if (choice.trim()) return { type: 'tool', name: choice.trim() };
    return undefined;
  }
  if (typeof choice === 'object') {
    const c = choice as { type?: unknown; name?: unknown; function?: { name?: unknown } };
    if (c.type === 'function' && c.function && typeof c.function.name === 'string' && c.function.name.trim()) {
      return { type: 'tool', name: c.function.name.trim() };
    }
    if (c.type === 'tool' && typeof c.name === 'string' && c.name.trim()) {
      return { type: 'tool', name: c.name.trim() };
    }
    if (c.type === 'auto' || c.type === 'any' || c.type === 'none') {
      return { type: c.type };
    }
  }
  return undefined;
}

/**
 * 将 OpenAI `/v1/chat/completions` 请求体转换为 Anthropic `/v1/messages` 请求体。
 *
 * 保留 session 识别相关字段（如 `session_id` / `metadata`），供下游适配器提取 sessionKey 后再统一剥离。
 * 忽略 OpenAI 专有传输/采样扩展字段（如 `stream_options`、`n`、`presence_penalty` 等），避免上游 400。
 */
export function openAiToAnthropicBody(raw: Record<string, unknown>): Record<string, unknown> {
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model) {
    throw new Error('model 为必填项且必须是非空字符串');
  }
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw new Error('messages 为必填项且不能为空数组');
  }

  const systemParts: string[] = [];
  const convertedMessages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  let pendingToolResults: Array<Record<string, unknown>> = [];

  const flushToolResults = () => {
    if (pendingToolResults.length > 0) {
      convertedMessages.push({ role: 'user', content: pendingToolResults });
      pendingToolResults = [];
    }
  };

  for (const item of raw.messages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : 'user';

    if (role === 'system' || role === 'developer') {
      const text = extractTextFromParts(msg.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === 'tool') {
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '',
        content: convertToolResultContent(msg.content),
      });
      continue;
    }

    flushToolResults();

    if (role === 'assistant') {
      convertedMessages.push({ role: 'assistant', content: convertAssistantMessage(msg) });
    } else {
      convertedMessages.push({ role: 'user', content: convertUserContent(msg.content) });
    }
  }
  flushToolResults();

  /* 合并连续同角色消息（Anthropic 要求 user / assistant 交替出现，
     例如 tool_result 转成的 user 消息紧跟着下一条 user 消息时需要合并为同一条）。 */
  const merged: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  for (const m of convertedMessages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      if (typeof prev.content === 'string' && typeof m.content === 'string') {
        prev.content = prev.content && m.content ? `${prev.content}\n${m.content}` : (prev.content || m.content);
      } else {
        const a = typeof prev.content === 'string'
          ? (prev.content ? [{ type: 'text', text: prev.content }] : [])
          : (Array.isArray(prev.content) ? prev.content : []);
        const b = typeof m.content === 'string'
          ? (m.content ? [{ type: 'text', text: m.content }] : [])
          : (Array.isArray(m.content) ? m.content : []);
        prev.content = [...a, ...b];
      }
    } else {
      merged.push({ ...m });
    }
  }

  /* Anthropic 要求首条消息必须是 user（若客户端只发了 system 或首条为 assistant，补一条空 user）。 */
  if (merged.length === 0 || merged[0]!.role !== 'user') {
    merged.unshift({ role: 'user', content: '' });
  }

  const out: Record<string, unknown> = {
    model,
    messages: merged,
    /* OpenAI 协议默认非流式（stream 缺省为 false），与 Anthropic 一样显式传给适配器。 */
    stream: raw.stream === true,
  };

  if (systemParts.length > 0) {
    out.system = systemParts.join('\n');
  }

  const maxCompletion = typeof raw.max_completion_tokens === 'number' && Number.isFinite(raw.max_completion_tokens) && raw.max_completion_tokens > 0
    ? raw.max_completion_tokens
    : undefined;
  const maxTokens = typeof raw.max_tokens === 'number' && Number.isFinite(raw.max_tokens) && raw.max_tokens > 0
    ? raw.max_tokens
    : undefined;
  if (maxCompletion !== undefined) out.max_tokens = Math.trunc(maxCompletion);
  else if (maxTokens !== undefined) out.max_tokens = Math.trunc(maxTokens);

  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
    out.temperature = raw.temperature;
  }
  if (typeof raw.top_p === 'number' && Number.isFinite(raw.top_p)) {
    out.top_p = raw.top_p;
  }

  if (typeof raw.stop === 'string' && raw.stop.length > 0) {
    out.stop_sequences = [raw.stop];
  } else if (Array.isArray(raw.stop)) {
    const stops = raw.stop.filter((s): s is string => typeof s === 'string' && s.length > 0);
    if (stops.length > 0) out.stop_sequences = stops;
  }

  const tools = convertOpenAiTools(raw.tools);
  if (tools) out.tools = tools;

  const toolChoice = convertOpenAiToolChoice(raw.tool_choice);
  if (toolChoice) out.tool_choice = toolChoice;

  if (raw.thinking && typeof raw.thinking === 'object') {
    out.thinking = raw.thinking;
  }

  /* 透传 session 识别用字段，交由 adapter 统一解析并剥离。 */
  for (const f of [
    'session_id',
    'sessionId',
    'sessionid',
    'conversation_id',
    'chat_id',
    'mavis_session_id',
    'mavisSessionId',
    'metadata',
  ]) {
    if (raw[f] !== undefined) out[f] = raw[f];
  }

  return out;
}

function buildOpenAiUsage(usage: StreamUsage | null): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cachedTokens,
    },
  };
}

/**
 * 将 Anthropic 非流式 `Message` JSON 转换为 OpenAI `chat.completion` JSON。
 */
export function anthropicMessageToOpenAi(
  msg: Record<string, unknown>,
  fallbackModel = '',
): Record<string, unknown> {
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
      thinkingParts.push(b.thinking);
    } else if (b.type === 'tool_use') {
      toolCalls.push({
        id: typeof b.id === 'string' ? b.id : '',
        type: 'function',
        function: {
          name: typeof b.name === 'string' ? b.name : '',
          arguments: JSON.stringify(b.input ?? {}),
        },
      });
    }
  }

  const text = textParts.join('');
  const reasoning = thinkingParts.join('');
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: toolCalls.length > 0 && text.length === 0 ? null : text,
  };
  if (reasoning) {
    message.reasoning_content = reasoning;
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const parsedUsage = parseAnthropicUsage(msg.usage);
  const openAiUsage = buildOpenAiUsage(parsedUsage) ?? {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
  };

  return {
    id: toOpenAiCompletionId(msg.id),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: typeof msg.model === 'string' && msg.model ? msg.model : fallbackModel,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: mapAnthropicStopReason(msg.stop_reason, toolCalls.length > 0),
      },
    ],
    usage: openAiUsage,
  };
}

export interface OpenAiSseOptions {
  /** 对应 OpenAI `stream_options.include_usage`：为 true 时在终帧前附带标准 `choices: [], usage` 帧。 */
  includeUsage?: boolean;
}

interface SseDecoderState {
  id: string;
  model: string;
  created: number;
  started: boolean;
  sawStop: boolean;
  finishReason: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  seenUsage: boolean;
  toolIndexByBlock: Map<number, number>;
  nextToolIndex: number;
}

/**
 * 将 Anthropic SSE 字节流转换为 OpenAI `chat.completion.chunk` SSE 字节流。
 */
export function anthropicToOpenAiSse(
  fallbackModel = '',
  opts: OpenAiSseOptions = {},
): TransformStream<Uint8Array, Uint8Array> {
  const includeUsage = opts.includeUsage === true;
  const state: SseDecoderState = {
    id: toOpenAiCompletionId(undefined),
    model: fallbackModel,
    created: Math.floor(Date.now() / 1000),
    started: false,
    sawStop: false,
    finishReason: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreation: 0,
    cacheRead: 0,
    seenUsage: false,
    toolIndexByBlock: new Map(),
    nextToolIndex: 0,
  };

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = '';

  const currentUsage = (): Record<string, unknown> | undefined => {
    if (!state.seenUsage) return undefined;
    const promptTokens = state.inputTokens + state.cacheCreation + state.cacheRead;
    return {
      prompt_tokens: promptTokens,
      completion_tokens: state.outputTokens,
      total_tokens: promptTokens + state.outputTokens,
      prompt_tokens_details: { cached_tokens: state.cacheRead },
    };
  };

  const makeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: Record<string, unknown>,
    emptyChoices = false,
  ): string => {
    const chunk: Record<string, unknown> = {
      id: state.id,
      object: 'chat.completion.chunk',
      created: state.created,
      model: state.model,
      choices: emptyChoices ? [] : [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (usage) chunk.usage = usage;
    return `data: ${JSON.stringify(chunk)}\n\n`;
  };

  const mergeUsage = (u: Record<string, unknown>) => {
    state.seenUsage = true;
    if (typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens)) state.inputTokens = u.input_tokens;
    if (typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens)) state.outputTokens = u.output_tokens;
    if (typeof u.cache_creation_input_tokens === 'number' && Number.isFinite(u.cache_creation_input_tokens)) {
      state.cacheCreation = u.cache_creation_input_tokens;
    }
    if (typeof u.cache_read_input_tokens === 'number' && Number.isFinite(u.cache_read_input_tokens)) {
      state.cacheRead = u.cache_read_input_tokens;
    }
  };

  const emitFinish = (emit: (s: string) => void) => {
    if (state.sawStop) return;
    state.sawStop = true;
    const finalReason = state.finishReason ?? (state.nextToolIndex > 0 ? 'tool_calls' : 'stop');
    const usage = currentUsage();
    if (includeUsage) {
      emit(makeChunk({}, finalReason));
      if (usage) emit(makeChunk({}, null, usage, true));
    } else {
      emit(makeChunk({}, finalReason, usage));
    }
    emit('data: [DONE]\n\n');
  };

  const handleFrame = (frame: string, emit: (s: string) => void): void => {
    for (const line of frame.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }

      switch (ev.type) {
        case 'message_start': {
          const msg = (ev.message ?? {}) as Record<string, unknown>;
          state.id = toOpenAiCompletionId(msg.id);
          if (typeof msg.model === 'string' && msg.model) state.model = msg.model;
          if (msg.usage && typeof msg.usage === 'object') {
            mergeUsage(msg.usage as Record<string, unknown>);
          }
          if (!state.started) {
            state.started = true;
            emit(makeChunk({ role: 'assistant', content: '' }));
          }
          break;
        }
        case 'content_block_start': {
          if (!state.started) {
            state.started = true;
            emit(makeChunk({ role: 'assistant', content: '' }));
          }
          const idx = typeof ev.index === 'number' ? ev.index : 0;
          const cb = (ev.content_block ?? {}) as Record<string, unknown>;
          if (cb.type === 'tool_use') {
            const toolIndex = state.nextToolIndex++;
            state.toolIndexByBlock.set(idx, toolIndex);
            emit(
              makeChunk({
                tool_calls: [
                  {
                    index: toolIndex,
                    id: typeof cb.id === 'string' ? cb.id : '',
                    type: 'function',
                    function: {
                      name: typeof cb.name === 'string' ? cb.name : '',
                      arguments: '',
                    },
                  },
                ],
              }),
            );
          } else if (cb.type === 'text' && typeof cb.text === 'string' && cb.text.length > 0) {
            emit(makeChunk({ content: cb.text }));
          } else if (cb.type === 'thinking' && typeof cb.thinking === 'string' && cb.thinking.length > 0) {
            emit(makeChunk({ reasoning_content: cb.thinking }));
          }
          break;
        }
        case 'content_block_delta': {
          if (!state.started) {
            state.started = true;
            emit(makeChunk({ role: 'assistant', content: '' }));
          }
          const idx = typeof ev.index === 'number' ? ev.index : 0;
          const delta = (ev.delta ?? {}) as Record<string, unknown>;
          if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
            emit(makeChunk({ content: delta.text }));
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
            emit(makeChunk({ reasoning_content: delta.thinking }));
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && delta.partial_json.length > 0) {
            let toolIndex = state.toolIndexByBlock.get(idx);
            if (toolIndex === undefined) {
              toolIndex = state.nextToolIndex++;
              state.toolIndexByBlock.set(idx, toolIndex);
            }
            emit(
              makeChunk({
                tool_calls: [
                  {
                    index: toolIndex,
                    function: { arguments: delta.partial_json },
                  },
                ],
              }),
            );
          }
          break;
        }
        case 'message_delta': {
          const delta = (ev.delta ?? {}) as Record<string, unknown>;
          if (typeof delta.stop_reason === 'string') {
            state.finishReason = mapAnthropicStopReason(delta.stop_reason, state.nextToolIndex > 0);
          }
          if (ev.usage && typeof ev.usage === 'object') {
            mergeUsage(ev.usage as Record<string, unknown>);
          }
          break;
        }
        case 'message_stop': {
          if (!state.started) {
            state.started = true;
            emit(makeChunk({ role: 'assistant', content: '' }));
          }
          emitFinish(emit);
          break;
        }
        case 'error': {
          const err = (ev.error ?? {}) as Record<string, unknown>;
          throw new UpstreamError(`上游流内错误：${String(err.message ?? 'unknown')}`);
        }
      }
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const emit = (s: string) => controller.enqueue(encoder.encode(s));
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        handleFrame(frame, emit);
      }
    },
    flush(controller) {
      const emit = (s: string) => controller.enqueue(encoder.encode(s));
      const tail = (buffer + decoder.decode()).replace(/\r\n/g, '\n');
      if (tail.trim() !== '') handleFrame(tail, emit);
      if (state.started && !state.sawStop) {
        emitFinish(emit);
      }
    },
  });
}

/**
 * 将非流式 OpenAI `chat.completion` JSON 拆成一段最小 OpenAI SSE 文本（兜底上游忽略 stream=true 时用）。
 */
export function openAiMessageToSseText(completion: Record<string, unknown>): string {
  const id = typeof completion.id === 'string' ? completion.id : toOpenAiCompletionId(undefined);
  const created = typeof completion.created === 'number' ? completion.created : Math.floor(Date.now() / 1000);
  const model = typeof completion.model === 'string' ? completion.model : '';
  const choice = Array.isArray(completion.choices) ? (completion.choices[0] as Record<string, unknown> | undefined) : undefined;
  const message = (choice?.message ?? {}) as Record<string, unknown>;
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : 'stop';

  const frames: string[] = [];
  const push = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) => {
    const chunk: Record<string, unknown> = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    if (usage !== undefined) chunk.usage = usage;
    frames.push(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  push({ role: 'assistant', content: '' });
  if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
    push({ reasoning_content: message.reasoning_content });
  }
  if (typeof message.content === 'string' && message.content) {
    push({ content: message.content });
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    push({
      tool_calls: message.tool_calls.map((tc, index) => ({
        index,
        ...(tc as Record<string, unknown>),
      })),
    });
  }
  push({}, finishReason, completion.usage);
  frames.push('data: [DONE]\n\n');
  return frames.join('');
}

/**
 * 从旁路采集的 OpenAI SSE 文本里提取摘要信息（供 RequestStore 记录展示）。
 */
export function summarizeOpenAiSse(sseText: string): {
  text: string;
  toolCalls: unknown[];
  finishReason?: string;
  fallbackUsage?: StreamUsage;
} {
  let text = '';
  let finishReason: string | undefined;
  const toolAcc = new Map<number, { id: string; type: 'function'; name: string; args: string }>();
  let fallbackUsage: StreamUsage | undefined;

  for (const line of sseText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      const u = chunk.usage as Record<string, unknown>;
      const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
      const promptTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
      const completionTokens = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
      const cachedTokens = typeof details.cached_tokens === 'number' ? details.cached_tokens : 0;
      const totalTokens = typeof u.total_tokens === 'number' ? u.total_tokens : promptTokens + completionTokens;
      fallbackUsage = { promptTokens, completionTokens, cachedTokens, totalTokens };
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const rawChoice of choices) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as Record<string, unknown>;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      if (typeof delta.reasoning_content === 'string') text += delta.reasoning_content;
      if (typeof delta.content === 'string') text += delta.content;
      if (Array.isArray(delta.tool_calls)) {
        for (const rawCall of delta.tool_calls) {
          if (!rawCall || typeof rawCall !== 'object') continue;
          const c = rawCall as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
          const idx = typeof c.index === 'number' ? c.index : 0;
          let entry = toolAcc.get(idx);
          if (!entry) {
            entry = { id: '', type: 'function', name: '', args: '' };
            toolAcc.set(idx, entry);
          }
          if (typeof c.id === 'string' && c.id) entry.id = c.id;
          if (typeof c.function?.name === 'string' && c.function.name) entry.name = c.function.name;
          if (typeof c.function?.arguments === 'string') entry.args += c.function.arguments;
        }
      }
    }
  }

  const toolCalls = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({
      id: tc.id,
      type: tc.type,
      function: { name: tc.name, arguments: tc.args },
    }));

  return { text, toolCalls, finishReason, fallbackUsage };
}
