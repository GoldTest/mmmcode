/**
 * 入站鉴权与反代处理器（默认原生 Anthropic，同时兼容 OpenAI Chat Completions）。
 *
 * ## 协议支持
 *   - 默认（原生 Anthropic 直通，零协议损耗）：
 *     - `POST /v1/messages`（及 `/messages`）→ `adapter.messages()`
 *     - `POST /v1/messages/count_tokens`（及 `/messages/count_tokens`）→ `adapter.countTokens()`
 *   - 兼容（OpenAI Chat Completions 转译至上游 Anthropic）：
 *     - `POST /v1/chat/completions`（及 `/chat/completions`）→ OpenAI ↔ Anthropic 双向转译后走 `adapter.messages()`
 *   - 公共：
 *     - `GET  /v1/models`（及 `/models`）→ `adapter.listModels()`
 *     - `GET  /healthz` → 健康检查（无鉴权）
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { toAnthropicErrorBody } from 'waygate-core';
import type { MmcodeAdapter, AnthropicInboundHeaders } from './adapter.js';
import { CredentialError, UpstreamError } from './errors.js';
import { maskInboundKey, type KeyRegistry } from './keys.js';
import type { AccountPool } from './pool.js';
import {
  cacheHitRate,
  extractAnthropicMessageText,
  parseAnthropicUsage,
  type StreamUsage,
} from './protocol/usage.js';
import {
  anthropicMessageToOpenAi,
  anthropicToOpenAiSse,
  openAiMessageToSseText,
  openAiToAnthropicBody,
  summarizeOpenAiSse,
  toOpenAiErrorBody,
} from './protocol/openai.js';
import type { RequestStore } from './requests.js';
import { findExplicitSessionId, type RequestContext } from './session.js';

/** 入站请求体上限（8MB）。 */
export const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;

/**
 * 响应体旁路采集上限（1MB）—— 仅用于「请求详情」留痕，不影响透传给客户端的完整流。
 */
export const MAX_CAPTURE_BYTES = 1 * 1024 * 1024;

/** 从请求头里取入站密钥（Anthropic 常用 `x-api-key`，也兼容 `Authorization: Bearer <key>`）。 */
export function extractInboundKey(req: IncomingMessage): string | null {
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const v = auth.slice(7).trim();
    if (v) return v;
  }
  return null;
}

function headerStr(val: string | string[] | undefined): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (Array.isArray(val) && typeof val[0] === 'string' && val[0].trim()) return val[0].trim();
  return undefined;
}

/** 发送 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** Anthropic 形状的错误体（`{ type: "error", error: { type, message } }`）。 */
function sendAnthropicError(res: ServerResponse, status: number, message: string, rawBody?: string): void {
  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as { type?: unknown; error?: { message?: unknown } };
      if (parsed && typeof parsed === 'object' && parsed.type === 'error' && parsed.error && typeof parsed.error === 'object') {
        const text = JSON.stringify(parsed);
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(text),
        });
        res.end(text);
        return;
      }
    } catch {
      // 上游错误体不是 JSON，走统一包装
    }
  }
  sendJson(res, status, toAnthropicErrorBody(status, message));
}

/** OpenAI 形状的错误体（`{ error: { message, type, param, code } }`）。 */
function sendOpenAiError(res: ServerResponse, status: number, message: string, rawBody?: string): void {
  sendJson(res, status, toOpenAiErrorBody(status, message, rawBody));
}

/** 按当前接口协议发送错误响应（默认 Anthropic）。 */
function sendProtocolError(
  res: ServerResponse,
  useOpenAi: boolean,
  status: number,
  message: string,
  rawBody?: string,
): void {
  if (useOpenAi) sendOpenAiError(res, status, message, rawBody);
  else sendAnthropicError(res, status, message, rawBody);
}

/** 读取入站请求体（带字节上限保护，防止大请求把堆外内存打爆）。 */
function readRawBody(
  req: IncomingMessage,
  limitBytes: number,
): Promise<{ ok: true; raw: Buffer } | { ok: false; status: number; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { ok: true; raw: Buffer } | { ok: false; status: number; message: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        chunks.length = 0;
        req.destroy();
        finish({ ok: false, status: 413, message: `请求体超过 ${limitBytes} 字节限制` });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ ok: true, raw: Buffer.concat(chunks) }));
    req.on('error', (err) => finish({ ok: false, status: 400, message: `读取请求体失败：${err.message}` }));
  });
}

