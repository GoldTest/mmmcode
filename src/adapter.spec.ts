/**
 * 模型清单测试（v0.3.5：改真拉取；v0.12.0：加来源标记 + whitelist 合并 + 退役模型过滤）。
 *
 * 守四件事：
 *   ① 真拉取 `/mavis/api/v1/models` 能解析上游形状（`providers[].config.models`）；
 *   ② `config.whitelist` 里「已允许但没给元数据」的型号也要进清单 —— 新型号先加 whitelist；
 *   ③ 已下线的型号（M2.7 系列）要被剔掉 —— 上游 whitelist 清理滞后于真实下线；
 *   ④ 任何失败形态（网络错 / 非 2xx / 结构与预期不符 / 空清单）都**回落内置清单**
 *      —— 清单是启动路径，绝不能因为上游抖动而让 `mmcode models` 空输出。
 *
 * 用假 fetch，不触碰真实上游。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MINIMAX_MODELS,
  MODELS_PATH,
  RETIRED_MODEL_IDS,
  mergeModelCatalog,
  pullMinimaxModels,
} from './adapter.js';

const BASE = 'https://agent.minimax.cn';

/**
 * 上游真实形状（2026-12-03 实测，已裁剪到我们读的字段）。
 *
 * 注意两处「不一致」都是真的：
 *   · `config.models` 只定义了 2 个型号，`whitelist` 却挂着 4 个（多出来的 M2.7 系列已下线）；
 *   · `whitelist` 里可以出现**还没写进 `config.models`** 的新型号（新型号常先进 whitelist）。
 */
const upstreamBody = {
  version: '1.0',
  ttlSeconds: 300,
  providers: [
    {
      providerId: 'minimax',
      config: {
        models: {
          'MiniMax-M3': { name: 'M3', reasoning: true, limit: { context: 512000, output: 128000 } },
          'MiniMax-M3.1-Flash': { name: 'M3.1-Flash', reasoning: true, limit: { context: 512000, output: 128000 } },
        },
        model_order: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
        whitelist: ['MiniMax-M2.7-highspeed', 'MiniMax-M2.7', 'MiniMax-M3', 'MiniMax-M3.1-Flash'],
      },
    },
  ],
};

function stubJson(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('pullMinimaxModels：真拉取', () => {
  it('★ 解析上游形状 → id + displayName（displayName 由 id 派生，两态显示一致）', async () => {
    stubJson(upstreamBody);
    const models = await pullMinimaxModels(BASE);
    expect(models).toEqual([
      { id: 'MiniMax-M3', displayName: 'MiniMax M3', source: 'upstream' },
      { id: 'MiniMax-M3.1-Flash', displayName: 'MiniMax M3.1 Flash', source: 'upstream' },
    ]);
  });

  it('★ 打的是 /mavis/api/v1/models（不是先前测错的 /llm/v1/models）', async () => {
    stubJson(upstreamBody);
    await pullMinimaxModels(BASE);
    const url = (vi.mocked(fetch).mock.calls[0]![0] as unknown) as string;
    expect(url).toBe(`${BASE}${MODELS_PATH}`);
    expect(MODELS_PATH).toBe('/mavis/api/v1/models');
    expect(url).not.toContain('/llm/v1/models');
  });

  it('★ 不带 Authorization（该端点匿名可读；带假 token 上游反而 401）', async () => {
    stubJson(upstreamBody);
    await pullMinimaxModels(BASE);
    const init = vi.mocked(fetch).mock.calls[0]![1] as RequestInit | undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('authorization');
  });

  it('baseUrl 末尾带斜杠不产生双斜杠', async () => {
    stubJson(upstreamBody);
    await pullMinimaxModels(BASE + '/');
    const url = (vi.mocked(fetch).mock.calls[0]![0] as unknown) as string;
    expect(url).toBe(`${BASE}${MODELS_PATH}`);
  });

  it('★ whitelist 里「已允许但没给元数据」的型号也要进清单（新型号先加 whitelist）', async () => {
    stubJson({
      providers: [
        {
          providerId: 'minimax',
          config: {
            models: { 'MiniMax-M3': { name: 'M3' } },
            whitelist: ['MiniMax-M3', 'MiniMax-M4'],
          },
        },
      ],
    });
    const models = await pullMinimaxModels(BASE);
    expect(models?.map((m) => m.id)).toEqual(['MiniMax-M3', 'MiniMax-M4']);
    expect(models?.[1].displayName).toBe('MiniMax M4');
  });

  it('★ 已下线的型号要被剔掉（上游 whitelist 还挂着 M2.7 系列）', async () => {
    stubJson(upstreamBody);
    const models = await pullMinimaxModels(BASE);
    const ids = (models ?? []).map((m) => m.id);
    expect(ids).not.toContain('MiniMax-M2.7');
    expect(ids).not.toContain('MiniMax-M2.7-highspeed');
    expect(ids.every((id) => !RETIRED_MODEL_IDS.has(id))).toBe(true);
  });
});

describe('pullMinimaxModels：失败一律回落 null（调用方用内置清单）', () => {
  it('网络不可达（fetch 抛错）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    expect(await pullMinimaxModels(BASE)).toBeNull();
  });

  it('非 2xx', async () => {
    stubJson({}, 503);
    expect(await pullMinimaxModels(BASE)).toBeNull();
  });

  it('响应里没有 providers', async () => {
    stubJson({ version: 'x' });
    expect(await pullMinimaxModels(BASE)).toBeNull();
  });

  it('providers 里没有 providerId=minimax', async () => {
    stubJson({ providers: [{ providerId: 'other', config: { models: { X: { name: 'X' } } } }] });
    expect(await pullMinimaxModels(BASE)).toBeNull();
  });

  it('models 为空对象（不能让清单变空）', async () => {
    stubJson({ providers: [{ providerId: 'minimax', config: { models: {} } }] });
    expect(await pullMinimaxModels(BASE)).toBeNull();
  });

  it('坏 JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })));
    expect(await pullMinimaxModels(BASE)).toBeNull();
  });
});

