import type { LLMProviderConfig } from "../../shared/ipc-contract.js";

/**
 * 多模态内容块：用于把图片喂给 vision 模型。
 * - text  → 普通文本段
 * - image → 远程 URL 或 data URI（base64）；detail 用 OpenAI 风格 low/high/auto
 */
export type ChatContentPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      /** 可以是 https:// URL，也可以是 data:image/png;base64,xxx 形式 */
      url: string;
      /** OpenAI 的 detail；Anthropic 忽略此字段。 */
      detail?: "low" | "high" | "auto";
    };

export type ChatMessageContent = string | ChatContentPart[];

export interface ChatRequest {
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: ChatMessageContent }>;
  temperature?: number;
  maxTokens?: number;
  stream: boolean;
  signal?: AbortSignal;
  /**
   * 用这个临时覆盖 provider.model（不改全局配置）。
   * 用法：深度蒸馏调研阶段切到 gpt-4o-mini（Responses API + web_search），
   * 其他阶段沿用 provider 默认 model（推荐 deepseek-v4-flash）。
   */
  modelOverride?: string;
  /**
   * DeepSeek V4 等推理模型的 thinking 开关。
   * 结构化 JSON（Phase 2 提炼等）应传 "disabled"：否则 reasoning 可能耗尽 max_tokens，
   * 导致 content 为空、finish_reason=length。
   */
  thinking?: "enabled" | "disabled";
}

/** deepseek-v4* 默认开 thinking，结构化输出任务需要显式关掉。 */
export function modelSupportsThinkingToggle(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes("deepseek-v4") || lower.includes("deepseek-reasoner");
}

const CHAT_FETCH_TIMEOUT_MS = 90_000;

function mergeChatFetchSignal(userSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(CHAT_FETCH_TIMEOUT_MS);
  if (!userSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([userSignal, timeoutSignal]);
  }
  const ac = new AbortController();
  const abort = () => ac.abort();
  if (userSignal.aborted) {
    ac.abort();
    return ac.signal;
  }
  userSignal.addEventListener("abort", abort, { once: true });
  timeoutSignal.addEventListener("abort", abort, { once: true });
  return ac.signal;
}

/**
 * undici 的网络异常统一是 `TypeError: fetch failed`，真实原因（DNS 失败、连接超时、
 * 证书错误等）藏在 `error.cause` 链里。这里逐层取出 code / hostname / message，
 * 否则用户只能在聊天窗看到一句毫无信息量的 "fetch failed"。
 */
interface FetchCauseInfo {
  code?: string;
  message?: string;
  hostname?: string;
}

function collectFetchCause(e: unknown): FetchCauseInfo {
  const info: FetchCauseInfo = {};
  let current: unknown = e;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const node = current as {
      code?: unknown;
      message?: unknown;
      hostname?: unknown;
      cause?: unknown;
    };
    if (!info.code && typeof node.code === "string") info.code = node.code;
    if (!info.hostname && typeof node.hostname === "string") info.hostname = node.hostname;
    if (
      !info.message &&
      typeof node.message === "string" &&
      node.message.trim() &&
      node.message !== "fetch failed"
    ) {
      info.message = node.message;
    }
    current = node.cause;
  }
  return info;
}

/** 把常见网络错误码翻译成用户能听懂、能自助排查的一句话。 */
function explainFetchCause(code: string | undefined): string {
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "域名解析失败，可能是网络断开或 DNS 被污染";
    case "ECONNREFUSED":
      return "连接被拒绝，目标端口不可达";
    case "ECONNRESET":
      return "连接被重置，可能被防火墙/代理中断";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "连接超时，常见于地区网络限制、防火墙拦截或代理/VPN 未生效";
    case "CERT_HAS_EXPIRED":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
      return "TLS 证书校验失败，可能是代理劫持或不安全的中转地址";
    case "UND_ERR_SOCKET":
      return "连接中途断开";
    default:
      return "";
  }
}

function fetchErrorMessage(e: unknown, url?: string): string {
  if (e instanceof Error) {
    if (e.name === "TimeoutError" || e.message.includes("timeout")) {
      return "模型响应超时（90s），请检查网络或 API 配置后重试";
    }
    if (e.name === "AbortError") {
      return "请求已取消";
    }
  }

  const cause = collectFetchCause(e);
  let host = cause.hostname;
  if (!host && url) {
    try {
      host = new URL(url).host;
    } catch {
      // 非法 URL：保留 undefined，下面文案会退化成「上游服务」。
    }
  }

  const stripFetchPrefix = (s: string) => s.trim().replace(/^fetch failed:?\s*/i, "").trim();
  const raw = e instanceof Error ? stripFetchPrefix(e.message) : String(e);
  const details = [explainFetchCause(cause.code), stripFetchPrefix(cause.message ?? ""), raw]
    .filter((s, i, arr) => s.length > 0 && arr.indexOf(s) === i);
  const codeTag = cause.code ? `（${cause.code}）` : "";
  const target = host ? `上游服务 ${host}` : "上游服务";

  return `无法连接${target}${codeTag}${details.length ? `：${details.join("；")}` : ""}。请检查网络连接、代理/VPN 是否生效，以及 API Base URL 是否可访问。`;
}

/**
 * 网络失败时同时写入 main.log，方便用户直接发日志定位（聊天窗只显示短文案）。
 * 不记录 headers / API Key。
 */
function logFetchFailure(url: string, e: unknown): string {
  const message = fetchErrorMessage(e, url);
  const cause = collectFetchCause(e);
  const line = `[LLM.network] FAIL url=${url} code=${cause.code ?? "UNKNOWN"} cause="${(cause.message ?? "").slice(0, 200)}" => "${message.slice(0, 300)}"`;
  console.warn(line);
  getElectronLog()?.warn(line);
  return message;
}

export type ChatChunk =
  | { kind: "delta"; text: string }
  | { kind: "done"; finishReason: "stop" | "length" | "error" | "safety"; usage?: { promptTokens: number; completionTokens: number } }
  | { kind: "error"; code: string; message: string };

/** 给上层（深度蒸馏 / 外貌调研）使用：要求模型在回答时联网搜索。 */
export interface ChatWithToolsRequest extends ChatRequest {
  /** 启用 web_search。是否真的能用取决于 model + provider 能力探测。 */
  enableWebSearch: boolean;
  /** 单次调用允许的工具调用上限（Anthropic 用，OpenAI search-preview 自管理）。 */
  maxToolCalls?: number;
  /** OpenAI search-preview 的 search_context_size：low/medium/high。 */
  searchContextSize?: "low" | "medium" | "high";
  /**
   * 给主进程日志埋点用的可读标签（如 "research:writings:三笠"）。
   * 不影响请求语义，纯为定位"哪个 agent 在哪个角色上拿不到 citations"。
   */
  requestLabel?: string;
}

/** 工具调用过程中产生的事件，UI 可以据此渲染「正在搜索 …」之类提示。 */
export type ToolEvent =
  | { kind: "tool_start"; tool: "web_search"; query?: string }
  | { kind: "tool_end"; tool: "web_search"; sources?: string[] };

export interface ChatWithToolsResult {
  kind: "done";
  text: string;
  finishReason: "stop" | "length" | "error" | "safety";
  toolEvents: ToolEvent[];
  /** 模型在回答中明确引用的来源 URL（用于落到 ResearchDoc.sources）。 */
  citations: string[];
}

export interface ChatWithToolsError {
  kind: "error";
  code: string;
  message: string;
  toolEvents: ToolEvent[];
}

/**
 * OpenAI Chat Completions 端点上的「内置联网搜索模型」：模型名命中即认为支持 web_search。
 * 列出的是 OhMyGPT / OpenAI 都上架的模型。
 */
const OPENAI_SEARCH_MODEL_KEYWORDS = ["search-preview", "search-api"];