/** 从旁路采集的 Anthropic SSE 文本里提取摘要信息（文本、工具调用、结束原因、usage）。 */
function summarizeAnthropicSse(sseText: string): {
  text: string;
  toolCalls: unknown[];
  finishReason?: string;
  fallbackUsage?: StreamUsage;
} {
  let text = '';
  let finishReason: string | undefined;
  const toolBlocks = new Map<number, { type: 'tool_use'; id: string; name: string; partialJson: string }>();
  let fallbackUsageRaw: Record<string, unknown> | null = null;

  for (const line of sseText.split('\n')) {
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

    if (ev.type === 'message_start') {
      const msg = ev.message as { usage?: Record<string, unknown> } | undefined;
      if (msg?.usage && typeof msg.usage === 'object') {
        fallbackUsageRaw = { ...(fallbackUsageRaw ?? {}), ...msg.usage };
      }
    } else if (ev.type === 'content_block_start') {
      const idx = typeof ev.index === 'number' ? ev.index : toolBlocks.size;
      const cb = ev.content_block as Record<string, unknown> | undefined;
      if (cb?.type === 'tool_use') {
        toolBlocks.set(idx, {
          type: 'tool_use',
          id: typeof cb.id === 'string' ? cb.id : '',
          name: typeof cb.name === 'string' ? cb.name : '',
          partialJson: '',
        });
      }
    } else if (ev.type === 'content_block_delta') {
      const idx = typeof ev.index === 'number' ? ev.index : 0;
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        text += delta.text;
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        text += delta.thinking;
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const tb = toolBlocks.get(idx);
        if (tb) tb.partialJson += delta.partial_json;
      }
    } else if (ev.type === 'message_delta') {
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === 'string') finishReason = delta.stop_reason;
      const usage = ev.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === 'object') {
        fallbackUsageRaw = { ...(fallbackUsageRaw ?? {}), ...usage };
      }
    }
  }

  const toolCalls = [...toolBlocks.values()].map((tb) => {
    let input: unknown = {};
    if (tb.partialJson) {
      try {
        input = JSON.parse(tb.partialJson);
      } catch {
        input = tb.partialJson;
      }
    }
    return { type: 'tool_use', id: tb.id, name: tb.name, input };
  });

  const fallbackUsage = fallbackUsageRaw ? parseAnthropicUsage(fallbackUsageRaw) ?? undefined : undefined;
  return { text, toolCalls, finishReason, fallbackUsage };
}

/** 把 `StreamUsage` 转成 RequestStore 的展示字段。 */
function formatUsageForRecord(usage: StreamUsage | null | undefined) {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    cached_tokens: usage.cachedTokens,
    cache_hit_rate: cacheHitRate(usage.cachedTokens, usage.promptTokens),
  };
}

export interface ProxyHandlerOptions {
  adapter: MmcodeAdapter;
  keys: KeyRegistry;
  pool?: AccountPool;
  requests?: RequestStore;
  log?: (line: string) => void;
  verbose?: boolean;
}

/**
 * 创建原生 Anthropic 反代处理器（`serve` 与 `web` 共用，无内部环回）。
 */
