/**
 * 请求详情与缓存管理模块。
 *
 * 记录通过反代转发的入站请求、模型输入、模型输出（含流式与非流式聚合）、
 * Token 用量、状态码及耗时，并提供先进先出与按时长的缓存淘汰策略。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { approxBytes, clipRecord } from './clip.js';

/**
 * 请求来源。
 *
 * · `proxy`  —— 客户端经反代发起的正常请求（**默认**，历史数据也按它处理）。
 * · `test`   —— 管理页「反代在线测试」发起的调试请求。
 * · `probe`  —— 测活：生文 ping，测首字延迟（TTFT）。
 * · `warmup` —— 预热：count_tokens，不占 token 地验证凭证链路。
 *
 * 为什么要单独标来源：测试/测活/预热**同样会打到上游**，排查「上游到底收到了什么」
 * 时必须能看到它们；但它们不是客户端流量，混在一起会污染「入站请求历史」的语义。
 */
export type RequestSource = 'proxy' | 'test' | 'probe' | 'warmup';

export interface RequestRecord {
  id: string;
  timestamp: number;
  method: string;
  path: string;
  /**
   * 请求来源 —— 缺省视为 `proxy`（兼容旧数据）。
   */
  source?: RequestSource;
  clientIp?: string;
  keyId?: string | null;
  keyName?: string | null;
  keyMasked?: string | null;
  model?: string | null;
  stream: boolean;
  status: number;
  durationMs: number;
  /**
   * 首字符时间（ms）—— 从收到请求到**第一个响应字节**。
   *
   * 与 `durationMs`（整段耗时）的差别：流式响应里，客户端等的是「第一句话什么时候来」，
   * 那才是体感上的快慢；总耗时还包含了把整段话吐完的时间。
   * 非流式 / 没拿到响应体时为 null。
   */
  firstByteMs?: number | null;
  /**
   * 中转信息 —— 反代内部把入站请求**转译成上游协议**后的情况。
   *
   * 排查「为什么上游收到的东西和我发的不一样」时要看这里。
   */
  transit?: RequestTransit | null;
  /**
   * 上游请求 ID（MiniMax 网关返回的 `request_id` / `x-request-id`）。
   *
   * 为什么单独存一个字段、而不是塞在错误摘要里：过去错误摘要按字符数硬截断，
   * request_id 正好被切在半截，所有账号看起来「Request ID 都一样」。
   * 独立成字段后**完整保留**，排查问题时可直接拿它向上游追查那一次请求。
   */
  upstreamRequestId?: string | null;
  account?: string | null;
  input?: {
    messages?: Array<{ role: string; content: unknown }>;
    prompt?: string;
    model?: string;
    temperature?: number;
    max_tokens?: number;
    raw?: unknown;
  } | null;
  output?: {
    text?: string;
    toolCalls?: unknown[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      /** 缓存命中（读）的 token 数。 */
      cached_tokens?: number;
      /** 缓存命中率（0–1）= cached_tokens / prompt_tokens。 */
      cache_hit_rate?: number;
    };
    finish_reason?: string;
    error?: string;
    raw?: unknown;
  } | null;
  error?: string | null;
}

/**
 * 中转信息 —— 反代实际发往上游请求的关键信息。
 *
 * 入站与出站均为原生 Anthropic 协议（剥离仅用于本地识别 session 的非标准顶层字段），
 * 记录实际发给上游的地址、账号与请求体，便于排查「我发的和上游收到的不一样」。
 */
export interface RequestTransit {
  /** 上游地址（不含任何令牌）。 */
  upstream: string;
  /** 实际服务这次请求的账号。 */
  account: string | null;
  /** 出站协议（原生 Anthropic）。 */
  protocol: string;
  /** 实际发给上游的请求体。 */
  payload?: unknown;
}

