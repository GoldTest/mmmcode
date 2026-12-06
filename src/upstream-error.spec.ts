import { describe, expect, it } from 'vitest';
import {
  describeUpstreamError,
  extractRequestIdFromBody,
  extractRequestIdFromHeaders,
  inspectUpstreamResponse,
} from './upstream-error.js';

/**
 * 上游错误体解析的回归测试。
 *
 * 背景：过去各处用 `text.slice(0, 120)` 硬截断错误摘要，而这个错误体
 * 正好有 120 多字符 —— 截断点**刚好落在 request_id 中间**，于是所有账号
 * 的错误摘要都显示成半截的同一个前缀，看起来「所有 Request ID 都一样」。
 * 这组测试锁住「request_id 完整、失败原因可读」这两个性质。
 */

/** 真实上游返回的错误体（402 余额不足）。 */
const BALANCE_ERROR = JSON.stringify({
  type: 'error',
  error: { type: 'insufficient_balance_error', message: 'insufficient balance (1008)' },
  request_id: '0764624ba3b793a61422da88db9aeb6d',
});

describe('extractRequestIdFromBody', () => {
  it('从标准错误体里取出完整的 request_id（不被截断）', () => {
    expect(extractRequestIdFromBody(BALANCE_ERROR)).toBe('0764624ba3b793a61422da88db9aeb6d');
  });

  it('request_id 出现在 error 子对象下也能取到', () => {
    const body = JSON.stringify({ type: 'error', error: { request_id: 'abc123def456' } });
    expect(extractRequestIdFromBody(body)).toBe('abc123def456');
  });

  it('响应体不是合法 JSON 时退回正则兜底', () => {
    expect(extractRequestIdFromBody('upstream down, request_id: "deadbeefcafe"')).toBe('deadbeefcafe');
  });

  it('响应体被截断成半截 JSON 时，仍能取出已有的那部分 id', () => {
    const truncated = BALANCE_ERROR.slice(0, 120);
    expect(extractRequestIdFromBody(truncated)).toBe('0764');
  });

  it('没有 request_id 时返回 undefined', () => {
    expect(extractRequestIdFromBody('{"type":"error"}')).toBeUndefined();
    expect(extractRequestIdFromBody('')).toBeUndefined();
    expect(extractRequestIdFromBody(undefined)).toBeUndefined();
  });
});

describe('extractRequestIdFromHeaders', () => {
  it('优先取 x-request-id', () => {
    const h = new Headers({ 'x-request-id': 'f411ea7d8494ea26bdc8ef44d432e6dc' });
    expect(extractRequestIdFromHeaders(h)).toBe('f411ea7d8494ea26bdc8ef44d432e6dc');
  });

  it('没有该头时返回 undefined', () => {
    expect(extractRequestIdFromHeaders(new Headers({ 'content-type': 'application/json' }))).toBeUndefined();
    expect(extractRequestIdFromHeaders(null)).toBeUndefined();
  });
});

describe('describeUpstreamError', () => {
  it('失败原因可读：类型与描述都完整保留', () => {
    const info = describeUpstreamError(BALANCE_ERROR);
    expect(info.type).toBe('insufficient_balance_error');
    expect(info.message).toBe('insufficient balance (1008)');
    expect(info.summary).toContain('insufficient_balance_error');
    expect(info.summary).toContain('insufficient balance (1008)');
  });

  it('request_id 完整出现在摘要里 —— 这是修复的核心', () => {
    const info = describeUpstreamError(BALANCE_ERROR);
    expect(info.requestId).toBe('0764624ba3b793a61422da88db9aeb6d');
    expect(info.summary).toContain('0764624ba3b793a61422da88db9aeb6d');
    /* 旧实现下这里会是 '0764' —— 半截。 */
    expect(info.summary).not.toContain('request_id=0764 ');
  });

  it('响应体里的 id 优先于响应头的 id', () => {
    const info = describeUpstreamError(BALANCE_ERROR, 'header-id-value');
    expect(info.requestId).toBe('0764624ba3b793a61422da88db9aeb6d');
  });

  it('没有响应体时退回用响应头的 id', () => {
    const info = describeUpstreamError('', 'header-id-value');
    expect(info.requestId).toBe('header-id-value');
    expect(info.summary).toContain('header-id-value');
  });

  it('非结构化错误体也保留内容，并标明已截断', () => {
    const long = 'x'.repeat(500);
    const info = describeUpstreamError(long);
    expect(info.summary).toContain('已截断');
    expect(info.summary).toContain('500 字符');
  });

  it('空响应体不会产生空摘要', () => {
    const info = describeUpstreamError('');
    expect(info.summary).toBe('');
    expect(info.requestId).toBeUndefined();
  });
});

describe('inspectUpstreamResponse', () => {
  it('同时从响应头与响应体提取', () => {
    const res = new Response(BALANCE_ERROR, { status: 402 });
    const info = inspectUpstreamResponse(res, BALANCE_ERROR);
    expect(info.requestId).toBe('0764624ba3b793a61422da88db9aeb6d');
    expect(info.type).toBe('insufficient_balance_error');
  });
});
