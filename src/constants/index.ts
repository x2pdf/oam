/** 默认链标识（当前仅支持以太坊主网） */
export const DEFAULT_CHAIN = 'ethereum' as const;

/** 地址最大长度 */
export const MAX_ADDRESS_LENGTH = 512;

/** 描述最大长度 */
export const MAX_DESCRIPTION_LENGTH = 156;

/** 匹配表达式最大长度 */
export const MAX_MATCH_EXPRESSION_LENGTH = 512;

/** AsyncStorage 存储键 */
export const STORAGE_KEYS = {
  SUBSCRIPTIONS: '@oam_subscriptions',
  CONTENT_FILTERS: '@oam_content_filters',
  PROFILE: '@oam_profile',
  API_KEY: '@oam_api_key',
  THEME: '@oam_theme',
  FAVORITES: '@oam_favorites',
  DRAFTS: '@oam_drafts',
  LANGUAGE: '@oam_language',
  FONT_SCALE: '@oam_font_scale',
  SIMPLE_MODE: '@oam_simple_mode',
  DATA_SOURCE_WEIGHTS: '@oam_data_source_weights',
  HOME_TAB_WEIGHTS: '@oam_home_tab_weights',
  HOME_TAB_HIDDEN: '@oam_home_tab_hidden',
  AR_PROFILE: '@oam_ar_profile',
  MCP_CONFIG: '@oam_mcp_config',
  MCP_AUDIT_LOG: '@oam_mcp_audit_log',
} as const;

/** 旧版 OnchainData 存储键，仅用于一次性迁移 */
export const LEGACY_STORAGE_KEYS = {
  SUBSCRIPTIONS: '@onchaindata_subscriptions',
  PROFILE: '@onchaindata_profile',
  API_KEY: '@onchaindata_api_key',
  THEME: '@onchaindata_theme',
  FAVORITES: '@onchaindata_favorites',
  LANGUAGE: '@onchaindata_language',
} as const;

/** 筛选状态持久化键 */
export const FILTER_STATE_KEY = '@oam_filter_state';

/** 单次请求内，遍历所有数据源失败后的最大重试轮数 */
export const MAX_DATA_SOURCE_CYCLES = 2;

/** 单次向数据源请求的交易条数。偏小以避免限流 */
export const DATA_SOURCE_PAGE_SIZE = 20;

/** 从本地缓存加载时的单页条数 */
export const CACHE_LOAD_LIMIT = 20;

/**
 * 广场黑洞地址专用页大小（原始交易条数，过滤无 input 之后更少）。
 * 大于普通页，以提高公开广播命中率；过大易超时/限流。
 */
export const BLACK_HOLE_PAGE_SIZE = 200;

/**
 * 黑洞一页过滤后若仍无可用条目，自动再拉下一页的最多次数。
 * 含首次请求时最多共 1 + N 次。
 */
export const BLACK_HOLE_EMPTY_CONTINUE_PAGES = 3;

/**
 * 「仅自己」等客户端过滤模式下，单页过滤结果为空时自动续拉下一页的最多次数。
 */
export const FILTERED_EMPTY_CONTINUE_PAGES = 10;

/** 数据源权重 0 --> 1000, 数值越大越优先请求该数据源 */
export const DATA_SOURCE_WEIGHTS = {
  ROUTESCAN: 500,
  BLOCKSCOUT: 300,
  ETHERSCAN: 100,
} as const;

/** 首页标签稳定 ID，默认顺序为广场 → 关注 → 消息 → 仅自己 */
export const HOME_TAB_IDS = ['square', 'following', 'messages', 'self'] as const;
export type HomeTabId = (typeof HOME_TAB_IDS)[number];

/** 可隐藏的首页标签；消息标签始终显示 */
export const HIDEABLE_HOME_TAB_IDS = ['square', 'following', 'self'] as const;
export type HideableHomeTabId = (typeof HIDEABLE_HOME_TAB_IDS)[number];

/** 首页标签权重 1 --> 1000，数值越大越靠左 */
export const HOME_TAB_WEIGHTS: Record<HomeTabId, number> = {
  square: 400,
  following: 300,
  messages: 200,
  self: 100,
};

export function clampDisplayWeight(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1000, Math.max(1, Math.round(value)));
}

export function normalizeHomeTabWeights(
  raw?: Record<string, number> | null,
): Record<HomeTabId, number> {
  const next = { ...HOME_TAB_WEIGHTS };
  for (const id of HOME_TAB_IDS) {
    const value = raw?.[id];
    if (typeof value === 'number') {
      next[id] = clampDisplayWeight(value);
    }
  }
  return next;
}