/** Anthropic 上支持 server-side web_search 工具的模型前缀。 */
const ANTHROPIC_WEB_SEARCH_MODELS = [
  "claude-3-5-sonnet",
  "claude-3-5-haiku",
  "claude-3-7",
  "claude-haiku-4",
  "claude-sonnet-4",
  "claude-opus-4",
  "claude-4"
];

/**
 * 已知支持 vision（图片输入）的模型关键字。
 * OpenAI 系：gpt-4o / gpt-4-turbo / gpt-4.1 / gpt-5 / gpt-5.1 / o3 系列均支持。
 * Anthropic 系：claude-3 / claude-3.5 / claude-3.7 / claude-4 系列均支持。
 *
 * 仅用作静态白名单；最终是否真能用 probeVision 实测覆盖。
 */
const VISION_MODEL_KEYWORDS = [
  // OpenAI
  "gpt-4o",
  "gpt-4-turbo",
  "gpt-4.1",
  "gpt-4-vision",
  "gpt-5",
  "o1",
  "o3",
  "o4",
  // Anthropic
  "claude-3",
  "claude-haiku-4",
  "claude-sonnet-4",
  "claude-opus-4",
  "claude-4",
  // ByteDance Doubao（OhMyGPT 等多模态读图）
  "doubao",
  "seed-2",
  "bytedance",
  // 通义千问多模态（qwen3.7-plus 支持 Image；专用 VL 系列）
  "qwen-vl",
  "qwen2.5-vl",
  "qwen2-vl",
  "qwen3-vl",
  "qwen3."
];

/** 参考图 vision 读图 / 自检专用模型（与主模型分离，主模型可为 DeepSeek 等纯文本模型）。 */
export const DEFAULT_VISION_MODEL = "bytedance/doubao-seed-2.0-lite-260428";
/** 深度调研默认联网模型。search-preview 已于 2026-07 下架，改走 Responses + web_search。 */
export const DEFAULT_WEB_SEARCH_MODEL = "gpt-4o-mini";

/** OpenAI 已关停的 Chat Completions search-preview 别名，一律换成默认联网模型。 */
const RETIRED_SEARCH_PREVIEW_RE = /gpt-4o(?:-mini)?-search-preview/i;

export function remapRetiredSearchPreviewModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return trimmed;
  return RETIRED_SEARCH_PREVIEW_RE.test(trimmed) ? DEFAULT_WEB_SEARCH_MODEL : trimmed;
}

/** 通义用户常误填 `qwen-plus-search`；去掉末尾 -search，保留 OpenAI search-preview 原名。 */
export function normalizeQwenModelId(model: string): string {
  const trimmed = model.trim();
  if (!trimmed || !isQwenLikeModel(trimmed)) return trimmed;
  return trimmed.replace(/-search$/i, "");
}

export function isQwenLikeModel(model: string): boolean {
  return model.toLowerCase().includes("qwen");
}

export function isDashScopeBaseUrl(baseUrl: string): boolean {
  const u = baseUrl.toLowerCase();
  return u.includes("dashscope") || u.includes("compatible-mode");
}

/** 通义侧可走 enable_search 的 provider / 模型。 */
export function usesQwenEnableSearch(
  baseUrl: string,
  model: string,
  mainModel?: string
): boolean {
  return (
    isDashScopeBaseUrl(baseUrl) ||
    isQwenLikeModel(model) ||
    (!!mainModel && isQwenLikeModel(mainModel))
  );
}

export function resolveVisionModel(
  provider: LLMProviderConfig | null | undefined,
  modelOverride?: string
): string {
  const raw =
    modelOverride?.trim() ||
    provider?.visionModel?.trim() ||
    DEFAULT_VISION_MODEL;
  const normalized = rewriteUnusableVisionModel(normalizeQwenModelId(raw), provider);
  if (matchesVisionModel(normalized)) return normalized;
  const mainRaw = provider?.model?.trim();
  if (mainRaw) {
    const main = normalizeQwenModelId(mainRaw);
    // 用户把非 VL 的 qwen-plus(-search) 填进识图时，回落到多模态主模型（如 qwen3.7-plus）
    if (matchesVisionModel(main)) return main;
  }
  return normalized;
}

/** embedding / rerank 不能做聊天识图；通义误填时改到可用 VL。 */
export function rewriteUnusableVisionModel(
  model: string,
  provider?: LLMProviderConfig | null
): string {
  const lower = model.toLowerCase();
  if (!lower.includes("embedding") && !lower.includes("rerank")) return model;
  const main = provider?.model?.trim();
  if (main) {
    const mainNorm = normalizeQwenModelId(main);
    if (matchesVisionModel(mainNorm)) return mainNorm;
  }
  if (isQwenLikeModel(model) || lower.includes("-vl")) return "qwen-vl-plus";
  return model;
}

export function resolveWebSearchModel(
  provider: LLMProviderConfig | null | undefined,
  modelOverride?: string
): string {
  const trimmed = modelOverride?.trim();
  if (trimmed) return remapRetiredSearchPreviewModel(normalizeQwenModelId(trimmed));
  const fromProvider = provider?.webSearchModel?.trim();
  if (fromProvider) return remapRetiredSearchPreviewModel(normalizeQwenModelId(fromProvider));
  return DEFAULT_WEB_SEARCH_MODEL;
}

/**
 * 32×32 透明 PNG 的 data URI；用于 vision probe。
 * 通义 VL 要求宽高均 > 10，1×1 会被拒（InternalError.Algo.InvalidParameter）。
 */
const TINY_PROBE_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAGklEQVR4nO3BAQEAAACCIP+vbkhAAQAAAO8GECAAARlDNO4AAAAASUVORK5CYII=";

export function matchesVisionModel(model: string): boolean {
  const lower = model.toLowerCase();
  return VISION_MODEL_KEYWORDS.some((k) => lower.includes(k));
}

function isSearchRelayBaseUrl(baseUrl: string): boolean {
  return (
    /(^|\.)openai\.(com|azure\.com)/.test(baseUrl) ||
    /ohmygpt\.com|opapi\.win|ohmycdn\.com|hash070\.com/.test(baseUrl)
  );
}

/**
 * 极简 LLM 适配器。
 *
 * OpenAI 兼容协议：走 /v1/chat/completions。
 *   - 普通模型：常规 chat
 *   - search-preview / search-api 系列：附加 web_search_options，回包带 annotations.url_citation
 *   - 通义 / Qwen：附加 enable_search（兼容模式通常无结构化来源，靠正文 URL 兜底）
 *
 * Anthropic 兼容协议：走 /v1/messages。
 *   - 已知支持 server-side web_search 的模型：附加 tools = [{ type: "web_search_20250305" }]
 *
 * OpenAI / OhMyGPT 联网：search-preview 已下架，改走 POST /v1/responses + tools.web_search。
 * Chat Completions 上若仍有 search-preview / search-api 模型，则继续走旧路径。
 */
export class LLMAdapter {
  constructor(private provider: () => LLMProviderConfig | null) {}

  /** 参考图读图 / 视觉自检使用的模型（独立于 provider.model）。 */
  getVisionModel(modelOverride?: string): string {
    return resolveVisionModel(this.provider(), modelOverride);
  }

  /** 深度调研 / 联网检索使用的模型（独立于 provider.model）。 */
  getWebSearchModel(modelOverride?: string): string {
    return resolveWebSearchModel(this.provider(), modelOverride);
  }