export interface RequestStoreConfig {
  maxItems: number;
  retentionMs: number; // 0 表示不按时间清除
  /**
   * 内存里的**总字节预算**（含裁剪后的记录）。
   *
   * 条数上限 alone 不够 —— 一条记录的大小由**客户端请求体**决定（Claude Code
   * 一轮上下文可达数 MB）。200 条 × 数 MB = 数百 MB，容器直接被吃干。
   * 所以再加一道**字节闸**：超预算就淘汰最旧的记录。
   */
  maxBytes: number;
}

export interface RequestStats {
  totalLogged: number;
  cachedCount: number;
  successCount: number;
  errorCount: number;
  avgDurationMs: number;
  totalTokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  oldestTimestamp: number | null;
  estimatedMemoryBytes: number;
  config: RequestStoreConfig;
}

export interface RequestListFilter {
  since?: number;
  limit?: number;
  offset?: number;
  status?: 'all' | 'success' | 'error';
  model?: string;
  account?: string;
  search?: string;
  /** 按来源筛选（'all' 或不传 = 不过滤）。 */
  source?: RequestSource | 'all';
}

export const DEFAULT_MAX_ITEMS = 200;
export const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000; // 默认保留 24 小时
/** 默认内存字节预算：64MB。配合单条裁剪（48KB）≈ 最多一千多条小记录或几百条大记录。 */
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * 「撤销清空」的快照存活时长（ms）—— 10 分钟。
 *
 * 为什么有 TTL：快照常驻内存，忘了撤销就白占一份。
 * 10 分钟足够用户看清提示并点下「撤销」，也足够短到不会长期占内存。
 */
export const UNDO_TTL_MS = 10 * 60 * 1000;

/**
 * 「撤销清空」快照的体积上限（字节）—— 32MB。
 *
 * 超过这个量就不留快照（清空照做，只是不给撤销按钮）——
 * 一份 32MB 的快照会直接顶掉请求缓存预算的另一半，不划算。
 */
export const UNDO_MAX_BYTES = 32 * 1024 * 1024;

/**
 * 落盘节流间隔（ms）。
 *
 * ★ 之前是 2 秒 —— 而每次落盘都要把**整个** items 数组 `JSON.stringify` 一遍。
 *   200 条 × 数十 KB = 每 2 秒生成一个几 MB 的临时字符串 → 纯粹的 GC 压力源
 *   （它不是"泄漏"，但会持续推高 RSS 并触发频繁 GC）。
 *   改到 10 秒：请求监控是**事后排查**用的工具，不差这几秒。
 */
const SAVE_THROTTLE_MS = 10_000;

export interface RequestsDataFile {
  version: number;
  updatedAt: number;
  totalLogged: number;
  items: RequestRecord[];
}

export class RequestStore {
  private items: RequestRecord[] = [];
  private totalLogged = 0;
  /** 每条记录的估算字节数（id → bytes）—— 避免每次淘汰都重新 stringify。 */
  private readonly sizes = new Map<string, number>();
  /** 当前留存记录的估算总字节数。 */
  private bytes = 0;
  private config: RequestStoreConfig = {
    maxItems: DEFAULT_MAX_ITEMS,
    retentionMs: DEFAULT_RETENTION_MS,
    maxBytes: DEFAULT_MAX_BYTES,
  };
  private readonly configPath?: string;
  private readonly dataPath?: string;
  private lastFlush = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  /**
   * 最近一次「清空请求缓存」之前的快照 —— 支持撤销。
   *
   * 为什么留**服务端**而不是让前端回传：一条记录可能几百 KB（客户端请求体），
   * 全量回传既慢又会把内存峰值翻倍；服务端自己留一份最省。
   * 只保留**一份**（不是栈）—— 连续两次清空时后者覆盖前者，
   * 免得内存里堆着多份历史快照。
   */
  private undoSnapshot: { items: RequestRecord[]; at: number } | null = null;

  constructor(configPath?: string, dataPath?: string) {
    this.configPath = configPath;
    this.dataPath = dataPath ?? (configPath ? dirname(configPath) + '/requests.json' : undefined);
    this.loadConfig();
    this.loadData();
  }