describe('mergeModelCatalog：上游清单 + 内置清单合并', () => {
  it('★ 上游拉到了 → 以它为准，内置里没被提到的补在后面（回落基线靠这个露头）', () => {
    const catalog = mergeModelCatalog([
      { id: 'MiniMax-M3', displayName: 'MiniMax M3', source: 'upstream' },
      { id: 'MiniMax-M3.1-Flash', displayName: 'MiniMax M3.1 Flash', source: 'upstream' },
    ]);
    expect(catalog.source).toBe('upstream');
    expect(catalog.models.map((m) => m.id)).toEqual(['MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M4']);
    expect(catalog.models[2].source).toBe('builtin');
    /* M4 已正式上线 —— 内置回落条目不该再挂「灰度」徽标 */
    expect(catalog.models[2].tag).toBeUndefined();
  });

  it('上游已经有同名模型 → 内置条目让位（不重复、不覆盖来源）', () => {
    const catalog = mergeModelCatalog([
      { id: 'MiniMax-M3', displayName: 'MiniMax M3', source: 'upstream' },
      { id: 'MiniMax-M4', displayName: 'MiniMax M4', source: 'upstream' },
    ]);
    /* M3 / M4 上游都有 → 内置不再重复；M3.1-Flash 上游没列 → 仍以内置补进来 */
    expect(catalog.models.map((m) => m.id)).toEqual(['MiniMax-M3', 'MiniMax-M4', 'MiniMax-M3.1-Flash']);
    expect(catalog.models[1].source).toBe('upstream');
    /* 上游已确认的型号不该再挂着「灰度」徽标 */
    expect(catalog.models[1].tag).toBeUndefined();
    expect(catalog.models[2].source).toBe('builtin');
  });

  it('★ 上游拉不到 → 整份回落内置清单，且每条都标 builtin', () => {
    const catalog = mergeModelCatalog(null);
    expect(catalog.source).toBe('builtin');
    expect(catalog.models.every((m) => m.source === 'builtin')).toBe(true);
    expect(catalog.models.map((m) => m.id)).toEqual(MINIMAX_MODELS.map((m) => m.id));
  });

  it('内置清单里的退役型号也要被剔掉', () => {
    const catalog = mergeModelCatalog(null, [
      { id: 'MiniMax-M2.7', displayName: 'MiniMax M2.7' },
      { id: 'MiniMax-M3', displayName: 'MiniMax M3' },
    ]);
    expect(catalog.models.map((m) => m.id)).toEqual(['MiniMax-M3']);
  });
});

describe('内置清单（回落基线）', () => {
  it('3 个模型：M3 / M3.1-Flash / M4', () => {
    expect(MINIMAX_MODELS.map((m) => m.id).sort()).toEqual([
      'MiniMax-M3',
      'MiniMax-M3.1-Flash',
      'MiniMax-M4',
    ]);
  });

  it('不含已下线的 M2.7 系列', () => {
    for (const m of MINIMAX_MODELS) expect(RETIRED_MODEL_IDS.has(m.id)).toBe(false);
  });

  it('每个都有 displayName（客户端里要能辨认）', () => {
    for (const m of MINIMAX_MODELS) expect(m.displayName).toBeTruthy();
  });

  it('★ M4 已正式上线 —— 不再挂「灰度」徽标（它不再是上游未确认的候选）', () => {
    expect(MINIMAX_MODELS.find((m) => m.id === 'MiniMax-M4')?.tag).toBeUndefined();
  });
});