  /**
   * 检测当前 provider + (可选) 指定 model 是否声明支持 web_search。
   * UI 用它决定是否显示「深度版」按钮。
   */
  detectCapabilities(modelOverride?: string): { webSearch: boolean; reason: string } {
    const p = this.provider();
    if (!p) return { webSearch: false, reason: "未配置 LLM 提供商" };
    const rawModel = modelOverride ?? p.webSearchModel?.trim() ?? p.model ?? "";
    const model = remapRetiredSearchPreviewModel(normalizeQwenModelId(rawModel)).toLowerCase();

    if (p.kind === "openai-compatible") {
      if (matchesSearchModel(model)) {
        return { webSearch: true, reason: `${model} 自带联网检索能力` };
      }
      if (usesQwenEnableSearch(p.baseUrl, rawModel, p.model)) {
        return {
          webSearch: true,
          reason: `通义/Qwen（${model || p.model}）可通过 enable_search 联网检索`
        };
      }
      if (isSearchRelayBaseUrl(p.baseUrl)) {
        const mainNote = model.includes("deepseek")
          ? `主模型 ${model} 无内置联网，`
          : "";
        return {
          webSearch: true,
          reason: `${mainNote}${p.baseUrl} 支持联网检索模型；调研阶段会自动切换`
        };
      }
      if (model.includes("deepseek")) {
        return {
          webSearch: false,
          reason:
            "DeepSeek 直连不支持内置联网检索；深度蒸馏将使用模型训练知识。需要联网请换 OhMyGPT 等中转，或改用带联网能力的模型。"
        };
      }
      return {
        webSearch: false,
        reason: `当前 baseUrl (${p.baseUrl}) 不在已知支持联网检索的清单`
      };
    }
    if (p.kind === "anthropic-compatible") {
      const known = ANTHROPIC_WEB_SEARCH_MODELS.some((m) => model.startsWith(m));
      if (known) return { webSearch: true, reason: `Anthropic ${model} 支持联网检索` };
      return {
        webSearch: false,
        reason: `Anthropic 协议下，仅 ${ANTHROPIC_WEB_SEARCH_MODELS.join("/")} 系列支持联网检索`
      };
    }
    return { webSearch: false, reason: "未知的 provider 协议" };
  }

  /**
   * 静态检测当前 provider + model 是否声明支持视觉输入。
   * UI 用它决定是否允许用户上传参考图、是否在「真实视觉测试」按钮前显示禁用态。
   */
  detectVisionCapability(modelOverride?: string): {
    vision: boolean;
    reason: string;
    visionModel: string;
    mainModel: string;
  } {
    const p = this.provider();
    if (!p) {
      return {
        vision: false,
        reason: "未配置 LLM 提供商",
        visionModel: "",
        mainModel: ""
      };
    }
    const visionModel = this.getVisionModel(modelOverride);
    const model = visionModel.toLowerCase();
    const mainModel = p.model ?? "";
    if (!model) {
      return {
        vision: false,
        reason: "未配置视觉模型",
        visionModel,
        mainModel
      };
    }
    if (matchesVisionModel(model)) {
      return {
        vision: true,
        reason: `读图模型 ${visionModel}（主模型 ${mainModel} 仅用于文本）`,
        visionModel,
        mainModel
      };
    }
    return {
      vision: false,
      reason: `读图模型 ${visionModel} 不在已知 vision 白名单（doubao-seed / gpt-4o / claude-3+ / qwen3. 等）`,
      visionModel,
      mainModel
    };
  }