  private loadConfig(): void {
    if (!this.configPath || !existsSync(this.configPath)) return;
    try {
      const data = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<RequestStoreConfig>;
      if (typeof data.maxItems === 'number' && data.maxItems > 0) {
        this.config.maxItems = Math.min(Math.max(10, data.maxItems), 5000);
      }
      if (typeof data.retentionMs === 'number' && data.retentionMs >= 0) {
        this.config.retentionMs = data.retentionMs;
      }
      if (typeof data.maxBytes === 'number' && data.maxBytes > 0) {
        this.config.maxBytes = Math.min(Math.max(4 * 1024 * 1024, data.maxBytes), 512 * 1024 * 1024);
      }
    } catch {
      // 容错忽略损坏的配置文件
    }
  }

  private saveConfig(): void {
    if (!this.configPath) return;
    try {
      mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
    } catch {
      // 写入失败不中断主流程
    }
  }

  private loadData(): void {
    if (!this.dataPath || !existsSync(this.dataPath)) return;
    try {
      const data = JSON.parse(readFileSync(this.dataPath, 'utf8')) as Partial<RequestsDataFile>;
      if (typeof data.totalLogged === 'number' && data.totalLogged >= 0) {
        this.totalLogged = data.totalLogged;
      }
      if (Array.isArray(data.items)) {
        this.items = data.items.filter((item) => item && typeof item === 'object' && typeof item.id === 'string');
        /* 载入的历史记录也要计字节 —— 否则字节闸会失准（以为自己是空的）。 */
        for (const item of this.items) {
          const bytes = approxBytes(item);
          this.sizes.set(item.id, bytes);
          this.bytes += bytes;
        }
        this.prune();
        if (this.totalLogged < this.items.length) {
          this.totalLogged = this.items.length;
        }
      }
    } catch {
      // 容错忽略损坏的文件
    }
  }

  private saveData(): void {
    if (!this.dataPath) return;
    try {
      mkdirSync(dirname(this.dataPath), { recursive: true, mode: 0o700 });
      const tmp = `${this.dataPath}.tmp-${process.pid}`;
      const data: RequestsDataFile = {
        version: 1,
        updatedAt: Date.now(),
        totalLogged: this.totalLogged,
        items: this.items,
      };
      /* 只 stringify 一次 —— 之前两条路径各 stringify 一遍，白白翻倍瞬时内存。 */
      const text = JSON.stringify(data, null, 2) + '\n';
      writeFileSync(tmp, text, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* Windows */
      }
      try {
        renameSync(tmp, this.dataPath);
      } catch {
        try {
          writeFileSync(this.dataPath, text, { mode: 0o600 });
        } catch {}
        try {
          unlinkSync(tmp);
        } catch {}
      }
    } catch {
      // 写入失败不中断主流程
    }
  }

