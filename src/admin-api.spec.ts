import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { createAdminApi, SESSION_COOKIE } from './admin-api.js';
import { AccountStore, accountDir } from './accounts.js';
import { AccountPool } from './pool.js';
import { KeyRegistry } from './keys.js';
import { SessionStore, ensureAdminKey } from './admin.js';
import { RequestStore } from './requests.js';
import { SchedulerService } from './scheduler.js';
import { prevDateKey, zonedDateKey } from './checkin-window.js';
import { InsightsLedger } from './insights.js';
import type { Adapter } from 'waygate-core';

let root = '';
const origHome = process.env.MMCODE_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mmcode-api-test-'));
  process.env.MMCODE_HOME = root;
});

afterEach(() => {
  if (origHome === undefined) delete process.env.MMCODE_HOME;
  else process.env.MMCODE_HOME = origHome;
  rmSync(root, { recursive: true, force: true });
});

describe('Admin API: 新增功能路由测试', () => {
  async function setupServer() {
    const keyFile = ensureAdminKey();
    const adminKey = keyFile.key;
    const store = new AccountStore({ filePath: join(root, 'accounts.json') });
    const pool = new AccountPool(store);
    const keys = new KeyRegistry({ filePath: join(root, 'keys.json') });
    const sessions = new SessionStore();
    const requests = new RequestStore(join(root, 'requests.json'));
    const scheduler = new SchedulerService(pool, { configPath: join(root, 'scheduler.json') });
    const insights = new InsightsLedger({ filePath: join(root, 'insights.json') });

    const adapter: Adapter = {
      command: 'mmcode',
      displayName: 'MiniMax Code',
      defaultPort: 8788,
      upstreamLabel: 'test-upstream',
      loginHint: 'login',
      async credentialStatus() {
        return { ok: true, detail: 'ok' };
      },
      async login() {},
      async listModels() {
        return [{ id: 'MiniMax-M3', displayName: 'MiniMax M3' }];
      },
      async chat() {
        return { status: 200, stream: new ReadableStream() };
      },
    };

    const handler = createAdminApi({
      pool,
      sessions,
      adapter,
      keys,
      apiKey: 'sk-test',
      version: '0.5.2',
      log: () => {},
      proxyStatus: () => ({ port: 8789, upstream: 'test', accounts: 0, available: 0 }),
      requests,
      scheduler,
      insights,
    });

    const server = createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port as number;

    const req = async (path: string, options: { method?: string; body?: any; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = {
        'x-admin-key': adminKey,
        ...(options.headers || {}),
      };
      if (options.body) headers['content-type'] = 'application/json';

      return new Promise<{ status: number; body: any; headers: any }>((resolve, reject) => {
        const clientReq = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path,
            method: options.method ?? 'GET',
            headers,
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
              try {
                resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null, headers: res.headers });
              } catch {
                resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers });
              }
            });
          },
        );
        clientReq.on('error', reject);
        if (options.body) clientReq.write(JSON.stringify(options.body));
        clientReq.end();
      });
    };

    return {
      adminKey,
      requests,
      scheduler,
      pool,
      insights,
      req,
      close: () => new Promise<void>((done) => server.close(() => done())),
    };
  }

  it('GET /admin/api/requests 列出请求并支持过滤', async () => {
    const ctx = await setupServer();
    try {
      ctx.requests.add({
        id: 'req-1',
        timestamp: Date.now(),
        method: 'POST',
        path: '/v1/messages',
        stream: false,
        status: 200,
        durationMs: 80,
      });

      const res = await ctx.req('/admin/api/requests');
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.items[0].id).toBe('req-1');

      const detail = await ctx.req('/admin/api/requests/req-1');
      expect(detail.status).toBe(200);
      expect(detail.body.request.id).toBe('req-1');

      const del = await ctx.req('/admin/api/requests', { method: 'DELETE' });
      expect(del.status).toBe(200);
      expect(ctx.requests.list().total).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('GET /admin/api/requests 支持按来源筛选（反代 / 测活 / 预热）', async () => {
    const ctx = await setupServer();
    try {
      ctx.requests.add({
        id: 'req-proxy',
        timestamp: Date.now(),
        method: 'POST',
        path: '/v1/messages',
        source: 'proxy',
        stream: false,
        status: 200,
        durationMs: 80,
      });
      ctx.requests.add({
        id: 'req-probe',
        timestamp: Date.now(),
        method: 'POST',
        path: '/v1/messages',
        source: 'probe',
        stream: true,
        status: 200,
        durationMs: 120,
      });

      const all = await ctx.req('/admin/api/requests');
      expect(all.body.total).toBe(2);

      const probeOnly = await ctx.req('/admin/api/requests?source=probe');
      expect(probeOnly.body.total).toBe(1);
      expect(probeOnly.body.items[0].id).toBe('req-probe');

      const proxyOnly = await ctx.req('/admin/api/requests?source=proxy');
      expect(proxyOnly.body.total).toBe(1);
      expect(proxyOnly.body.items[0].id).toBe('req-proxy');
    } finally {
      await ctx.close();
    }
  });

  it('GET & POST /admin/api/requests-config 更新缓存上限与保留时长', async () => {
    const ctx = await setupServer();
    try {
      const stats = await ctx.req('/admin/api/requests-stats');
      expect(stats.status).toBe(200);
      expect(stats.body.config.maxItems).toBeGreaterThan(0);

      const update = await ctx.req('/admin/api/requests-config', {
        method: 'POST',
        body: { maxItems: 50, retentionMs: 3600000 },
      });
      expect(update.status).toBe(200);
      expect(update.body.config.maxItems).toBe(50);
      expect(update.body.config.retentionMs).toBe(3600000);
    } finally {
      await ctx.close();
    }
  });

  it('GET & POST /admin/api/scheduler/config 调度器状态与设置', async () => {
    const ctx = await setupServer();
    try {
      const status = await ctx.req('/admin/api/scheduler');
      expect(status.status).toBe(200);
      expect(status.body.autoCheckin.enabled).toBe(true);
      /* 国内 / 海外两套独立计划，各带自己的时区与随机窗口。 */
      expect(status.body.autoCheckin.regions.cn.time).toBe('08:00');
      expect(status.body.autoCheckin.regions.cn.timezone).toBe('Asia/Shanghai');
      expect(status.body.autoCheckin.regions.global.timezone).toBe('America/New_York');

      const update = await ctx.req('/admin/api/scheduler/config', {
        method: 'POST',
        body: {
          autoCheckin: {
            enabled: false,
            cn: { time: '10:00', jitterMinutes: 30, timezone: 'Asia/Shanghai' },
            global: { time: '22:00', jitterMinutes: 15, timezone: 'UTC' },
          },
        },
      });
      expect(update.status).toBe(200);
      expect(update.body.config.autoCheckin.enabled).toBe(false);
      expect(update.body.config.autoCheckin.cn.time).toBe('10:00');
      expect(update.body.config.autoCheckin.cn.jitterMinutes).toBe(30);
      expect(update.body.config.autoCheckin.global.time).toBe('22:00');
      expect(update.body.config.autoCheckin.global.jitterMinutes).toBe(15);

      /* 旧形态（一个时间两区共用）依然接受 —— 老脚本不必改。 */
      const legacy = await ctx.req('/admin/api/scheduler/config', {
        method: 'POST',
        body: { autoCheckin: { time: '07:15' } },
      });
      expect(legacy.status).toBe(200);
      expect(legacy.body.config.autoCheckin.cn.time).toBe('07:15');
      expect(legacy.body.config.autoCheckin.global.time).toBe('07:15');
    } finally {
      await ctx.close();
    }
  });

  it('POST /admin/api/scheduler/config 拒绝写坏的签到时间与时区', async () => {
    const ctx = await setupServer();
    try {
      const badTime = await ctx.req('/admin/api/scheduler/config', {
        method: 'POST',
        body: { autoCheckin: { cn: { time: '25:00' } } },
      });
      expect(badTime.status).toBe(400);
      expect(String(badTime.body.error)).toMatch(/时间格式/);

      const badTz = await ctx.req('/admin/api/scheduler/config', {
        method: 'POST',
        body: { autoCheckin: { global: { timezone: 'Not/AZone' } } },
      });
      expect(badTz.status).toBe(400);
      expect(String(badTz.body.error)).toMatch(/时区/);

      const badJitter = await ctx.req('/admin/api/scheduler/config', {
        method: 'POST',
        body: { autoCheckin: { cn: { jitterMinutes: 9999 } } },
      });
      expect(badJitter.status).toBe(400);
      expect(String(badJitter.body.error)).toMatch(/随机窗口/);
    } finally {
      await ctx.close();
    }
  });

  it('POST /admin/api/proxy/reset-cooldown 重置冷却与 GET /admin/api/proxy/models 查询模型', async () => {
    const ctx = await setupServer();
    try {
      const reset = await ctx.req('/admin/api/proxy/reset-cooldown', {
        method: 'POST',
        body: {},
      });
      expect(reset.status).toBe(200);
      expect(reset.body.ok).toBe(true);

      const models = await ctx.req('/admin/api/proxy/models');
      expect(models.status).toBe(200);
      expect(models.body.models.length).toBe(1);
      expect(models.body.models[0].id).toBe('MiniMax-M3');
      /* 适配器没有 modelCatalog 钩子时只能回落 —— 必须如实标出来，
         不能让管理页显示成「已从上游同步刷新」。 */
      expect(models.body.source).toBe('builtin');
    } finally {
      await ctx.close();
    }
  });

  it('★ GET & POST /admin/api/config：调度模式与额度阈值', async () => {
    const ctx = await setupServer();
    try {
      const before = await ctx.req('/admin/api/config');
      expect(before.status).toBe(200);
      expect(before.body.mode).toBe('max-cache');
      expect(before.body.creditsThreshold).toBe(100);

      const updated = await ctx.req('/admin/api/config', {
        method: 'POST',
        body: { mode: 'balanced', creditsThreshold: 250 },
      });
      expect(updated.status).toBe(200);
      expect(updated.body.mode).toBe('balanced');
      expect(updated.body.creditsThreshold).toBe(250);

      const after = await ctx.req('/admin/api/config');
      expect(after.body.mode).toBe('balanced');
      expect(after.body.creditsThreshold).toBe(250);
    } finally {
      await ctx.close();
    }
  });

  it('★ PATCH /admin/api/accounts/:name 改优先级与冻结', async () => {
    const ctx = await setupServer();
    try {
      await ctx.req('/admin/api/accounts', { method: 'POST', body: { name: 'a1', region: 'cn' } });

      const patched = await ctx.req('/admin/api/accounts/a1', {
        method: 'PATCH',
        body: { priority: 3 },
      });
      expect(patched.status).toBe(200);
      expect(patched.body.account.priority).toBe(3);

      const frozen = await ctx.req('/admin/api/accounts/a1', {
        method: 'PATCH',
        body: { frozen: true, frozenReason: '手动冻结' },
      });
      expect(frozen.body.account.frozen).toBe(true);

      const thawed = await ctx.req('/admin/api/accounts/a1', {
        method: 'PATCH',
        body: { frozen: false },
      });
      expect(thawed.body.account.frozen).toBe(false);

      /* 停用/启用自动签到 */
      const checkinDisabled = await ctx.req('/admin/api/accounts/a1', {
        method: 'PATCH',
        body: { checkinEnabled: false },
      });
      expect(checkinDisabled.status).toBe(200);
      expect(checkinDisabled.body.account.checkinEnabled).toBe(false);

      const accounts = await ctx.req('/admin/api/accounts');
      const a1 = accounts.body.accounts.find((a: any) => a.name === 'a1');
      expect(a1.checkinEnabled).toBe(false);
      expect('lastReward' in a1).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('★ GET /admin/api/accounts 下发每个账号的新会话分配概率', async () => {
    const ctx = await setupServer();
    try {
      /* 两个同优先级账号，剩余积分 4000 / 10000 —— 分配概率应为 2/7 与 5/7。 */
      for (const name of ['p_poor', 'p_rich']) {
        const dir = accountDir(name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'credential.json'),
          JSON.stringify({
            accessToken: `mmoat_${name}`,
            refreshToken: `mmort_${name}`,
            expiresAt: Date.now() + 3_600_000,
            region: 'cn',
          }),
        );
      }
      const store = ctx.pool.getAccountStore();
      store.upsert('p_poor');
      store.upsert('p_rich');
      store.update('p_poor', {
        lastCredits: { at: Date.now(), granted: 4000, remaining: 4000, consumed: 0, nextExpireAt: null },
      });
      store.update('p_rich', {
        lastCredits: { at: Date.now(), granted: 10000, remaining: 10000, consumed: 0, nextExpireAt: null },
      });

      const res = await ctx.req('/admin/api/accounts');
      expect(res.status).toBe(200);
      const poor = res.body.accounts.find((a: any) => a.name === 'p_poor');
      const rich = res.body.accounts.find((a: any) => a.name === 'p_rich');
      expect(poor.loggedIn).toBe(true);
      expect(poor.probability).toBeCloseTo(4000 / 14000, 10);
      expect(rich.probability).toBeCloseTo(10000 / 14000, 10);
      /* 概率只对「新会话」生效，绝不能回显任何令牌。 */
      expect(JSON.stringify(res.body)).not.toContain('mmoat_');
    } finally {
      await ctx.close();
    }
  });

  it('★ POST /admin/api/accounts/reorder 调整账号展示顺序', async () => {
    const ctx = await setupServer();
    try {
      await ctx.req('/admin/api/accounts', { method: 'POST', body: { name: 'a1', region: 'cn' } });
      await ctx.req('/admin/api/accounts', { method: 'POST', body: { name: 'a2', region: 'cn' } });
      await ctx.req('/admin/api/accounts', { method: 'POST', body: { name: 'a3', region: 'cn' } });

      const res = await ctx.req('/admin/api/accounts/reorder', {
        method: 'POST',
        body: { order: ['a3', 'a1', 'a2'] },
      });
      expect(res.status).toBe(200);
      expect(res.body.accounts.map((a: any) => a.name)).toEqual(['a3', 'a1', 'a2']);

      /* 列表接口也要按新顺序返回。 */
      const list = await ctx.req('/admin/api/accounts');
      expect(list.body.accounts.map((a: any) => a.name)).toEqual(['a3', 'a1', 'a2']);
    } finally {
      await ctx.close();
    }
  });

  it('★ GET /admin/api/insights 给出各账号 token 用量', async () => {
    const ctx = await setupServer();
    try {
      ctx.insights.record({
        account: 'a1',
        model: 'MiniMax-M3',
        promptTokens: 100,
        completionTokens: 20,
        cachedTokens: 30,
      });

      const res = await ctx.req('/admin/api/insights');
      expect(res.status).toBe(200);
      expect(res.body.accounts.length).toBe(1);
      expect(res.body.accounts[0].name).toBe('a1');
      expect(res.body.accounts[0].totalTokens).toBe(120);
      expect(res.body.totals.requests).toBe(1);

      const reset = await ctx.req('/admin/api/insights/reset', { method: 'POST', body: {} });
      expect(reset.status).toBe(200);
      const after = await ctx.req('/admin/api/insights');
      expect(after.body.accounts.length).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('★ POST /admin/api/requests/undo 撤销清空请求日志', async () => {
    const ctx = await setupServer();
    try {
      ctx.requests.add({
        id: 'req-undo-1',
        timestamp: Date.now(),
        method: 'POST',
        path: '/v1/messages',
        stream: false,
        status: 200,
        durationMs: 80,
      });

      const del = await ctx.req('/admin/api/requests', { method: 'DELETE' });
      expect(del.status).toBe(200);
      expect(del.body.undoable).toBe(true);
      expect(ctx.requests.list().total).toBe(0);

      const undo = await ctx.req('/admin/api/requests/undo', { method: 'POST' });
      expect(undo.status).toBe(200);
      expect(undo.body.ok).toBe(true);
      expect(ctx.requests.list().total).toBe(1);

      /* 撤销只能用一次 —— 再撤应该干净地失败，而不是把数据清空。 */
      const again = await ctx.req('/admin/api/requests/undo', { method: 'POST' });
      expect(again.body.ok).toBe(false);
      expect(ctx.requests.list().total).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it('★ POST /admin/api/insights/undo 撤销清空统计', async () => {
    const ctx = await setupServer();
    try {
      ctx.insights.record({ account: 'a1', promptTokens: 100, completionTokens: 20, cachedTokens: 0 });

      const reset = await ctx.req('/admin/api/insights/reset', { method: 'POST', body: {} });
      expect(reset.status).toBe(200);
      expect(reset.body.undoable).toBe(true);

      const undo = await ctx.req('/admin/api/insights/undo', { method: 'POST' });
      expect(undo.status).toBe(200);
      expect(undo.body.ok).toBe(true);

      const after = await ctx.req('/admin/api/insights');
      expect(after.body.accounts.length).toBe(1);
      expect(after.body.accounts[0].totalTokens).toBe(120);
    } finally {
      await ctx.close();
    }
  });

  it('POST /admin/api/credits/refresh 刷新余额（未登录账号标记失败但不影响整体）', async () => {
    const ctx = await setupServer();
    try {
      await ctx.req('/admin/api/accounts', { method: 'POST', body: { name: 'a1', region: 'cn' } });
      const res = await ctx.req('/admin/api/credits/refresh', { method: 'POST', body: {} });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.results.length).toBe(1);
      expect(res.body.results[0].account).toBe('a1');
      /* 没登录 → 取不到余额 → 标记失败（而不是抛错中断整个刷新）。 */
      expect(res.body.results[0].ok).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  it('POST /admin/api/session 登录下发 3 天有效期 Cookie，且带 Cookie 访问自动刷新', async () => {
    const ctx = await setupServer();
    try {
      const login = await ctx.req('/admin/api/session', {
        method: 'POST',
        body: { adminKey: ctx.adminKey },
        headers: { 'x-admin-key': '' },
      });
      expect(login.status).toBe(200);
      const setCookie = login.headers['set-cookie'];
      expect(setCookie).toBeDefined();
      const cookieStr = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
      expect(cookieStr).toContain('Max-Age=259200'); // 3 天 = 259200 秒

      // 提取 cookie 值
      const match = cookieStr.match(/mmcode_session=([^;]+)/);
      expect(match).toBeTruthy();
      const cookieHeader = `mmcode_session=${match![1]}`;

      // 使用该 Cookie 发送 GET /admin/api/session
      const check = await ctx.req('/admin/api/session', {
        method: 'GET',
        headers: { 'x-admin-key': '', cookie: cookieHeader },
      });
      expect(check.status).toBe(200);
      expect(check.body.authenticated).toBe(true);
      // 确认响应中刷新了 Cookie
      const refreshCookie = check.headers['set-cookie'];
      expect(refreshCookie).toBeDefined();
      const refreshCookieStr = Array.isArray(refreshCookie) ? refreshCookie[0] : String(refreshCookie);
      expect(refreshCookieStr).toContain('Max-Age=259200');
    } finally {
      await ctx.close();
    }
  });

  it('POST /admin/api/proxy/test 优先走 adapter.messages 并提取 Anthropic 文本', async () => {
    const keyFile = ensureAdminKey();
    const store = new AccountStore({ filePath: join(root, 'accounts-m.json') });
    const pool = new AccountPool(store);
    const keys = new KeyRegistry({ filePath: join(root, 'keys-m.json') });
    const sessions = new SessionStore();

    const adapter = {
      command: 'mmcode',
      displayName: 'MiniMax Code',
      defaultPort: 8788,
      upstreamLabel: 'test-upstream',
      loginHint: 'login',
      async credentialStatus() {
        return { ok: true, detail: 'ok' };
      },
      async login() {},
      async listModels() {
        return [{ id: 'MiniMax-M3', displayName: 'MiniMax M3' }];
      },
      /* 带来源的清单钩子 —— 管理页靠它区分「上游真拉」与「内置回落」。 */
      async modelCatalog() {
        return {
          source: 'upstream' as const,
          models: [
            { id: 'MiniMax-M3', displayName: 'MiniMax M3', source: 'upstream' as const },
            { id: 'MiniMax-M4', displayName: 'MiniMax M4', source: 'builtin' as const },
          ],
        };
      },
      async chat() {
        throw new Error('should not call chat when messages exists');
      },
      async messages() {
        return {
          status: 200,
          contentType: 'application/json',
          bodyText: JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'MiniMax-M3',
            content: [{ type: 'text', text: 'Anthropic 原生测试回复' }],
            stop_reason: 'end_turn',
          }),
        };
      },
      async countTokens() {
        return { status: 200, contentType: 'application/json', bodyText: '{"input_tokens":10}' };
      },
    };

    const handler = createAdminApi({
      pool,
      sessions,
      adapter,
      keys,
      apiKey: 'sk-test',
      version: '0.5.4',
      log: () => {},
      proxyStatus: () => ({ port: 8789, upstream: 'test', accounts: 0, available: 0 }),
    });

    const server = createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port as number;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/admin/api/proxy/test`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-admin-key': keyFile.key,
        },
        body: JSON.stringify({ model: 'MiniMax-M3', prompt: '你好' }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { ok: boolean; response: string };
      expect(data.ok).toBe(true);
      expect(data.response).toBe('Anthropic 原生测试回复');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it('GET /admin/api/proxy/models 带来源标记（upstream/builtin 一律如实返回）', async () => {
    const keyFile = ensureAdminKey();
    const store = new AccountStore({ filePath: join(root, 'accounts-models.json') });
    const pool = new AccountPool(store);
    const keys = new KeyRegistry({ filePath: join(root, 'keys-models.json') });
    const sessions = new SessionStore();

    const adapter = {
      command: 'mmcode',
      displayName: 'MiniMax Code',
      defaultPort: 8788,
      upstreamLabel: 'test-upstream',
      loginHint: 'login',
      async credentialStatus() {
        return { ok: true, detail: 'ok' };
      },
      async login() {},
      async listModels() {
        return [];
      },
      async modelCatalog() {
        return {
          source: 'upstream' as const,
          models: [
            { id: 'MiniMax-M3', displayName: 'MiniMax M3', source: 'upstream' as const },
            { id: 'MiniMax-M4', displayName: 'MiniMax M4', source: 'builtin' as const },
          ],
        };
      },
      async chat() {
        throw new Error('not used');
      },
    };

    const handler = createAdminApi({
      pool,
      sessions,
      adapter,
      keys,
      apiKey: 'sk-test',
      version: '0.5.4',
      log: () => {},
      proxyStatus: () => ({ port: 8789, upstream: 'test', accounts: 0, available: 0 }),
    });

    const server = createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port as number;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/admin/api/proxy/models`, {
        headers: { 'x-admin-key': keyFile.key },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        source: string;
        models: Array<{ id: string; source?: string; tag?: string }>;
      };
      /* 上游真拉 → source=upstream；上游没提到的型号仍标 builtin 补在后面 */
      expect(body.source).toBe('upstream');
      expect(body.models.map((m) => m.id)).toEqual(['MiniMax-M3', 'MiniMax-M4']);
      expect(body.models[0].source).toBe('upstream');
      expect(body.models[1].source).toBe('builtin');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it('GET /admin/api/accounts 返回包含 nextCheckinAt 字段', async () => {
    const ctx = await setupServer();
    try {
      const d = accountDir('acc_due');
      mkdirSync(d, { recursive: true });
      writeFileSync(
        join(d, 'credential.json'),
        JSON.stringify({
          accessToken: 'token_due',
          refreshToken: 'refresh_due',
          expiresAt: Date.now() + 3_600_000,
          region: 'cn',
        }),
      );
      ctx.pool.getAccountStore().upsert('acc_due', 'cn');

      const res = await ctx.req('/admin/api/accounts');
      expect(res.status).toBe(200);
      const acc = res.body.accounts.find((a: any) => a.name === 'acc_due');
      expect(acc).toBeDefined();
      expect(acc.nextCheckinAt).toBeTypeOf('number');
    } finally {
      await ctx.close();
    }
  });

  it('GET /admin/api/accounts 下发签到摘要（昨天签没签 / 积分 / 下次 / 异常）', async () => {
    const ctx = await setupServer();
    try {
      const d = accountDir('acc_sum');
      mkdirSync(d, { recursive: true });
      writeFileSync(
        join(d, 'credential.json'),
        JSON.stringify({
          accessToken: 'token_sum',
          refreshToken: 'refresh_sum',
          expiresAt: Date.now() + 3_600_000,
          region: 'cn',
        }),
      );
      const store = ctx.pool.getAccountStore();
      store.upsert('acc_sum', 'cn');
      /* 昨天签到成功、今天失败一次 —— 摘要要能同时表达这两件事。 */
      const yesterdayKey = prevDateKey(zonedDateKey(Date.now(), 'Asia/Shanghai'));
      store.update('acc_sum', {
        checkinDays: {
          [yesterdayKey]: {
            at: Date.now() - 86_400_000,
            outcome: 'claimed',
            signed: true,
            signedAt: Date.now() - 86_400_000,
            points: 42,
            streak: 2,
            message: '签到成功',
          },
          [zonedDateKey(Date.now(), 'Asia/Shanghai')]: {
            at: Date.now(),
            outcome: 'error',
            signed: false,
            signedAt: null,
            points: null,
            streak: null,
            message: '上游 5xx',
          },
        },
      });

      const res = await ctx.req('/admin/api/accounts');
      expect(res.status).toBe(200);
      const acc = res.body.accounts.find((a: any) => a.name === 'acc_sum');
      expect(acc).toBeDefined();
      const s = acc.checkinSummary;
      expect(s).toBeTruthy();
      expect(s.yesterdayKey).toBe(yesterdayKey);
      expect(s.yesterday.signed).toBe(true);
      expect(s.yesterday.points).toBe(42);
      expect(s.today.signed).toBe(false);
      /* 上次异常必须能被前端读到。 */
      expect(s.lastError.outcome).toBe('error');
      expect(s.lastError.message).toBe('上游 5xx');
      /* 台账本身也下发（近 7 天小格子要用）。 */
      expect(Object.keys(acc.checkinDays).length).toBe(2);
    } finally {
      await ctx.close();
    }
  });

  it('POST 单账号签到会写进台账（手动与后台自动同一套口径）', async () => {
    const ctx = await setupServer();
    try {
      const d = accountDir('acc_manual');
      mkdirSync(d, { recursive: true });
      writeFileSync(
        join(d, 'credential.json'),
        JSON.stringify({
          accessToken: 'token_manual',
          refreshToken: 'refresh_manual',
          expiresAt: Date.now() + 3_600_000,
          region: 'cn',
        }),
      );
      ctx.pool.getAccountStore().upsert('acc_manual', 'cn');

      const { MinimaxActivity } = await import('./activity.js');
      const spy = vi.spyOn(MinimaxActivity.prototype, 'checkin').mockResolvedValue({
        outcome: 'claimed',
        points: 66,
        streak: 3,
        message: '签到成功',
      });

      const res = await ctx.req('/admin/api/accounts/acc_manual/checkin', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);

      /* 手动签到必须与后台自动签到一样进台账 —— 否则页面会误报「昨天没签」。 */
      const list = await ctx.req('/admin/api/accounts');
      const acc = list.body.accounts.find((a: any) => a.name === 'acc_manual');
      const todayKey = zonedDateKey(Date.now(), 'Asia/Shanghai');
      expect(acc.checkinDays[todayKey]?.signed).toBe(true);
      expect(acc.checkinDays[todayKey]?.points).toBe(66);
      expect(acc.checkinSummary.today?.signed).toBe(true);

      spy.mockRestore();
    } finally {
      await ctx.close();
    }
  });

  it('POST /admin/api/proxy/test 支持手动指定账号并记录到入站请求历史（含账号与中转信息）', async () => {
    const keyFile = ensureAdminKey();
    const store = new AccountStore({ filePath: join(root, 'accounts-test-select.json') });
    for (const name of ['acc1', 'acc2']) {
      const dir = accountDir(name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'credential.json'),
        JSON.stringify({
          accessToken: `mmoat_${name}`,
          refreshToken: `mmort_${name}`,
          expiresAt: Date.now() + 3_600_000,
          region: 'cn',
        }),
      );
      store.upsert(name, 'cn');
    }
    const pool = new AccountPool(store);
    const keys = new KeyRegistry({ filePath: join(root, 'keys-test-select.json') });
    const sessions = new SessionStore();
    const requests = new RequestStore(join(root, 'requests-test-select.json'));

    const { createMmcodeAdapter } = await import('./adapter.js');
    const adapter = createMmcodeAdapter({ pool, log: () => {} });

    const seenTokens: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const href = String(url);
        if (!href.includes('minimax')) {
          return realFetch(url as never, init);
        }
        const h = (init?.headers ?? {}) as Record<string, string>;
        seenTokens.push(h.authorization || '');
        return new Response(
          JSON.stringify({
            id: 'msg_test_1',
            type: 'message',
            role: 'assistant',
            model: 'MiniMax-M3',
            content: [{ type: 'text', text: '指定账号测试成功' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const handler = createAdminApi({
      pool,
      sessions,
      adapter,
      keys,
      apiKey: 'sk-test',
      version: '0.12.0',
      log: () => {},
      proxyStatus: () => ({ port: 8789, upstream: 'test', accounts: 2, available: 2 }),
      requests,
    });

    const server = createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port as number;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/admin/api/proxy/test`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-admin-key': keyFile.key,
        },
        body: JSON.stringify({ model: 'MiniMax-M3', prompt: '测一下 acc2', account: 'acc2' }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { ok: boolean; response: string; account: string };
      expect(data.ok).toBe(true);
      expect(data.response).toBe('指定账号测试成功');
      expect(data.account).toBe('acc2');
      expect(seenTokens).toEqual(['Bearer mmoat_acc2']);

      /* 必须能在入站请求历史里看到测试请求与命中账号，且不污染 session 绑定表 */
      expect(pool.sessionCounts()).toEqual({});
      const listRes = await fetch(`http://127.0.0.1:${port}/admin/api/requests?source=test`, {
        headers: { 'x-admin-key': keyFile.key },
      });
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as { total: number; items: any[] };
      expect(listData.total).toBe(1);
      const record = listData.items[0];
      expect(record.source).toBe('test');
      expect(record.account).toBe('acc2');
      expect(record.keyName).toBe('在线测试');
      expect(record.model).toBe('MiniMax-M3');
      expect(record.transit?.account).toBe('acc2');
      expect(record.output?.text).toBe('指定账号测试成功');
      expect(record.output?.usage?.prompt_tokens).toBe(12);

      /* 指定不存在的账号时返回 ok=false，同样写入请求历史 */
      const badRes = await fetch(`http://127.0.0.1:${port}/admin/api/proxy/test`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-admin-key': keyFile.key,
        },
        body: JSON.stringify({ model: 'MiniMax-M3', prompt: '测不存在的号', account: 'missing-acc' }),
      });
      expect(badRes.status).toBe(200);
      const badData = (await badRes.json()) as { ok: boolean; error: string; account: string };
      expect(badData.ok).toBe(false);
      expect(badData.account).toBe('missing-acc');
      expect(badData.error).toContain('missing-acc');

      const listAfterBad = requests.list({ source: 'test' });
      expect(listAfterBad.total).toBe(2);
      expect(listAfterBad.items[0].account).toBe('missing-acc');
      expect(listAfterBad.items[0].status).toBe(502);
    } finally {
      vi.unstubAllGlobals();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