  /**
   * 实测探测：发一张 32×32 透明 PNG + 「only reply 'ok'」请求，验证当前 provider/代理是否真能吃图。
   * 用于发现「声明支持 vision 但中转 strip 了 image_url」的代理。
   *
   * 返回：
   *   - ok=true  → 模型确实接受了多模态请求（response 拿到了文本）
   *   - ok=false → 网络 / 鉴权 / 代理拒绝多模态 / 模型不支持
   */
  async probeVision(modelOverride?: string): Promise<{
    ok: boolean;
    latencyMs?: number;
    reason?: string;
  }> {
    const p = this.provider();
    if (!p) return { ok: false, reason: "未配置 LLM 提供商" };
    const startedAt = Date.now();
    try {
      const r = await this.chatOnce({
        systemPrompt: "Reply with exactly the word ok in lowercase.",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this image in one word." },
              { type: "image", url: TINY_PROBE_PNG_DATA_URI, detail: "low" }
            ]
          }
        ],
        maxTokens: 16,
        stream: false,
        modelOverride: modelOverride ?? this.getVisionModel()
      });
      const latencyMs = Date.now() - startedAt;
      if (r.kind === "error") {
        return { ok: false, latencyMs, reason: r.message };
      }
      // 只要能回个非空字符串就当作真支持；个别模型对小图回 'unknown' / 'blank' 也都算 ok。
      return { ok: (r.text ?? "").length > 0, latencyMs };
    } catch (e) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        reason: e instanceof Error ? e.message : String(e)
      };
    }
  }

  /**
   * 实测探测：发一个一次性最小 search ping，看代理 / provider 是否真的返回 annotations。
   * 用于发现 OhMyGPT 这种"声称支持 search-preview 但中转 strip 了 annotations"的代理。
   *
   * 返回：
   *   - ok=true + citations.length > 0 → 真支持
   *   - ok=true + citations.length === 0 → 代理静默吞掉 annotations，UI 应当警告
   *   - 通义 enable_search：兼容模式常无结构化来源；非空正文也视为 realWebSearch
   *   - ok=false → 网络 / 鉴权问题
   */
  async probeWebSearch(modelOverride?: string): Promise<{
    ok: boolean;
    realWebSearch: boolean;
    latencyMs?: number;
    citations: number;
    reason?: string;
  }> {
    const p = this.provider();
    if (!p) return { ok: false, realWebSearch: false, citations: 0, reason: "未配置 LLM 提供商" };
    // 只对 openai-compatible 支持，因为我们只有 search-preview / enable_search 走该探测。
    // Anthropic 路径用 server-side tool，已经在 chatWithTools 里通过 tool_use 块判定。
    if (p.kind !== "openai-compatible") {
      return {
        ok: false,
        realWebSearch: false,
        citations: 0,
        reason: "实测仅支持 OpenAI 兼容协议（Anthropic 通过 tool block 判定）"
      };
    }
    const model = modelOverride ?? this.getWebSearchModel();
    const normalized = normalizeQwenModelId(model);
    const qwenPath =
      !matchesSearchModel(normalized) && usesQwenEnableSearch(p.baseUrl, normalized, p.model);
    const startedAt = Date.now();
    const r = await this.chatWithTools({
      systemPrompt: "回答时必须引用至少一个 URL 来源。",
      messages: [
        {
          role: "user",
          content: "2024 年诺贝尔物理学奖获得者是谁？给出官方公告页 URL。一句话。"
        }
      ],
      maxTokens: 200,
      stream: false,
      enableWebSearch: true,
      modelOverride: model,
      searchContextSize: "low"
    });
    const latencyMs = Date.now() - startedAt;
    if (r.kind === "error") {
      return { ok: false, realWebSearch: false, citations: 0, latencyMs, reason: r.message };
    }
    const hasText = r.text.trim().length > 0;
    return {
      ok: true,
      realWebSearch: r.citations.length > 0 || (qwenPath && hasText),
      citations: r.citations.length,
      latencyMs
    };
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs?: number; error?: string; code?: string }> {
    const p = this.provider();
    if (!p) return { ok: false, error: "未配置 LLM 提供商" };
    const startedAt = Date.now();
    try {
      const out = await this.chatOnce({
        systemPrompt: "回答 'ok'，仅一个单词。",
        messages: [{ role: "user", content: "ping" }],
        maxTokens: 4,
        stream: false
      });
      if (out.kind === "error") {
        logTestConnectionFailure(out.code, out.message);
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: describeTestConnectionError(out.code, out.message),
          code: out.code
        };
      }
      return { ok: true, latencyMs: Date.now() - startedAt };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      logTestConnectionFailure("EXCEPTION", message);
      return { ok: false, error: message };
    }
  }

  async chatOnce(req: ChatRequest): Promise<
    | { kind: "done"; text: string; finishReason: "stop" | "length" | "error" | "safety" }
    | { kind: "error"; code: string; message: string }
  > {
    const collected: string[] = [];
    let finishReason: "stop" | "length" | "error" | "safety" = "stop";
    for await (const chunk of this.chatStream({ ...req, stream: false })) {
      if (chunk.kind === "delta") collected.push(chunk.text);
      if (chunk.kind === "done") finishReason = chunk.finishReason;
      if (chunk.kind === "error") return { kind: "error", code: chunk.code, message: chunk.message };
    }
    return { kind: "done", text: collected.join(""), finishReason };
  }

  async *chatStream(req: ChatRequest): AsyncGenerator<ChatChunk> {
    const provider = this.provider();
    if (!provider) {
      yield { kind: "error", code: "NO_PROVIDER", message: "未配置 LLM 提供商" };
      return;
    }
    if (provider.kind === "openai-compatible") {
      yield* this.callOpenAI(provider, req);
      return;
    }
    if (provider.kind === "anthropic-compatible") {
      yield* this.callAnthropic(provider, req);
      return;
    }
    yield { kind: "error", code: "UNSUPPORTED_PROVIDER", message: `不支持的提供商：${(provider as { kind: string }).kind}` };
  }

  private async *callOpenAI(p: LLMProviderConfig, req: ChatRequest): AsyncGenerator<ChatChunk> {
    const url = chatCompletionsUrl(p);
    const model = normalizeQwenModelId(req.modelOverride ?? p.model);
    const isSearch = matchesSearchModel(model);
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: req.systemPrompt },
        ...req.messages.map((m) => ({
          role: m.role,
          content: toOpenAIContent(m.content)
        }))
      ],
      max_tokens: req.maxTokens ?? p.defaultMaxTokens ?? 800,
      stream: req.stream
    };
    // search-preview 模型不支持 temperature / top_p / tools 等参数，必须省略
    if (!isSearch) {
      body.temperature = req.temperature ?? p.defaultTemperature ?? 0.7;
    }
    // DeepSeek V4：允许关闭 thinking，避免推理吃光 token 后正文为空
    if (req.thinking && modelSupportsThinkingToggle(model)) {
      body.thinking = { type: req.thinking };
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${p.apiKey}`
        },
        body: JSON.stringify(body),
        signal: mergeChatFetchSignal(req.signal)
      });
    } catch (e) {
      const isTimeout = e instanceof Error && (e.name === "TimeoutError" || e.message.includes("timeout"));
      yield {
        kind: "error",
        code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        message: logFetchFailure(url, e)
      };
      return;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      yield { kind: "error", code: mapHttpToCode(res.status), message: text.slice(0, 500) };
      return;
    }

    if (!req.stream) {
      const json = (await res.json()) as {
        choices?: Array<{
          message?: { content?: string | null; reasoning_content?: string | null };
          finish_reason?: string;
        }>;
      };
      const message = json.choices?.[0]?.message;
      const text = message?.content ?? "";
      const reasoningLen = (message?.reasoning_content ?? "").length;
      const fr = mapFinishReason(json.choices?.[0]?.finish_reason);
      if (!String(text).trim() && (fr === "length" || reasoningLen > 0)) {
        yield {
          kind: "error",
          code: "REASONING_BUDGET_EXHAUSTED",
          message:
            reasoningLen > 0
              ? `推理耗尽 token（reasoning ${reasoningLen} 字，正文为空，finish_reason=${fr}）。结构化任务请关闭 thinking 或增大 max_tokens。`
              : `模型返回空正文（finish_reason=${fr}）`
        };
        return;
      }
      yield { kind: "delta", text: String(text) };
      yield { kind: "done", finishReason: fr };
      return;
    }

    yield* parseSSE(res, (data) => {
      if (data === "[DONE]") return { kind: "done", finishReason: "stop" };
      try {
        const json = JSON.parse(data) as {
          choices?: Array<{ delta?: { content?: string }; finish_reason?: string }>;
        };
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) return { kind: "delta", text: delta };
        const fr = json.choices?.[0]?.finish_reason;
        if (fr) return { kind: "done", finishReason: mapFinishReason(fr) };
      } catch {
        // ignore
      }
      return null;
    });
  }

  private async *callAnthropic(p: LLMProviderConfig, req: ChatRequest): AsyncGenerator<ChatChunk> {
    const url = trimRightSlash(p.baseUrl) + "/v1/messages";
    const body = {
      model: req.modelOverride ?? p.model,
      system: req.systemPrompt,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: toAnthropicContent(m.content)
      })),
      temperature: req.temperature ?? p.defaultTemperature ?? 0.7,
      max_tokens: req.maxTokens ?? p.defaultMaxTokens ?? 800,
      stream: req.stream
    };

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": p.apiKey
        },
        body: JSON.stringify(body),
        signal: mergeChatFetchSignal(req.signal)
      });
    } catch (e) {
      const isTimeout = e instanceof Error && (e.name === "TimeoutError" || e.message.includes("timeout"));
      yield {
        kind: "error",
        code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        message: logFetchFailure(url, e)
      };
      return;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      yield { kind: "error", code: mapHttpToCode(res.status), message: text.slice(0, 500) };
      return;
    }

    if (!req.stream) {
      const json = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
        stop_reason?: string;
      };
      const text = (json.content ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join("");
      yield { kind: "delta", text };
      yield { kind: "done", finishReason: mapFinishReason(json.stop_reason) };
      return;
    }

    yield* parseSSE(res, (data) => {
      try {
        const json = JSON.parse(data) as {
          type?: string;
          delta?: { type?: string; text?: string };
          message?: { stop_reason?: string };
        };
        if (json.type === "content_block_delta" && json.delta?.type === "text_delta" && json.delta.text) {
          return { kind: "delta", text: json.delta.text };
        }
        if (json.type === "message_stop") {
          return { kind: "done", finishReason: "stop" };
        }
      } catch {
        // ignore
      }
      return null;
    });
  }

  /**
   * 带联网搜索的一次性问答（非流式）。
   * 路由规则：
   *   1) enableWebSearch=false → 普通 chatOnce
   *   2) 仍叫 search-preview / search-api 的模型 → Chat Completions + web_search_options
   *   3) 通义 / Qwen → enable_search 路径
   *   4) gpt-4o / gpt-5.x → Responses API + tools.web_search（OhMyGPT / OpenAI 现用路径）
   *   5) Anthropic + 已知 web_search 模型 → server-side web_search tool
   *   6) 其他 → error。联网调研不能静默降级为普通 chat。
   */
  async chatWithTools(req: ChatWithToolsRequest): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const provider = this.provider();
    if (!provider) {
      return { kind: "error", code: "NO_PROVIDER", message: "未配置 LLM 提供商", toolEvents: [] };
    }

    const wantsSearch = req.enableWebSearch === true;
    if (!wantsSearch) {
      return this.fallbackChatOnce(req);
    }

    if (provider.kind === "openai-compatible") {
      const model = remapRetiredSearchPreviewModel(
        normalizeQwenModelId(req.modelOverride ?? provider.model)
      );
      if (matchesSearchModel(model)) {
        return this.openAISearchPreview(provider, model, req);
      }
      if (usesQwenEnableSearch(provider.baseUrl, model, provider.model)) {
        return this.dashScopeEnableSearch(provider, model, req);
      }
      if (usesResponsesWebSearch(model)) {
        return this.openAIResponsesWebSearch(provider, model, req);
      }
      return {
        kind: "error",
        code: "WEB_SEARCH_UNSUPPORTED_MODEL",
        message:
          `已要求联网搜索，但模型 ${model} 不能走 Responses web_search，也不是通义 enable_search 路径。` +
          `请把调研模型改为 gpt-4o-mini / gpt-4o / gpt-5.6-luna，` +
          `或使用通义 qwen-plus / qwen3.7-plus 等，` +
          `或换支持 server-side web_search 的 Anthropic 模型。`,
        toolEvents: []
      };
    }

    if (provider.kind === "anthropic-compatible") {
      // OpenAI 的 search-preview 研究模型只适用于 openai-compatible。
      // Anthropic 必须使用 provider.model，否则 UI 默认 researchModel 会把 Claude 路径误导到
      // gpt-4o-mini-search-preview 这个不存在的 Anthropic 模型名。
      const model = provider.model;
      const isKnownAnthropic = ANTHROPIC_WEB_SEARCH_MODELS.some((m) =>
        model.toLowerCase().startsWith(m)
      );
      if (isKnownAnthropic) {
        return this.anthropicChatWithTools(provider, model, req);
      }
      return {
        kind: "error",
        code: "WEB_SEARCH_UNSUPPORTED_MODEL",
        message:
          `已要求联网搜索，但 Anthropic 模型 ${model} 不在 server-side web_search 白名单。` +
          `请换 claude-sonnet-4 / claude-opus-4 / claude-3-5-sonnet 等支持 web_search 的模型。`,
        toolEvents: []
      };
    }

    return {
      kind: "error",
      code: "UNSUPPORTED_PROVIDER",
      message: "当前 provider 不支持工具调用",
      toolEvents: []
    };
  }

  /**
   * OpenAI Responses API + tools.web_search。
   * search-preview 下架后，OhMyGPT / OpenAI 官方用这条路径做真实联网。
   */
  private async openAIResponsesWebSearch(
    p: LLMProviderConfig,
    model: string,
    req: ChatWithToolsRequest
  ): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const url = responsesUrl(p);
    const input = req.messages.map((m) => ({
      role: m.role,
      content: typeof m.content === "string" ? m.content : toOpenAIContent(m.content)
    }));
    const body: Record<string, unknown> = {
      model,
      instructions: req.systemPrompt,
      input,
      tools: [{ type: "web_search" }],
      store: false
    };
    if (req.maxTokens) body.max_output_tokens = req.maxTokens;

    const startedAt = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${p.apiKey}`
        },
        body: JSON.stringify(body),
        signal: mergeChatFetchSignal(req.signal)
      });
    } catch (e) {
      const httpDt = Date.now() - startedAt;
      const isTimeout =
        e instanceof Error && (e.name === "TimeoutError" || e.message.includes("timeout"));
      const message = logFetchFailure(url, e);
      logSearchCall({
        requestId: req.requestLabel,
        phase: "first",
        url,
        model,
        contextSize: req.searchContextSize ?? "medium",
        httpStatus: 0,
        httpDt,
        ok: false,
        errorPreview: "NETWORK: " + message
      });
      return {
        kind: "error",
        code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        message,
        toolEvents: []
      };
    }

    const httpDt = Date.now() - startedAt;
    const rawText = await res.text().catch(() => "");
    if (!res.ok) {
      logSearchCall({
        requestId: req.requestLabel,
        phase: "first",
        url,
        model,
        contextSize: req.searchContextSize ?? "medium",
        httpStatus: res.status,
        httpDt,
        ok: false,
        errorPreview: rawText.slice(0, 200)
      });
      return {
        kind: "error",
        code: mapHttpToCode(res.status),
        message: rawText.slice(0, 800) || `HTTP ${res.status}`,
        toolEvents: []
      };
    }

    let json: unknown = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      logSearchCall({
        requestId: req.requestLabel,
        phase: "first",
        url,
        model,
        contextSize: req.searchContextSize ?? "medium",
        httpStatus: res.status,
        httpDt,
        ok: false,
        errorPreview: "BAD_JSON: " + rawText.slice(0, 200)
      });
      return {
        kind: "error",
        code: "BAD_RESPONSE",
        message: "Responses web_search 响应不可解析",
        toolEvents: []
      };
    }

    const parsed = parseOpenAIResponses(json);
    const toolEvents: ToolEvent[] = [];
    if (parsed.usedSearch || parsed.citations.length > 0) {
      toolEvents.push({ kind: "tool_start", tool: "web_search" });
      toolEvents.push({
        kind: "tool_end",
        tool: "web_search",
        sources: parsed.citations
      });
    }
    logSearchCall({
      requestId: req.requestLabel,
      phase: "first",
      url,
      model,
      contextSize: req.searchContextSize ?? "medium",
      httpStatus: res.status,
      httpDt,
      ok: true,
      messageKeys: parsed.outputTypes,
      annotationsRaw: parsed.citations.length,
      citationsFromAnnotations: parsed.citations.length,
      finalCitations: parsed.citations.length,
      textLen: parsed.text.length,
      verdict:
        parsed.citations.length > 0
          ? "OK_ANNOTATIONS"
          : parsed.text
            ? "EMPTY_CITATIONS"
            : "EMPTY_BODY"
    });
    return {
      kind: "done",
      text: parsed.text,
      finishReason: "stop",
      toolEvents,
      citations: parsed.citations
    };
  }

  /** 普通 chatOnce 包成 ChatWithToolsResult / Error 形态。 */
  private async fallbackChatOnce(
    req: ChatRequest
  ): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const r = await this.chatOnce(req);
    if (r.kind === "error") {
      return { kind: "error", code: r.code, message: r.message, toolEvents: [] };
    }
    return { kind: "done", text: r.text, finishReason: r.finishReason, toolEvents: [], citations: [] };
  }

  /**
   * 通义百炼 OpenAI 兼容：body 加 enable_search（+ forced_search）。
   * 兼容模式通常不返回结构化 search_info，靠正文 URL 与 toolEvents 标记真实联网意图。
   */
  private async dashScopeEnableSearch(
    p: LLMProviderConfig,
    model: string,
    req: ChatWithToolsRequest
  ): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const url = chatCompletionsUrl(p);
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: req.systemPrompt },
        ...req.messages.map((m) => ({
          role: m.role,
          content: toOpenAIContent(m.content)
        }))
      ],
      max_tokens: req.maxTokens ?? p.defaultMaxTokens ?? 3500,
      stream: false,
      temperature: req.temperature ?? p.defaultTemperature ?? 0.7,
      enable_search: true,
      search_options: {
        forced_search: true
      }
    };

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${p.apiKey}`
        },
        body: JSON.stringify(body),
        signal: mergeChatFetchSignal(req.signal)
      });
    } catch (e) {
      const isTimeout =
        e instanceof Error && (e.name === "TimeoutError" || e.message.includes("timeout"));
      return {
        kind: "error",
        code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        message: logFetchFailure(url, e),
        toolEvents: []
      };
    }

    const rawText = await res.text().catch(() => "");
    if (!res.ok) {
      return {
        kind: "error",
        code: mapHttpToCode(res.status),
        message: rawText.slice(0, 800) || `HTTP ${res.status}`,
        toolEvents: []
      };
    }

    let json: {
      choices?: Array<{
        message?: { content?: string };
        finish_reason?: string;
      }>;
    } | null = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      return {
        kind: "error",
        code: "BAD_RESPONSE",
        message: "通义 enable_search 响应不可解析",
        toolEvents: []
      };
    }

    const choice = json?.choices?.[0];
    const text = choice?.message?.content ?? "";
    const finishReason = mapFinishReason(choice?.finish_reason);
    const citations = extractInlineUrls(text);
    // 强制搜成功后即使无 URL，也标记 tool 事件，避免上层把深度调研当成未联网。
    const toolEvents: ToolEvent[] = [
      { kind: "tool_start", tool: "web_search" },
      { kind: "tool_end", tool: "web_search", sources: citations }
    ];
    return {
      kind: "done",
      text,
      finishReason,
      toolEvents,
      citations
    };
  }

  /**
   * OpenAI 内置联网模型（gpt-4o-mini-search-preview / gpt-4o-search-preview / gpt-5-search-api）：
   *   POST /v1/chat/completions
   *   body 加 web_search_options: { search_context_size: "low|medium|high" }
   *   model 自带搜索，不传 tools。回包：
   *     choices[0].message.content    → 正文
   *     choices[0].message.annotations → [{ type:"url_citation", url_citation:{url,title} }]
   * 这一类模型不支持 temperature / top_p / tools，body 中省略。
   *
   * 已验证的失败模式（scripts/debug/debug-research-prompts.mjs）：
   *   在 819 tokens 的「长任务式 system prompt」下，OhMyGPT/OpenAI 中转的
   *   search-preview 模型经常**跳过搜索直接靠训练知识硬编**——HTTP 200、
   *   annotations=[]、正文也没有任何 URL，1255 tokens 的回答完全是编的。
   *
   * 修复策略（两层）：
   *   1) prompt 层在 packages/prompts/research-agents.ts 顶部加强指令 + 候选 query
   *      （让模型一开始就调用 web_search）。
   *   2) 适配器层：首次拿不到 citations 时，用**短 query** 重问一次——
   *      把 user 最后一条短指令重写为"请用 web_search 查 X 的 Y，给 5 个真实 URL"，
   *      实测短指令命中率显著高于长任务式。
   */
  private async openAISearchPreview(
    p: LLMProviderConfig,
    model: string,
    req: ChatWithToolsRequest
  ): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const requestId = (req.requestLabel ?? "anon") + "#" + ((Math.random() * 1e6) | 0).toString(36);
    const first = await this.callOpenAISearchOnce(
      p,
      model,
      req,
      req.searchContextSize ?? "medium",
      requestId,
      "first"
    );
    if (first.kind === "error") return first;
    if (first.citations.length > 0 || !first.text) return first;

    // 没拿到任何来源：用更短、更直接的 query 重问一次（context 降到 low 加快重试）。
    // 这个变体的命中率显著高，因为 short query 触发 search-preview 模型 query
    // 改写为"搜索 query"的概率高，而长 task prompt 容易被改写为"任务规划"路径。
    const shortReask = buildShortReaskMessages(req);
    if (!shortReask) return first;
    const retry = await this.callOpenAISearchOnce(
      p,
      model,
      { ...req, messages: shortReask },
      "low",
      requestId,
      "retry-short-reask"
    );
    if (retry.kind === "error") return first;
    if (retry.citations.length > 0) {
      // 用 retry 的 citations，但把首次的长 markdown 留住作为最终正文——
      // 因为 short reask 只产出 5 个 URL，第一次的报告才是用户要看的内容。
      // 把 retry citations 合并到 first.citations，让 toolEvents 反映到 UI。
      const merged = new Set<string>([...first.citations, ...retry.citations]);
      const allCites = Array.from(merged);
      return {
        kind: "done",
        text: first.text + buildCitationFooter(retry.citations),
        finishReason: first.finishReason,
        toolEvents: [
          { kind: "tool_start", tool: "web_search" },
          { kind: "tool_end", tool: "web_search", sources: allCites }
        ],
        citations: allCites
      };
    }
    // 第二次仍空：返回首次结果，上层会把 webSearchUsed=false 当低可信处理。
    return first;
  }

  private async callOpenAISearchOnce(
    p: LLMProviderConfig,
    model: string,
    req: ChatWithToolsRequest,
    contextSize: "low" | "medium" | "high",
    requestId?: string,
    phase: "first" | "retry-short-reask" = "first"
  ): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const url = chatCompletionsUrl(p);
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: req.systemPrompt },
        ...req.messages.map((m) => ({
          role: m.role,
          content: toOpenAIContent(m.content)
        }))
      ],
      max_tokens: req.maxTokens ?? p.defaultMaxTokens ?? 3500,
      stream: false,
      web_search_options: {
        search_context_size: contextSize
      }
    };

    const startedAt = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${p.apiKey}`
        },
        body: JSON.stringify(body),
        signal: mergeChatFetchSignal(req.signal)
      });
    } catch (e) {
      const httpDt = Date.now() - startedAt;
      const isTimeout = e instanceof Error && (e.name === "TimeoutError" || e.message.includes("timeout"));
      const message = logFetchFailure(url, e);
      logSearchCall({
        requestId,
        phase,
        url,
        model,
        contextSize,
        httpStatus: 0,
        httpDt,
        ok: false,
        errorPreview: "NETWORK: " + message
      });
      return {
        kind: "error",
        code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        message,
        toolEvents: []
      };
    }

    const httpDt = Date.now() - startedAt;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logSearchCall({
        requestId,
        phase,
        url,
        model,
        contextSize,
        httpStatus: res.status,
        httpDt,
        ok: false,
        errorPreview: text.slice(0, 200)
      });
      return { kind: "error", code: mapHttpToCode(res.status), message: text.slice(0, 800), toolEvents: [] };
    }

    const rawText = await res.text().catch(() => "");
    let json: {
      choices?: Array<{
        message?: {
          content?: string;
          annotations?: Array<{
            type?: string;
            url_citation?: { url?: string; title?: string };
            // 也兼容部分实现把 url/title 直接平铺的写法
            url?: string;
            title?: string;
          }>;
        };
        finish_reason?: string;
      }>;
    } | null = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      logSearchCall({
        requestId,
        phase,
        url,
        model,
        contextSize,
        httpStatus: res.status,
        httpDt,
        ok: false,
        errorPreview: "BAD_JSON: " + rawText.slice(0, 200)
      });
      return { kind: "error", code: "BAD_RESPONSE", message: "search-preview 响应不可解析", toolEvents: [] };
    }
    if (!json) {
      return { kind: "error", code: "BAD_RESPONSE", message: "search-preview 响应不可解析", toolEvents: [] };
    }

    const choice = json.choices?.[0];
    const text = choice?.message?.content ?? "";
    const finishReason = mapFinishReason(choice?.finish_reason);
    const annRaw = choice?.message?.annotations ?? [];
    const messageKeys = choice?.message ? Object.keys(choice.message) : [];
    const citations = new Set<string>();
    for (const ann of annRaw) {
      const url1 = ann.url_citation?.url ?? ann.url;
      if (typeof url1 === "string" && url1.length > 0) citations.add(url1);
    }
    const citationsFromAnnotations = citations.size;
    // 部分中转完全不给 annotations，但模型在正文里用 Markdown 链接形式写了 URL。
    // 兜底：把正文里裸露的 http(s)://... 也收为引用，让 webSearchUsed 不至于错判为 false。
    if (citations.size === 0 && text.length > 0) {
      for (const u of extractInlineUrls(text)) citations.add(u);
    }
    const citationsFromInline = citations.size - citationsFromAnnotations;
    const toolEvents: ToolEvent[] = [];
    if (citations.size > 0) {
      toolEvents.push({ kind: "tool_start", tool: "web_search" });
      toolEvents.push({ kind: "tool_end", tool: "web_search", sources: Array.from(citations) });
    }
    logSearchCall({
      requestId,
      phase,
      url,
      model,
      contextSize,
      httpStatus: res.status,
      httpDt,
      ok: true,
      messageKeys,
      annotationsRaw: annRaw.length,
      citationsFromAnnotations,
      citationsFromInline,
      finalCitations: citations.size,
      textLen: text.length,
      verdict:
        citations.size > 0
          ? citationsFromAnnotations > 0
            ? "OK_ANNOTATIONS"
            : "OK_INLINE_FALLBACK"
          : text.length > 0
            ? "EMPTY_CITATIONS"
            : "EMPTY_BODY"
    });
    return {
      kind: "done",
      text,
      finishReason,
      toolEvents,
      citations: Array.from(citations)
    };
  }

  /**
   * Anthropic Messages API + 服务端 web_search 工具：
   *   POST /v1/messages
   *   tools: [{ type: "web_search_20250305", name: "web_search", max_uses: N }]
   * Claude 在服务端完成搜索 → 返回 server_tool_use + web_search_tool_result + text 块。
   */
  private async anthropicChatWithTools(
    p: LLMProviderConfig,
    model: string,
    req: ChatWithToolsRequest
  ): Promise<ChatWithToolsResult | ChatWithToolsError> {
    const url = trimRightSlash(p.baseUrl) + "/v1/messages";
    const body = {
      model,
      system: req.systemPrompt,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: toAnthropicContent(m.content)
      })),
      temperature: req.temperature ?? p.defaultTemperature ?? 0.5,
      max_tokens: req.maxTokens ?? p.defaultMaxTokens ?? 3500,
      tools: [
        {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: req.maxToolCalls ?? 8
        }
      ]
    };

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": p.apiKey
        },
        body: JSON.stringify(body),
        signal: mergeChatFetchSignal(req.signal)
      });
    } catch (e) {
      const isTimeout = e instanceof Error && (e.name === "TimeoutError" || e.message.includes("timeout"));
      return {
        kind: "error",
        code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        message: logFetchFailure(url, e),
        toolEvents: []
      };
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { kind: "error", code: mapHttpToCode(res.status), message: text.slice(0, 500), toolEvents: [] };
    }

    const json = (await res.json().catch(() => null)) as {
      content?: Array<{
        type?: string;
        text?: string;
        name?: string;
        input?: { query?: string };
        tool_use_id?: string;
        content?: Array<{ type?: string; url?: string; title?: string }>;
        citations?: Array<{ url?: string; title?: string }>;
      }>;
      stop_reason?: string;
    } | null;

    if (!json) {
      return { kind: "error", code: "BAD_RESPONSE", message: "Anthropic 响应不可解析", toolEvents: [] };
    }

    const toolEvents: ToolEvent[] = [];
    const citations = new Set<string>();
    let text = "";

    for (const block of json.content ?? []) {
      if (block.type === "server_tool_use" && block.name === "web_search") {
        toolEvents.push({ kind: "tool_start", tool: "web_search", query: block.input?.query });
        continue;
      }
      if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
        const urls: string[] = [];
        for (const r of block.content) {
          if (typeof r.url === "string") {
            urls.push(r.url);
            citations.add(r.url);
          }
        }
        toolEvents.push({ kind: "tool_end", tool: "web_search", sources: urls });
        continue;
      }
      if (block.type === "text" && typeof block.text === "string") {
        text += block.text;
        for (const c of block.citations ?? []) {
          if (typeof c.url === "string") citations.add(c.url);
        }
      }
    }

    if (req.enableWebSearch && toolEvents.length === 0 && citations.size === 0) {
      return {
        kind: "error",
        code: "WEB_SEARCH_NOT_CONFIRMED",
        message:
          "Anthropic 响应中没有 server_tool_use/web_search_tool_result/citations，无法确认真实联网。请确认模型与 baseUrl 支持 server-side web_search。",
        toolEvents: []
      };
    }

    return {
      kind: "done",
      text,
      finishReason: mapFinishReason(json.stop_reason),
      toolEvents,
      citations: Array.from(citations)
    };
  }
}