export function createProxyHandler(
  opts: ProxyHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { adapter, keys, pool, requests, verbose } = opts;
  const log = opts.log ?? ((line: string) => process.stdout.write(line + '\n'));

  /** 使用记录写盘有开销 —— 60 秒内不重复写。 */
  let lastMark = 0;
  const maybeMark = (key: string | null) => {
    const now = Date.now();
    if (now - lastMark < 60_000) return;
    lastMark = now;
    keys.markUsed(key);
  };

  return async function handleProxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startTime = Date.now();
    const reqId = 'req_' + startTime.toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    const url = req.url ?? '/';
    const path = url.split('?')[0] ?? '/';
    const method = req.method ?? 'GET';

    /* 健康检查：不鉴权。 */
    if (path === '/healthz' && method === 'GET') {
      sendJson(res, 200, { ok: true, service: adapter.command, upstream: adapter.upstreamLabel });
      return;
    }

    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '127.0.0.1';
    const provided = extractInboundKey(req);
    const keyEntry = provided ? keys.get(provided) : null;
    const keyId = keyEntry?.id ?? null;
    const keyName = keyEntry?.name ?? (provided ? '默认' : null);
    const keyMasked = provided ? maskInboundKey(provided) : null;

    /* 路径归一：兼容带 `/v1` 与不带 `/v1` 的前缀（如 Claude Code / OpenAI 客户端各自补 `/v1`）。 */
    const route = path.startsWith('/v1/') ? path.slice(3) : path;
    const isMessages = route === '/messages' && method === 'POST';
    const isCountTokens = route === '/messages/count_tokens' && method === 'POST';
    const isChatCompletions = route === '/chat/completions' && method === 'POST';

    /* 入站鉴权。 */
    if (!keys.accepts(provided)) {
      const message = '入站密钥缺失或不正确（x-api-key 或 Authorization: Bearer <key>）';
      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        stream: false,
        status: 401,
        durationMs: Date.now() - startTime,
        error: message,
      });
      sendProtocolError(res, isChatCompletions, 401, message);
      return;
    }
    maybeMark(provided);

    /* ── GET /v1/models ── */
    if (route === '/models' && method === 'GET') {
      const models = await adapter.listModels();
      sendJson(res, 200, {
        object: 'list',
        data: models.map((m) => ({
          id: m.id,
          type: 'model',
          object: 'model',
          /* 灰度候选（上游还没确认的型号）在 display_name 上标出来 ——
             客户端的模型选择器里能看见，别让人稀里糊涂选了个还没上线的型号。
             已正式上线的型号（如 M4）不带 tag，不受影响。 */
          display_name: m.tag ? `${m.displayName ?? m.id}（${m.tag}）` : (m.displayName ?? m.id),
          owned_by: adapter.command,
          created: 0,
        })),
        has_more: false,
      });
      return;
    }

    if (!isMessages && !isCountTokens && !isChatCompletions) {
      const msg = `未知或不支持的端点：${method} ${path}（默认支持 Anthropic 协议：POST /v1/messages、POST /v1/messages/count_tokens、GET /v1/models；同时兼容 OpenAI 协议：POST /v1/chat/completions）`;
      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        stream: false,
        status: 404,
        durationMs: Date.now() - startTime,
        error: msg,
      });
      sendAnthropicError(res, 404, msg);
      return;
    }

    /* 读取并校验请求体。 */
    const bodyRead = await readRawBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyRead.ok) {
      if (bodyRead.status === 413) {
        log(`[反代] 请求体超过 ${MAX_REQUEST_BODY_BYTES} 字节，已拒绝：${url}`);
      }
      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        stream: false,
        status: bodyRead.status,
        durationMs: Date.now() - startTime,
        error: bodyRead.message,
      });
      if (!res.headersSent) sendProtocolError(res, isChatCompletions, bodyRead.status, bodyRead.message);
      return;
    }

    const reqBodyStr = bodyRead.raw.toString('utf8');
    let parsed: Record<string, unknown>;
    try {
      const rawJson = reqBodyStr ? JSON.parse(reqBodyStr) : null;
      if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
        throw new Error('请求体必须是 JSON 对象');
      }
      parsed = rawJson as Record<string, unknown>;
    } catch {
      const msg = '请求体必须是合法的 JSON 对象';
      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        stream: false,
        status: 400,
        durationMs: Date.now() - startTime,
        input: reqBodyStr ? { raw: reqBodyStr.slice(0, 4000) } : null,
        error: msg,
      });
      sendProtocolError(res, isChatCompletions, 400, msg);
      return;
    }

    const modelName = typeof parsed.model === 'string' ? parsed.model.trim() : '';
    if (!modelName) {
      const msg = 'model 为必填项且必须是非空字符串';
      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        stream: false,
        status: 400,
        durationMs: Date.now() - startTime,
        input: { raw: parsed },
        error: msg,
      });
      sendProtocolError(res, isChatCompletions, 400, msg);
      return;
    }

    const requiresNonEmptyMessages = isMessages || isChatCompletions;
    if (!Array.isArray(parsed.messages) || (requiresNonEmptyMessages && parsed.messages.length === 0)) {
      const msg = requiresNonEmptyMessages ? 'messages 为必填项且不能为空数组' : 'messages 为必填项且必须是数组';
      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        model: modelName,
        stream: false,
        status: 400,
        durationMs: Date.now() - startTime,
        input: { model: modelName, raw: parsed },
        error: msg,
      });
      sendProtocolError(res, isChatCompletions, 400, msg);
      return;
    }

    const wantsStream = (isMessages || isChatCompletions) && parsed.stream === true;
    const ctx: RequestContext = {
      sessionId: findExplicitSessionId(req.headers, parsed),
      keyId: keyId ?? undefined,
      reqId,
    };
    const inboundHeaders: AnthropicInboundHeaders = {
      anthropicVersion: headerStr(req.headers['anthropic-version']),
      anthropicBeta: headerStr(req.headers['anthropic-beta']),
    };

    /* ── session 诊断（仅 --verbose 时打印）─────────────────────────
       为什么留着这个块：session 绑定是「同一个会话必须落在同一个账号」的基础，
       出问题时（比如客户端换了种 header 传 session id）光看请求日志很难定位 ——
       把入站到底带了哪些 session 字段原样打出来，是最快的排查手段。

       为什么默认**不**打印：
         · 每个请求都要多跑 4 次 JSON.stringify —— 挂在热路径上不值得；
         · 它会把 session id、metadata.user_id 这类准标识符写进日志，
           日志一落盘就等于把会话标识泄露出去了。
       所以挂在 verbose 开关下：排查时 `--verbose` 打开，日常零开销。 */
    if (verbose) {
      const diagHeaders: Record<string, string | undefined> = {};
      for (const h of [
        'x-mavis-session-id',
        'mavis-session-id',
        'x-session-id',
        'x-session',
        'session-id',
        'sessionid',
        'x-conversation-id',
        'x-chat-id',
      ]) {
        const v = req.headers[h];
        if (v) diagHeaders[h] = Array.isArray(v) ? v[0] : v;
      }
      const bodyFields: Record<string, unknown> = {};
      for (const f of [
        'session_id',
        'sessionId',
        'sessionid',
        'mavis_session_id',
        'mavisSessionId',
        'conversation_id',
        'chat_id',
      ]) {
        if (parsed[f] !== undefined) bodyFields[f] = parsed[f];
      }
      const meta = parsed['metadata'];
      const metaInfo: Record<string, unknown> = {};
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        const m = meta as Record<string, unknown>;
        if (m['session_id'] !== undefined) metaInfo['metadata.session_id'] = m['session_id'];
        if (m['sessionId'] !== undefined) metaInfo['metadata.sessionId'] = m['sessionId'];
        if (m['sessionid'] !== undefined) metaInfo['metadata.sessionid'] = m['sessionid'];
        if (m['mavis_session_id'] !== undefined) metaInfo['metadata.mavis_session_id'] = m['mavis_session_id'];
        if (m['user_id'] !== undefined) metaInfo['metadata.user_id'] = m['user_id'];
      }
      log(
        `[session诊断] reqId=${reqId} ` +
        `explicitSessionId=${ctx.sessionId ?? '(无)'} ` +
        `headers=${JSON.stringify(diagHeaders)} ` +
        `bodyFields=${JSON.stringify(bodyFields)} ` +
        `metadata=${JSON.stringify(metaInfo)}`,
      );
    }

    if (verbose) {
      log(
        `[请求] ${adapter.command} ${path} model=${modelName} messages=${parsed.messages.length} 流=${wantsStream}`,
      );
    }

    /* 监听响应关闭（而非 req.on('close')）：避免读取完请求体后被误判为客户端断连。 */
    const ac = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.on('close', onResClose);

    const maxTokensInput =
      typeof parsed.max_completion_tokens === 'number'
        ? parsed.max_completion_tokens
        : typeof parsed.max_tokens === 'number'
          ? parsed.max_tokens
          : undefined;

    const inputRecord = {
      messages: parsed.messages as Array<{ role: string; content: unknown }>,
      model: modelName,
      temperature: typeof parsed.temperature === 'number' ? parsed.temperature : undefined,
      max_tokens: maxTokensInput,
      raw: parsed,
    };

    try {
      if (isCountTokens) {
        const result = await adapter.countTokens(parsed, ac.signal, ctx, inboundHeaders);
        const firstByteAt = Date.now();
        res.writeHead(result.status, {
          'content-type': result.contentType || 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(result.bodyText),
        });
        res.end(result.bodyText);

        if (requests) {
          let parsedRawJson: Record<string, unknown> | undefined;
          try {
            parsedRawJson = JSON.parse(result.bodyText) as Record<string, unknown>;
          } catch {
            // ignore
          }
          const inputTokensVal =
            parsedRawJson && typeof parsedRawJson.input_tokens === 'number' ? parsedRawJson.input_tokens : undefined;
          const accountUsed = pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null;
          /* count_tokens 不记入 output.usage，避免虚增请求统计里的 token 消耗总量。 */
          requests.add({
            id: reqId,
            timestamp: startTime,
            method,
            path,
            clientIp,
            keyId,
            keyName,
            keyMasked,
            model: modelName,
            stream: false,
            status: result.status,
            durationMs: Date.now() - startTime,
            firstByteMs: firstByteAt - startTime,
            transit: pool?.getRequestTransit(reqId) ?? null,
            account: accountUsed,
            input: inputRecord,
            output: {
              text: inputTokensVal !== undefined ? `input_tokens: ${inputTokensVal}` : result.bodyText,
              raw: parsedRawJson ?? result.bodyText,
            },
          });
        }
        return;
      }

      /* ── POST /v1/chat/completions（OpenAI 兼容接口 → 转为上游 Anthropic）── */
      if (isChatCompletions) {
        let anthropicBody: Record<string, unknown>;
        try {
          anthropicBody = openAiToAnthropicBody(parsed);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          requests?.add({
            id: reqId,
            timestamp: startTime,
            method,
            path,
            clientIp,
            keyId,
            keyName,
            keyMasked,
            model: modelName,
            stream: wantsStream,
            status: 400,
            durationMs: Date.now() - startTime,
            input: inputRecord,
            error: msg,
          });
          sendOpenAiError(res, 400, msg);
          return;
        }

        const includeUsage = Boolean(
          parsed.stream_options &&
            typeof parsed.stream_options === 'object' &&
            (parsed.stream_options as { include_usage?: unknown }).include_usage === true,
        );
        const result = await adapter.messages(anthropicBody, ac.signal, ctx);

        if (wantsStream) {
          if (result.stream) {
            res.writeHead(result.status, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
            });

            const resChunks: Buffer[] = [];
            let resBytes = 0;
            let firstByteAt: number | null = null;
            let streamError: string | undefined;

            const openAiStream = result.stream.pipeThrough(
              anthropicToOpenAiSse(modelName, { includeUsage }),
            );
            const reader = openAiStream.getReader();
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (firstByteAt === null) firstByteAt = Date.now();
                if (value && value.byteLength > 0) {
                  const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                  if (resBytes < MAX_CAPTURE_BYTES) {
                    resChunks.push(buf);
                    resBytes += buf.length;
                  }
                  if (!res.destroyed && !res.writableEnded) {
                    res.write(buf);
                  }
                }
              }
            } catch (err) {
              if (!ac.signal.aborted) {
                streamError = err instanceof Error ? err.message : String(err);
                log(`[流错误] ${streamError}`);
                if (!res.destroyed && !res.writableEnded) {
                  res.write(`data: ${JSON.stringify(toOpenAiErrorBody(502, streamError))}\n\n`);
                  res.write('data: [DONE]\n\n');
                }
              }
            } finally {
              reader.releaseLock();
              if (!res.writableEnded) res.end();
            }

            if (requests) {
              const resBodyStr = Buffer.concat(resChunks).toString('utf8');
              const summary = summarizeOpenAiSse(resBodyStr);
              const recorded = pool?.getRequestUsage(reqId);
              const usage = formatUsageForRecord(recorded ?? summary.fallbackUsage);
              const accountUsed = pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null;

              requests.add({
                id: reqId,
                timestamp: startTime,
                method,
                path,
                clientIp,
                keyId,
                keyName,
                keyMasked,
                model: modelName,
                stream: true,
                status: result.status,
                durationMs: Date.now() - startTime,
                firstByteMs: firstByteAt === null ? null : firstByteAt - startTime,
                transit: pool?.getRequestTransit(reqId) ?? null,
                account: accountUsed,
                input: inputRecord,
                output: {
                  text: summary.text || undefined,
                  toolCalls: summary.toolCalls.length > 0 ? summary.toolCalls : undefined,
                  usage,
                  finish_reason: summary.finishReason,
                  error: streamError,
                },
                error: streamError,
              });
            }
            return;
          }

          /* 客户端要流式但上游返回了非流式 JSON：转成 OpenAI SSE 帧下发。 */
          const rawBodyText = result.bodyText ?? '';
          const firstByteAt = Date.now();
          let openAiJson: Record<string, unknown> | null = null;
          let errorMsg: string | undefined;
          try {
            const parsedRes = JSON.parse(rawBodyText) as Record<string, unknown>;
            if (result.status >= 400 || parsedRes.type === 'error') {
              const errObj = parsedRes.error as { message?: unknown } | undefined;
              errorMsg = typeof errObj?.message === 'string' ? errObj.message : `HTTP ${result.status}`;
            } else {
              openAiJson = anthropicMessageToOpenAi(parsedRes, modelName);
            }
          } catch {
            errorMsg = rawBodyText.slice(0, 500) || `HTTP ${result.status}`;
          }

          if (errorMsg || !openAiJson) {
            const errStatus = result.status >= 400 ? result.status : 502;
            sendOpenAiError(res, errStatus, errorMsg ?? '上游响应解析失败', rawBodyText);
            requests?.add({
              id: reqId,
              timestamp: startTime,
              method,
              path,
              clientIp,
              keyId,
              keyName,
              keyMasked,
              model: modelName,
              stream: true,
              status: errStatus,
              durationMs: Date.now() - startTime,
              firstByteMs: firstByteAt - startTime,
              transit: pool?.getRequestTransit(reqId) ?? null,
              account: pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null,
              input: inputRecord,
              error: errorMsg,
            });
            return;
          }

          const sseText = openAiMessageToSseText(openAiJson);
          res.writeHead(result.status, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          res.end(sseText);

          if (requests) {
            const summary = summarizeOpenAiSse(sseText);
            const recorded = pool?.getRequestUsage(reqId);
            const usage = formatUsageForRecord(recorded ?? summary.fallbackUsage);
            requests.add({
              id: reqId,
              timestamp: startTime,
              method,
              path,
              clientIp,
              keyId,
              keyName,
              keyMasked,
              model: modelName,
              stream: true,
              status: result.status,
              durationMs: Date.now() - startTime,
              firstByteMs: firstByteAt - startTime,
              transit: pool?.getRequestTransit(reqId) ?? null,
              account: pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null,
              input: inputRecord,
              output: {
                text: summary.text || undefined,
                toolCalls: summary.toolCalls.length > 0 ? summary.toolCalls : undefined,
                usage,
                finish_reason: summary.finishReason,
                raw: openAiJson,
              },
            });
          }
          return;
        }

        /* 非流式 OpenAI JSON 响应 */
        const bodyText = result.bodyText ?? '';
        const firstByteAt = Date.now();
        let parsedAnthropic: Record<string, unknown> | null = null;
        let openAiJson: Record<string, unknown> | null = null;
        let responseText = '';
        let toolCalls: unknown[] = [];
        let finishReason: string | undefined;
        let errorMsg: string | undefined;

        try {
          const json = JSON.parse(bodyText) as Record<string, unknown>;
          parsedAnthropic = json;
          if (result.status >= 400 || json.type === 'error') {
            const errObj = json.error as { message?: unknown } | undefined;
            errorMsg = typeof errObj?.message === 'string' ? errObj.message : JSON.stringify(json.error ?? json);
          } else {
            const extracted = extractAnthropicMessageText(json);
            responseText = extracted.text;
            finishReason = extracted.finishReason;
            openAiJson = anthropicMessageToOpenAi(json, modelName);
            const choiceMsg = (
              (openAiJson.choices as Array<{ message?: { tool_calls?: unknown[] }; finish_reason?: string }> | undefined)?.[0]
            );
            toolCalls = choiceMsg?.message?.tool_calls ?? [];
            if (choiceMsg?.finish_reason) finishReason = choiceMsg.finish_reason;
          }
        } catch {
          errorMsg = bodyText.slice(0, 500) || `HTTP ${result.status}`;
        }

        if (errorMsg || !openAiJson) {
          const errStatus = result.status >= 400 ? result.status : 502;
          sendOpenAiError(res, errStatus, errorMsg ?? '上游响应解析失败', bodyText);
        } else {
          sendJson(res, result.status, openAiJson);
        }

        if (requests) {
          const recorded = pool?.getRequestUsage(reqId);
          const usage = formatUsageForRecord(
            recorded ?? (parsedAnthropic ? parseAnthropicUsage(parsedAnthropic.usage) : null),
          );
          const accountUsed = pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null;

          requests.add({
            id: reqId,
            timestamp: startTime,
            method,
            path,
            clientIp,
            keyId,
            keyName,
            keyMasked,
            model: modelName,
            stream: false,
            status: errorMsg ? (result.status >= 400 ? result.status : 502) : result.status,
            durationMs: Date.now() - startTime,
            firstByteMs: firstByteAt - startTime,
            transit: pool?.getRequestTransit(reqId) ?? null,
            account: accountUsed,
            input: inputRecord,
            output: {
              text: responseText || undefined,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              usage,
              finish_reason: finishReason,
              error: errorMsg,
              raw: openAiJson ?? parsedAnthropic ?? bodyText,
            },
            error: errorMsg || (result.status >= 400 ? `HTTP ${result.status}` : undefined),
          });
        }
        return;
      }

      /* ── POST /v1/messages（默认 Anthropic 原生透传）── */
      const result = await adapter.messages(parsed, ac.signal, ctx, inboundHeaders);

      /* 流式 SSE 透传 */
      if (result.stream) {
        res.writeHead(result.status, {
          'content-type': result.contentType || 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });

        const resChunks: Buffer[] = [];
        let resBytes = 0;
        let firstByteAt: number | null = null;
        let streamError: string | undefined;

        const reader = result.stream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (firstByteAt === null) firstByteAt = Date.now();
            if (value && value.byteLength > 0) {
              const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
              if (resBytes < MAX_CAPTURE_BYTES) {
                resChunks.push(buf);
                resBytes += buf.length;
              }
              if (!res.destroyed && !res.writableEnded) {
                res.write(buf);
              }
            }
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            streamError = err instanceof Error ? err.message : String(err);
            log(`[流错误] ${streamError}`);
            if (!res.destroyed && !res.writableEnded) {
              res.write(`event: error\ndata: ${JSON.stringify(toAnthropicErrorBody(502, streamError))}\n\n`);
            }
          }
        } finally {
          reader.releaseLock();
          if (!res.writableEnded) res.end();
        }

        if (requests) {
          const resBodyStr = Buffer.concat(resChunks).toString('utf8');
          const summary = summarizeAnthropicSse(resBodyStr);
          const recorded = pool?.getRequestUsage(reqId);
          const usage = formatUsageForRecord(recorded ?? summary.fallbackUsage);
          const accountUsed = pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null;

          requests.add({
            id: reqId,
            timestamp: startTime,
            method,
            path,
            clientIp,
            keyId,
            keyName,
            keyMasked,
            model: modelName,
            stream: true,
            status: result.status,
            durationMs: Date.now() - startTime,
            firstByteMs: firstByteAt === null ? null : firstByteAt - startTime,
            transit: pool?.getRequestTransit(reqId) ?? null,
            account: accountUsed,
            input: inputRecord,
            output: {
              text: summary.text || undefined,
              toolCalls: summary.toolCalls.length > 0 ? summary.toolCalls : undefined,
              usage,
              finish_reason: summary.finishReason,
              error: streamError,
            },
            error: streamError,
          });
        }
        return;
      }

      /* 非流式 JSON 响应 */
      const bodyText = result.bodyText ?? '';
      const firstByteAt = Date.now();
      res.writeHead(result.status, {
        'content-type': result.contentType || 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(bodyText),
      });
      res.end(bodyText);

      if (requests) {
        let parsedRawJson: unknown;
        let responseText = '';
        let toolCalls: unknown[] = [];
        let finishReason: string | undefined;
        let errorMsg: string | undefined;
        try {
          const json = JSON.parse(bodyText) as Record<string, unknown>;
          parsedRawJson = json;
          const extracted = extractAnthropicMessageText(json);
          responseText = extracted.text;
          toolCalls = extracted.toolCalls;
          finishReason = extracted.finishReason;
          if (json.error && typeof json.error === 'object') {
            const errObj = json.error as { message?: unknown };
            errorMsg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(json.error);
          }
        } catch {
          if (result.status >= 400) errorMsg = bodyText.slice(0, 500);
        }

        const recorded = pool?.getRequestUsage(reqId);
        const usage = formatUsageForRecord(
          recorded ?? (parsedRawJson ? parseAnthropicUsage((parsedRawJson as { usage?: unknown }).usage) : null),
        );
        const accountUsed = pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null;

        requests.add({
          id: reqId,
          timestamp: startTime,
          method,
          path,
          clientIp,
          keyId,
          keyName,
          keyMasked,
          model: modelName,
          stream: false,
          status: result.status,
          durationMs: Date.now() - startTime,
          firstByteMs: firstByteAt - startTime,
          transit: pool?.getRequestTransit(reqId) ?? null,
          account: accountUsed,
          input: inputRecord,
          output: {
            text: responseText || undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            usage,
            finish_reason: finishReason,
            error: errorMsg,
            raw: parsedRawJson,
          },
          error: errorMsg || (result.status >= 400 ? `HTTP ${result.status}` : undefined),
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status =
        ac.signal.aborted
          ? 499
          : err instanceof UpstreamError && err.status
            ? err.status
            : err instanceof CredentialError
              ? 502
              : 502;
      const rawBody = err instanceof UpstreamError ? err.rawBody : undefined;
      /* 上游 request id 单独存一个字段 —— 排查问题时凭它向上游追查那一次请求。 */
      const upstreamRequestId = err instanceof UpstreamError ? err.requestId : undefined;

      if (!ac.signal.aborted) {
        log(`[反代错误] ${message}`);
      }

      requests?.add({
        id: reqId,
        timestamp: startTime,
        method,
        path,
        clientIp,
        keyId,
        keyName,
        keyMasked,
        model: modelName,
        stream: wantsStream,
        status,
        durationMs: Date.now() - startTime,
        transit: pool?.getRequestTransit(reqId) ?? null,
        upstreamRequestId: upstreamRequestId ?? null,
        account: pool?.getRequestAccount(reqId) ?? pool?.getLastUsedAccount() ?? null,
        input: inputRecord,
        error: ac.signal.aborted ? '客户端提前断开连接' : message,
      });

      if (!ac.signal.aborted) {
        if (!res.headersSent) {
          sendProtocolError(res, isChatCompletions, status, message, rawBody);
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    } finally {
      res.off('close', onResClose);
    }
  };
}

export interface ProxyServerOptions {
  host: string;
  port: number;
  adapter: MmcodeAdapter;
  keys: KeyRegistry;
  pool?: AccountPool;
  requests?: RequestStore;
  log?: (line: string) => void;
  verbose?: boolean;
}

export interface ProxyServerHandle {
  port: number;
  close(): Promise<void>;
}

/**
 * 启动一个**独立的**反代服务（`mmcode serve` 用）。
 *
 * 与 `mmcode web` 共用同一套 `createProxyHandler`（无内部环回）。
 */
export async function startProxyServer(opts: ProxyServerOptions): Promise<ProxyServerHandle> {
  const log = opts.log ?? ((line: string) => process.stdout.write(line + '\n'));
  const handler = createProxyHandler({
    adapter: opts.adapter,
    keys: opts.keys,
    pool: opts.pool,
    requests: opts.requests,
    log,
    verbose: opts.verbose,
  });

  const server = createServer((req, res) => {
    void handler(req, res).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      log(`[错误] ${message}`);
      if (!res.headersSent) {
        sendAnthropicError(res, 502, message);
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => resolvePromise());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    port,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        setTimeout(() => done(), 3000).unref?.();
      }),
  };
}