export function normalizeHomeTabHidden(
  raw?: Record<string, unknown> | null,
): Record<HomeTabId, boolean> {
  const next: Record<HomeTabId, boolean> = {
    square: false,
    following: false,
    messages: false,
    self: false,
  };
  for (const id of HIDEABLE_HOME_TAB_IDS) {
    next[id] = raw?.[id] === true;
  }
  return next;
}

export function isHomeTabHidden(
  hidden: Record<string, boolean> | null | undefined,
  id: HomeTabId,
): boolean {
  return id !== 'messages' && hidden?.[id] === true;
}

/** 可见标签：权重降序；同权时保持默认顺序。隐藏标签不参与排序 */
export function getHomeTabOrder(
  weights?: Record<string, number> | null,
  hidden?: Record<string, boolean> | null,
): HomeTabId[] {
  const normalized = normalizeHomeTabWeights(weights);
  return [...HOME_TAB_IDS]
    .filter((id) => !isHomeTabHidden(hidden, id))
    .sort((a, b) => {
      const diff = normalized[b] - normalized[a];
      if (diff !== 0) return diff;
      return HOME_TAB_IDS.indexOf(a) - HOME_TAB_IDS.indexOf(b);
    });
}

/** 已隐藏标签，按固定默认顺序列出 */
export function getHiddenHomeTabIds(
  hidden?: Record<string, boolean> | null,
): HideableHomeTabId[] {
  return HIDEABLE_HOME_TAB_IDS.filter((id) => isHomeTabHidden(hidden, id));
}

/** API 配置 */
export const API_CONFIG = {
  ETHERSCAN_API_KEY: '',
  ETHERSCAN_BASE_URL: 'https://api.etherscan.io/v2/api',
  /** 无 Etherscan Key 时使用的兼容接口，不需要 Key */
  ROUTESCAN_ETHERSCAN_BASE_URL: 'https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api',
};

/** Explorer HTTP timeout; prevents hung Blockscout/Etherscan fetches from pinning sockets. */
export const DATA_SOURCE_REQUEST_TIMEOUT_MS = 15000;

/**
 * 关注页一次拉回的完整区块数，再到本地筛选。
 * 100 约为主网 20 分钟。窗口过大时部分 RPC 不返回整块交易。
 */
export const FOLLOWING_BLOCK_WINDOW = 100;

/** 关注页并发拉取区块数（eth_getBlockByNumber）。 */
export const FOLLOWING_BLOCK_FETCH_CONCURRENCY = 8;

/** JSON-RPC batch 一次请求的区块数；节点不支持 batch 时回退为单块。 */
export const FOLLOWING_RPC_BATCH_SIZE = 10;

/** 拉取整块时的 HTTP 超时（整块含完整交易，比普通 RPC 读更慢）。 */
export const FOLLOWING_BLOCK_FETCH_TIMEOUT_MS = 20000;

/** 关注页按地址拉取时的并发限制 (每秒请求数) */
export const FOLLOWING_ADDRESS_FETCH_RATE_LIMIT = 5;

/**
 * 远程图片单次尝试超时（每个候选网关，含响应头与图片体）。Arweave 网关首字节常要十几秒，
 * 大图下载更久；等待中的请求只占一个连接，所以给得很宽。有本地文件时不出网，不堵列表。
 */
export const REMOTE_IMAGE_TIMEOUT_MS = 120000;

/** 单张图片从开始到放弃的总时限（含排队、所有网关尝试）。 */
export const REMOTE_IMAGE_TOTAL_DEADLINE_MS = 240000;

/** Arweave 图：当前网关这么久没下完，就再并发启动下一个网关（先成功者胜出，其余中止）。 */
export const REMOTE_IMAGE_HEDGE_DELAY_MS = 8000;

/** Arweave 图：同一张图最多同时请求的网关数。 */
export const REMOTE_IMAGE_MAX_PARALLEL_PER_IMAGE = 3;

/**
 * 全局同时进行的远程图片请求上限，避免一屏图片 × 多网关把连接打满。
 * 并发备用网关只在有空闲槽位时才启动，不排队，不挤占新图片的首个请求。
 */
export const REMOTE_IMAGE_MAX_CONCURRENT_REQUESTS = 18;

/** 非 Arweave 远程图：同一 URL 最多尝试次数 */
export const REMOTE_IMAGE_RETRY_PER_URL = 2;