/** 模型名是否命中「自带联网」关键字（search-preview / search-api）。 */
function matchesSearchModel(model: string): boolean {
  const lower = model.toLowerCase();
  return OPENAI_SEARCH_MODEL_KEYWORDS.some((k) => lower.includes(k));
}

/** gpt-4o / gpt-5 系走 Responses API 的 web_search 工具。 */
function usesResponsesWebSearch(model: string): boolean {
  const m = model.toLowerCase();
  if (matchesSearchModel(m)) return false;
  return (
    m.startsWith("gpt-4o") ||
    m.startsWith("gpt-4.1") ||
    m.startsWith("gpt-5")
  );
}

function parseOpenAIResponses(json: unknown): {
  text: string;
  citations: string[];
  usedSearch: boolean;
  outputTypes: string[];
} {
  const citations = new Set<string>();
  const outputTypes: string[] = [];
  let text = "";
  let usedSearch = false;
  if (!json || typeof json !== "object") {
    return { text, citations: [], usedSearch, outputTypes };
  }
  const root = json as {
    output_text?: unknown;
    output?: Array<{
      type?: string;
      content?: Array<{
        type?: string;
        text?: string;
        annotations?: Array<{ type?: string; url?: string; url_citation?: { url?: string } }>;
      }>;
    }>;
  };
  if (typeof root.output_text === "string") text = root.output_text;
  for (const item of root.output ?? []) {
    if (item?.type) outputTypes.push(item.type);
    if (item?.type === "web_search_call") usedSearch = true;
    if (item?.type !== "message") continue;
    for (const part of item.content ?? []) {
      if (part?.type !== "output_text" || typeof part.text !== "string") continue;
      if (!text) text = part.text;
      for (const ann of part.annotations ?? []) {
        const url = ann.url ?? ann.url_citation?.url;
        if (typeof url === "string" && url.length > 0) citations.add(url);
      }
    }
  }
  if (citations.size === 0 && text.length > 0) {
    for (const u of extractInlineUrls(text)) citations.add(u);
  }
  return { text, citations: Array.from(citations), usedSearch, outputTypes };
}