  private scheduleSave(): void {
    if (!this.dataPath) return;
    const now = Date.now();
    if (now - this.lastFlush >= SAVE_THROTTLE_MS) {
      this.lastFlush = now;
      this.saveData();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.lastFlush = Date.now();
      this.saveData();
    }, SAVE_THROTTLE_MS);
    this.flushTimer.unref?.();
  }

  /**
   * 立即将未写入的请求记录持久化至磁盘。
   */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.lastFlush = Date.now();
    this.saveData();
  }

  /**
   * 添加一条请求记录并执行清理。
   *
   * ★ 记录在**入库前**先裁剪（`clipRecord`）—— 客户端的请求体大小不受我们控制，
   *   不裁剪的话条数上限形同虚设。
   */
  add(record: RequestRecord): void {
    this.totalLogged += 1;
    const { value, bytes } = clipRecord(record);
    this.items.unshift(value); // 最新记录放前面
    this.sizes.set(value.id, bytes);
    this.bytes += bytes;
    this.prune();
    this.scheduleSave();
  }

  /**
   * 根据保留时长和数量上限清理过期缓存。
   *
   * 三道闸（任一触发就淘汰最旧的）：
   *   ① 保留时长；② 条数上限；③ **字节预算**。
   */
  prune(): void {
    const now = Date.now();
    if (this.config.retentionMs > 0) {
      const cutoff = now - this.config.retentionMs;
      const kept = this.items.filter((item) => item.timestamp >= cutoff);
      if (kept.length !== this.items.length) {
        for (const item of this.items) {
          if (item.timestamp < cutoff) this.dropSize(item.id);
        }
        this.items = kept;
      }
    }
    while (this.items.length > this.config.maxItems) {
      const dropped = this.items.pop();
      if (!dropped) break;
      this.dropSize(dropped.id);
    }
    /* 字节闸：超预算就丢最旧的（items[0] 最新，末尾最旧）。 */
    while (this.bytes > this.config.maxBytes && this.items.length > 1) {
      const dropped = this.items.pop();
      if (!dropped) break;
      this.dropSize(dropped.id);
    }
  }

  /** 丢掉一条记录的字节记账。 */
  private dropSize(id: string): void {
    const size = this.sizes.get(id);
    if (size === undefined) return;
    this.sizes.delete(id);
    this.bytes -= size;
    if (this.bytes < 0) this.bytes = 0;
  }

  /**
   * 获取单条记录。
   */
  get(id: string): RequestRecord | undefined {
    return this.items.find((item) => item.id === id);
  }

  /**
   * 清空所有缓存的请求。
   *
   * ★ 清空前会留一份快照（`undoClear()` 可回退）——
   *   「清空请求缓存」是破坏性操作，管理页一旦误点，数据就没了；
   *   留一份服务端快照，前端就能在提示里给出「撤销」按钮。
   *   快照只留**一份**且有 TTL/体积上限，详见 `undoSnapshot`。
   */
  clear(): void {
    /* 快照有体积上限 —— 超出就不留（撤销不可用，但清空照做）。 */
    if (this.bytes <= UNDO_MAX_BYTES) {
      this.undoSnapshot = { items: this.items, at: Date.now() };
    } else {
      this.undoSnapshot = null;
    }
    this.items = [];
    this.sizes.clear();
    this.bytes = 0;
    this.saveData();
  }

  /**
   * 回退最近一次「清空请求缓存」。
   *
   * 成功返回 true；没有可用快照（过期 / 超限 / 从未清空过）返回 false。
   */
  undoClear(): boolean {
    const snap = this.undoSnapshot;
    if (!snap) return false;
    if (Date.now() - snap.at > UNDO_TTL_MS) {
      this.undoSnapshot = null;
      return false;
    }
    this.undoSnapshot = null;
    /* 合并而不是整体覆盖 —— 清空之后、撤销之前如果又来了新请求，
       那些记录不能被「复活」操作抹掉。
       顺序：items 是**新 → 旧**（add 用 unshift），所以新的在前、快照里的旧记录在后。 */
    this.items = [...this.items, ...snap.items];
    /* totalLogged 是「历史累计条数」，清空不影响它，撤销也不该改 —— 改了就等于漏计。 */
    /* 字节记账要按恢复出来的记录重算 —— 记录内容没变，但记账不能留旧值。 */
    this.sizes.clear();
    this.bytes = 0;
    for (const item of this.items) {
      const bytes = approxBytes(item);
      this.sizes.set(item.id, bytes);
      this.bytes += bytes;
    }
    this.prune();
    this.saveData();
    return true;
  }

  /** 当前是否还有可撤销的「清空」操作。 */
  canUndoClear(): boolean {
    const snap = this.undoSnapshot;
    if (!snap) return false;
    return Date.now() - snap.at <= UNDO_TTL_MS;
  }

  /**
   * 更新配置。
   */
  updateConfig(patch: Partial<RequestStoreConfig>): RequestStoreConfig {
    if (typeof patch.maxItems === 'number' && patch.maxItems > 0) {
      this.config.maxItems = Math.min(Math.max(1, patch.maxItems), 5000);
    }
    if (typeof patch.retentionMs === 'number' && patch.retentionMs >= 0) {
      this.config.retentionMs = patch.retentionMs;
    }
    if (typeof patch.maxBytes === 'number' && patch.maxBytes > 0) {
      this.config.maxBytes = Math.min(Math.max(4 * 1024 * 1024, patch.maxBytes), 512 * 1024 * 1024);
    }
    this.saveConfig();
    this.prune();
    this.scheduleSave();
    return { ...this.config };
  }

  getConfig(): RequestStoreConfig {
    return { ...this.config };
  }

  /**
   * 按条件列出请求记录。
   */
  list(filter: RequestListFilter = {}): { items: RequestRecord[]; total: number } {
    this.prune();
    let result = this.items;

    if (typeof filter.since === 'number' && filter.since > 0) {
      result = result.filter((item) => item.timestamp > filter.since!);
    }

    if (filter.status === 'success') {
      result = result.filter((item) => item.status >= 200 && item.status < 300);
    } else if (filter.status === 'error') {
      result = result.filter((item) => item.status >= 400 || item.error);
    }

    if (filter.model) {
      const m = filter.model.toLowerCase();
      result = result.filter((item) => item.model?.toLowerCase().includes(m));
    }

    if (filter.account) {
      result = result.filter((item) => item.account === filter.account);
    }

    /* 来源筛选：老记录没有 source 字段，一律按 'proxy' 算。 */
    if (filter.source && filter.source !== 'all') {
      result = result.filter((item) => (item.source ?? 'proxy') === filter.source);
    }

    if (filter.search) {
      const q = filter.search.toLowerCase();
      result = result.filter((item) => {
        if (item.id.toLowerCase().includes(q)) return true;
        if (item.path.toLowerCase().includes(q)) return true;
        if (item.model?.toLowerCase().includes(q)) return true;
        if (item.keyName?.toLowerCase().includes(q)) return true;
        if (item.account?.toLowerCase().includes(q)) return true;
        if (item.input?.prompt?.toLowerCase().includes(q)) return true;
        if (item.output?.text?.toLowerCase().includes(q)) return true;
        if (item.error?.toLowerCase().includes(q)) return true;
        if (item.input?.messages?.some((msg) => JSON.stringify(msg.content).toLowerCase().includes(q))) return true;
        return false;
      });
    }

    const total = result.length;
    const offset = Math.max(0, filter.offset ?? 0);
    const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));

    return {
      items: result.slice(offset, offset + limit),
      total,
    };
  }

  /**
   * 汇总统计信息。
   */
  stats(): RequestStats {
    this.prune();
    let successCount = 0;
    let errorCount = 0;
    let totalDuration = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let oldestTimestamp: number | null = null;

    for (const item of this.items) {
      if (item.status >= 200 && item.status < 300) {
        successCount += 1;
      } else {
        errorCount += 1;
      }
      totalDuration += item.durationMs || 0;

      if (item.output?.usage) {
        promptTokens += item.output.usage.prompt_tokens ?? 0;
        completionTokens += item.output.usage.completion_tokens ?? 0;
        totalTokens += item.output.usage.total_tokens ?? 0;
      }

      if (oldestTimestamp === null || item.timestamp < oldestTimestamp) {
        oldestTimestamp = item.timestamp;
      }
    }

    // 粗略估算内存使用 —— 用记账的字节数，别再逐条 stringify（那会瞬时翻倍内存）。
    const approxTotal = this.bytes;

    return {
      totalLogged: this.totalLogged,
      cachedCount: this.items.length,
      successCount,
      errorCount,
      avgDurationMs: this.items.length > 0 ? Math.round(totalDuration / this.items.length) : 0,
      totalTokens: {
        prompt: promptTokens,
        completion: completionTokens,
        total: totalTokens,
      },
      oldestTimestamp,
      estimatedMemoryBytes: approxTotal,
      config: { ...this.config },
    };
  }
}
