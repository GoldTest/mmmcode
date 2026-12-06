/**
 * 上游错误体的结构化解析。
 *
 * ## 为什么需要它
 * 上游（MiniMax 网关）的错误体形如：
 * ```json
 * { "type": "error",
 *   "error": { "type": "insufficient_balance_error", "message": "insufficient balance (1008)" },
 *   "request_id": "0764624ba3b793a61422da88db9aeb6d" }
 * ```
 * 其中 **request_id 是排查问题唯一的凭据** —— 拿它去找上游工单，能直接定位到那一次请求。
 *
 * 但过去各处都是直接 `text.slice(0, 120)` 硬截断。问题在于：这个错误体
 * 正好有 120 多个字符，截断点**刚好落在 request_id 中间**，于是所有账号的
 * 错误摘要都显示成 `"request_id":"0764` 这种半截值 —— 看起来"所有 Request ID
 * 都一样"，实际上是**每个都不同、但每个都被切断了**。
 *
 * 这里把这件事做对：
 *   · request_id 从响应头和响应体两个来源提取，**完整保留，永不截断**；
 *   · 错误摘要改为「按语义提取关键字段」，而不是「按字符数盲切」；
 *   · 真正超长的非结构化内容（纯文本错误页）才退化为带标记的截断。
 */

/** 从上游错误体里提取出的关键信息。 */
export interface UpstreamErrorInfo {
  /** 上游请求 ID —— 完整值，可直接用于向上游追查。 */
  requestId?: string;
  /** 上游错误类型，如 `insufficient_balance_error`。 */
  type?: string;
  /** 上游错误描述。 */
  message?: string;
  /** 面向人的摘要（已含 request_id，便于直接展示）。 */
  summary: string;
}

/** 单个错误摘要里各字段的展示长度上限。 */
const MAX_TYPE_CHARS = 120;
const MAX_MESSAGE_CHARS = 300;

/** 响应头里可能承载 request id 的名字（小写比较）。 */
const REQUEST_ID_HEADERS = ['x-request-id', 'request-id', 'x-requestid', 'x-trace-id'] as const;

/**
 * 从响应头里取 request id。
 *
 * 上游把 request id 放在**响应头**（`x-request-id`，32 位十六进制）和
 * **响应体**（`request_id`，32 位十六进制）两处各给了一份 —— 两者不是同一个值，
 * 头里的是网关侧 id，体里的是业务侧 id。两个都保留下来最有用。
 */
export function extractRequestIdFromHeaders(headers: Headers | undefined | null): string | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** 从已解析的 JSON 里递归找 request_id —— 上游把它放在顶层或 error 下都可能。 */
function findRequestIdInJson(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRequestIdInJson(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    const lower = key.toLowerCase();
    if ((lower === 'request_id' || lower === 'requestid') && typeof obj[key] === 'string') {
      const id = (obj[key] as string).trim();
      if (id) return id;
    }
  }
  for (const key of Object.keys(obj)) {
    const found = findRequestIdInJson(obj[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * 从错误响应体（字符串）里提取 request id。
 *
 * 先按 JSON 解析（拿到完整值），失败再退回正则 —— 应对上游偶发返回
 * 「JSON 被截断」或夹杂非 JSON 前缀的情况。
 */
export function extractRequestIdFromBody(text: string | undefined | null): string | undefined {
  if (!text) return undefined;
  try {
    const found = findRequestIdInJson(JSON.parse(text));
    if (found) return found;
  } catch {
    /* 不是合法 JSON —— 走正则兜底 */
  }
  const m = /"request[_]?id"\s*:\s*"([^"]*)"/i.exec(text);
  const mId = m?.[1]?.trim();
  if (mId) return mId;
  /* 形式二：半截 JSON —— 键名在，但值没被引号闭合（响应体被截断时就是这个形态）。
     此时只能取到已经出现的那一段字符。 */
  const m2 = /"request[_]?id"\s*:\s*"?([A-Za-z0-9_-]+)/i.exec(text);
  if (m2 && m2[1]) return m2[1];
  /* 形式三：非 JSON 文本 —— request_id: xxx / request_id=xxx */
  const m3 = /request[_]?id["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{4,})/i.exec(text);
  if (m3) return m3[1];
  return undefined;
}

/** 从错误体里提取语义化的错误类型与描述。 */
function extractTypeAndMessage(text: string): { type?: string; message?: string } {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : undefined;
    const type =
      errObj && typeof errObj.type === 'string'
        ? errObj.type
        : typeof parsed.type === 'string'
          ? parsed.type
          : undefined;
    const message =
      errObj && typeof errObj.message === 'string'
        ? errObj.message
        : typeof parsed.message === 'string'
          ? parsed.message
          : undefined;
    return { type, message };
  } catch {
    return {};
  }
}

/**
 * 把超长文本按字符截断，并留一个**明确**的截断标记。
 *
 * 为什么不用裸 `slice`：裸切会让人误以为原文就这么长。这里显式标出
 * 「已截断」和原始长度，避免误判。
 */
function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断，原文 ${text.length} 字符]`;
}

/**
 * 生成上游错误的结构化摘要。
 *
 * @param text       响应体原文（可能为空）
 * @param headerId   从响应头取到的 request id
 * @param bodyId     从响应体取到的 request id
 */
export function describeUpstreamError(
  text: string | undefined | null,
  headerId?: string,
  bodyId?: string,
): UpstreamErrorInfo {
  const raw = text ?? '';
  const { type, message } = raw ? extractTypeAndMessage(raw) : {};
  /* 没显式给 bodyId 时自己从响应体里找 —— 调用方大多只拿到了响应体原文，
     让这个函数自己解析，request_id 才不会漏。 */
  const requestId = bodyId ?? extractRequestIdFromBody(raw) ?? headerId;

  /* 摘要按「类型 + 描述 + request id」组装 —— 每个字段独立限长，
     所以 request_id 永远完整，不会再被前面的内容挤掉。 */
  const parts: string[] = [];
  if (type) parts.push(clipText(type, MAX_TYPE_CHARS));
  if (message) parts.push(clipText(message, MAX_MESSAGE_CHARS));
  if (!parts.length && raw.trim()) parts.push(clipText(raw.trim(), MAX_MESSAGE_CHARS));
  if (requestId) parts.push(`request_id=${requestId}`);

  return {
    requestId,
    type,
    message,
    summary: parts.join(' · '),
  };
}

/**
 * 一次性从「响应 + 响应体」提取 request id 与摘要。
 *
 * 这是给调用方最常用的入口。
 */
export function inspectUpstreamResponse(
  res: { headers?: Headers | null; status?: number } | undefined | null,
  bodyText: string | undefined | null,
): UpstreamErrorInfo {
  const headerId = extractRequestIdFromHeaders(res?.headers);
  const bodyId = extractRequestIdFromBody(bodyText);
  return describeUpstreamError(bodyText, headerId, bodyId);
}