/** 从正文捞 http(s) URL，最多 6 条。 */
function extractInlineUrls(text: string): string[] {
  if (!text) return [];
  const urlRegex = /https?:\/\/[^\s)\]\u4e00-\u9fff，。；：、！？]+/g;
  const matches = text.match(urlRegex) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const u of matches) {
    const cleaned = u.replace(/[\]\)\.，。；：、]+$/, "");
    if (cleaned.length <= 8 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * 把内部统一的 ChatMessageContent 转成 OpenAI chat/completions 期望的格式。
 *   - 字符串 → 直接返回（最常见路径，保持向后兼容）
 *   - 多模态数组 → [{type:'text',text}, {type:'image_url',image_url:{url,detail}}]
 */
function toOpenAIContent(content: ChatMessageContent): unknown {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    return {
      type: "image_url",
      image_url: { url: part.url, detail: part.detail ?? "auto" }
    };
  });
}

/**
 * 把内部统一的 ChatMessageContent 转成 Anthropic /v1/messages 期望的格式。
 *   - 字符串 → 仍然包成 [{type:'text',text}]，避免 system + multimodal mix 时的边界 case
 *   - 多模态 → [{type:'text',text}, {type:'image',source:{type:'base64'|'url',...}}]
 */
function toAnthropicContent(content: ChatMessageContent): unknown {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    const url = part.url;
    if (url.startsWith("data:")) {
      // data:image/png;base64,xxxx
      const m = /^data:([^;]+);base64,(.*)$/.exec(url);
      if (m) {
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: m[1],
            data: m[2]
          }
        };
      }
    }
    return {
      type: "image",
      source: {
        type: "url",
        url
      }
    };
  });
}

/**
 * 把 baseUrl 与 /v1/chat/completions 拼起来，兼容两种用户配置：
 *   - baseUrl = https://api.openai.com           → /v1/chat/completions
 *   - baseUrl = https://api.ohmygpt.com/v1       → /chat/completions
 *   - baseUrl 末尾带 / 也要去掉
 */
function chatCompletionsUrl(p: LLMProviderConfig): string {
  const trimmed = trimRightSlash(p.baseUrl);
  return /\/v\d+$/.test(trimmed) ? trimmed + "/chat/completions" : trimmed + "/v1/chat/completions";
}

function responsesUrl(p: LLMProviderConfig): string {
  const trimmed = trimRightSlash(p.baseUrl);
  return /\/v\d+$/.test(trimmed) ? trimmed + "/responses" : trimmed + "/v1/responses";
}

/**
 * 把 messages 改写成「短 query 重问」用于 search-preview 失败重试。
 *
 * 取最后一条 user message，提取其中的人物名（如果有 `「XX」` 或 `「XX」「YY」` 这种结构），
 * 把整段 user 替换成短指令式："请用 web_search 查 XX 的相关资料，给我 5 个真实可访问的 URL 来源。"
 *
 * 短指令的命中率显著高于长任务式（实测 3/3 vs 0/3，见 scripts/debug/debug-prompt-shape.mjs）。
 * 同时把 system prompt 也缩短为单句"必须用 web_search"，避免长 system 再次诱导模型走训练知识。
 */
function buildShortReaskMessages(
  req: ChatWithToolsRequest
): ChatWithToolsRequest["messages"] | null {
  const lastUser = req.messages.slice().reverse().find((m) => m.role === "user");
  if (!lastUser || typeof lastUser.content !== "string") return null;
  // 提取「」中第一个引文（人物名）
  const m = lastUser.content.match(/「([^」]+)」/);
  const characterName = m?.[1]?.trim();
  // 提取角色维度（例如「碎片表达与风格」「人物时间线」），多用作搜索方向
  const dimMatches = Array.from(lastUser.content.matchAll(/「([^」]+)」/g));
  const dim = dimMatches.length >= 2 ? dimMatches[1]?.[1]?.trim() : undefined;
  if (!characterName) return null;
  const askParts = [
    `请用 web_search 查询「${characterName}」` +
      (dim ? `在「${dim}」维度上` : "") +
      "的真实资料：",
    "1. 调用 web_search 至少 2 次（中英文各一次）。",
    "2. 在回答末尾用 Markdown 无序列表给我 **5 个真实可访问的 URL**，每个 URL 配一句话说明。",
    "3. 严禁伪造 URL；如果某条搜索没结果，写「无可用来源」而不是编。"
  ];
  return [{ role: "user", content: askParts.join("\n") }];
}

/** 把 retry 拿到的 citations 追加到首次正文末尾，作为「补充来源」section。 */
function buildCitationFooter(citations: string[]): string {
  if (citations.length === 0) return "";
  const lines = ["", "", "## 补充来源（重试搜索）"];
  for (const u of citations.slice(0, 8)) {
    lines.push(`- ${u}`);
  }
  return lines.join("\n");
}

interface SearchCallLog {
  requestId?: string;
  phase: "first" | "retry-short-reask";
  url: string;
  model: string;
  contextSize: "low" | "medium" | "high";
  httpStatus: number;
  httpDt: number;
  ok: boolean;
  messageKeys?: string[];
  annotationsRaw?: number;
  citationsFromAnnotations?: number;
  citationsFromInline?: number;
  finalCitations?: number;
  textLen?: number;
  errorPreview?: string;
  verdict?:
    | "OK_ANNOTATIONS"
    | "OK_INLINE_FALLBACK"
    | "EMPTY_CITATIONS"
    | "EMPTY_BODY";
}

/**
 * 把每次 search-preview HTTP 调用的关键信号打到主进程控制台。
 *
 * 用户报「联网失败」时，让用户复制这些日志一行就能定位是哪一层吃掉了数据：
 *   - http_status 500/429/403/400  → 中转挂了 / 限流 / 鉴权
 *   - verdict=EMPTY_CITATIONS      → 中转吞 annotations 或模型没搜索
 *   - verdict=OK_INLINE_FALLBACK   → 中转吞 annotations 但模型给了内联 URL，被我们捞回来了
 *   - verdict=OK_ANNOTATIONS       → 正常路径
 */
/**
 * 日志输出双通道：
 *   - dev 终端能立刻看到；
 *   - 同时调 electron-log（如果可用）→ 写入 %APPDATA%/Bailin/logs/main.log，
 *     用户可直接发我文件诊断"调研失败"现场。
 *
 * electron-log 必须 lazy import：本文件也被独立 verify 脚本 require，
 * 那种情境下没有 Electron app 实例，不能在模块顶层 import 否则报错。
 */
let cachedLogger: { info: (s: string) => void; warn: (s: string) => void } | null = null;
function getElectronLog():
  | { info: (s: string) => void; warn: (s: string) => void }
  | null {
  if (cachedLogger) return cachedLogger;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const mod = require("electron-log/main") as {
      info: (s: string) => void;
      warn: (s: string) => void;
    };
    cachedLogger = mod;
    return cachedLogger;
  } catch {
    return null;
  }
}

function logSearchCall(info: SearchCallLog): void {
  const tag = `[LLM.search-preview]`;
  const head = `${tag} ${info.requestId ?? "-"} phase=${info.phase} model=${info.model} ctx=${info.contextSize} http=${info.httpStatus} dt=${info.httpDt}ms`;
  const elog = getElectronLog();
  if (!info.ok) {
    const line = `${head} FAIL err="${info.errorPreview ?? ""}"`;
    console.warn(line);
    elog?.warn(line);
    return;
  }
  const parts = [
    `keys=[${(info.messageKeys ?? []).join(",")}]`,
    `annRaw=${info.annotationsRaw ?? 0}`,
    `citAnn=${info.citationsFromAnnotations ?? 0}`,
    `citInline=${info.citationsFromInline ?? 0}`,
    `citFinal=${info.finalCitations ?? 0}`,
    `textLen=${info.textLen ?? 0}`,
    `verdict=${info.verdict ?? "-"}`
  ];
  const line = `${head} ${parts.join(" ")}`;
  const isOk = info.verdict === "OK_ANNOTATIONS" || info.verdict === "OK_INLINE_FALLBACK";
  if (isOk) {
    console.log(line);
    elog?.info(line);
  } else {
    console.warn(line);
    elog?.warn(line);
  }
}

function trimRightSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

/**
 * 把 chatOnce 返回的 { code, message } 翻译成用户能看懂、能自助排查的中文提示。
 * 用户报「点击验证没反应，显示 connection failed」的根因就是这里之前完全没有把
 * 真实错误透传出去（testConnection 只返回 { ok:false }），导致无论是 401 / 网络失败 /
 * 限流哪种情况，UI 都只能显示写死的兜底文案。这里按 code 给出可执行的排查建议，
 * 同时保留原始 message，方便用户复制给开发者定位。
 */
function describeTestConnectionError(code: string, message: string): string {
  const raw = message.trim() || "(无响应内容)";
  switch (code) {
    case "AUTH_FAILED":
      return `Key 无效或未授权（HTTP 401/403）。请确认从服务商网站完整复制了 Key（不多不少一个字符），且该 Key 已开通所选模型的权限。原始响应：${raw}`;
    case "RATE_LIMITED":
      return `请求被限流（HTTP 429），通常是账户余额不足或请求过于频繁。请前往服务商控制台确认余额后重试。原始响应：${raw}`;
    case "PROVIDER_ERROR":
      return `服务商接口返回错误（HTTP 5xx），可能是对方服务暂时不可用。请稍后重试；若持续出现请联系服务商。原始响应：${raw}`;
    case "NETWORK_ERROR":
      return `无法连接到服务器。请检查网络连接是否正常，是否有代理/VPN 未生效，以及杀毒软件、防火墙或安全卫士类软件是否拦截了本应用的 HTTPS 请求。原始错误：${raw}`;
    case "TIMEOUT":
      return raw;
    default:
      return `${code}: ${raw}`;
  }
}

/**
 * 「验证 Key 与主模型」失败时打日志：main.log 里如果没有 [LLM.testConnection] 记录，
 * 说明请求根本没发出去（比如 provider 未配置）；如果有记录，code/message 就是诊断依据。
 * 用户反馈问题时，让他们发 %APPDATA%/Bailin/logs/main.log 就能一眼看出失败原因。
 */
function logTestConnectionFailure(code: string, message: string): void {
  const line = `[LLM.testConnection] FAIL code=${code} msg="${message.slice(0, 300)}"`;
  console.warn(line);
  getElectronLog()?.warn(line);
}

function mapHttpToCode(status: number): string {
  if (status === 401 || status === 403) return "AUTH_FAILED";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "PROVIDER_ERROR";
  return "HTTP_" + status;
}

function mapFinishReason(raw: string | null | undefined): "stop" | "length" | "error" | "safety" {
  switch (raw) {
    case "stop":
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "content_filter":
    case "safety":
      return "safety";
    default:
      return "stop";
  }
}

async function* parseSSE(
  res: Response,
  mapper: (data: string) => ChatChunk | null
): AsyncGenerator<ChatChunk> {
  if (!res.body) {
    yield { kind: "error", code: "EMPTY_RESPONSE", message: "no body" };
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const payload = t.slice(5).trim();
      if (!payload) continue;
      const chunk = mapper(payload);
      if (chunk) yield chunk;
      if (chunk?.kind === "done") return;
    }
  }
  yield { kind: "done", finishReason: "stop" };
}
