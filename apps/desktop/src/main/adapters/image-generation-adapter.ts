import type { LLMProviderConfig } from "../../shared/ipc-contract.js";

/**
 * 图像生成适配器：为 hatch-pet 主路径提供生图能力。
 *
 * 三档预设：economy / standard / premium。
 *   - economy   预览 / 失败重试；优先选 GPT Image Mini / FLUX Schnell 等低价模型
 *   - standard  默认；指令跟随稳定、质量与成本平衡（如 gpt-image / seedream lite）
 *   - premium   最终成品；纸面质量最高（如 nano-banana-pro / gpt-image high）
 *
 * 默认对接 OpenAI 兼容 Images API：
 *   POST /v1/images/generations
 *   POST /v1/images/edits   （multipart/form-data）
 * 其它生图聚合器（Atlas Cloud / fal / EvoLink / ohmygpt 等）也基本与此对齐。
 *
 * 适配器不强行下载图片：所有 `image` 输入都是 `data:image/...;base64,...` 字符串，
 * 调用方在 hatch-pet pipeline 中负责把生成结果转 buffer / 落盘。
 */

export type ImageTierName = "economy" | "standard" | "premium";

export type ImageTierParamMode = "openaiImages" | "providerDefault" | "custom";

export interface ImageTierConfig {
  /** 模型 ID，由用户在 Settings 中配置；默认见 DEFAULT_IMAGE_TIERS。 */
  model: string;
  /** 请求体组装方式；缺省 openaiImages。 */
  paramMode?: ImageTierParamMode;
  /** 仅 openaiImages 模式发送。 */
  size?: string;
  /** 仅 openaiImages 模式发送。 */
  quality?: string;
  /** 仅 custom 模式 shallow-merge 进请求体。 */
  customBody?: Record<string, unknown>;
  /** 仅用于 UI 显示成本估算（美元/张）。 */
  estimatedCostUsd?: number;
}

export interface ImageGenerationConfig {
  /** 若为 true，复用 LLM provider 的 baseUrl + apiKey，省一份配置。 */
  useLLMProvider: boolean;
  /** 自定义 baseUrl；useLLMProvider=false 时必填。 */
  baseUrl?: string;
  /** 自定义 apiKey；useLLMProvider=false 时必填。 */
  apiKey?: string;
  /** 三档预设。 */
  tiers: Record<ImageTierName, ImageTierConfig>;
  /** UI 推荐默认档位。 */
  defaultTier: ImageTierName;
}

/**
 * 出厂默认值：基于 [costgoat.com / openai-images](https://costgoat.com/pricing/openai-images)
 * 和 [explainx hatch-pet](https://explainx.ai/skills/openai/skills/hatch-pet) 的公开价格估算。
 * 用户可在 Settings 中改成本地中转商支持的任意模型名。
 *
 * 2026-11 更新：gpt-image-1 / 1-mini / 1.5 于 2026-12-01 停服，gpt-image-2 于
 * 2027-02-10 停服；官方替代是 gpt-image-2.6-flare（快、便宜）和
 * gpt-image-2.6-sunburst（细节/编辑更稳），两者都支持透明背景。
 */
export const DEFAULT_IMAGE_TIERS: Record<ImageTierName, ImageTierConfig> = {
  economy: {
    model: "gpt-image-2.6-flare",
    paramMode: "openaiImages",
    size: "1024x1024",
    quality: "low",
    estimatedCostUsd: 0.005
  },
  standard: {
    model: "gpt-image-2.6-flare",
    paramMode: "openaiImages",
    size: "1024x1024",
    quality: "medium",
    estimatedCostUsd: 0.044
  },
  premium: {
    model: "gpt-image-2.6-sunburst",
    paramMode: "openaiImages",
    size: "1024x1536",
    quality: "high",
    estimatedCostUsd: 0.18
  }
};

export const DEFAULT_IMAGE_GENERATION_CONFIG: ImageGenerationConfig = {
  useLLMProvider: true,
  tiers: DEFAULT_IMAGE_TIERS,
  defaultTier: "standard"
};

/**
 * 已停服 / 已弃用的生图模型 → 当前替代。
 *
 * 只做精确匹配，避免把用户自定义的中转模型名（qwen-image-max / seedream-* 等）
 * 误伤成 OpenAI 模型。gpt-image-2 在 premium 档映射到画质更高的 sunburst，
 * 其余档位统一用更快的 flare。
 */
const RETIRED_IMAGE_MODEL_REPLACEMENTS: Readonly<Record<string, string>> = {
  "gpt-image-1": "gpt-image-2.6-flare",
  "gpt-image-1-mini": "gpt-image-2.6-flare",
  "gpt-image-1.5": "gpt-image-2.6-flare",
  "chatgpt-image-latest": "gpt-image-2.6-flare",
  "gpt-image-2": "gpt-image-2.6-flare",
  "gpt-image-2-2026-04-21": "gpt-image-2.6-flare"
};

/**
 * OhMyGPT 等中转站的模型 ID 是命名空间形式（`openai/gpt-image-2.6-flare`），
 * 而 OpenAI 官方直连使用无前缀名（`gpt-image-2.6-flare`）。
 *
 * 配置里统一保存官方无前缀名（便于 OpenAI 直连），请求时再按 baseUrl 补前缀；
 * 用户自己填了 `openai/...` 或其它带 `/` 的模型名时保持原样。
 */
export function qualifyImageModelForBaseUrl(model: string, baseUrl: string): string {
  const trimmed = model.trim();
  if (!trimmed || trimmed.includes("/")) return trimmed;
  if (!/^(gpt-image|dall-e|chatgpt-image)/i.test(trimmed)) return trimmed;
  if (!/ohmygpt\.com|opapi\.win|ohmycdn\.com|hash070\.com/i.test(baseUrl)) return trimmed;
  return `openai/${trimmed}`;
}

export function tierWithResolvedImageModel(
  tier: ImageTierConfig,
  baseUrl: string
): ImageTierConfig {
  const model = qualifyImageModelForBaseUrl(tier.model, baseUrl);
  return model === tier.model ? tier : { ...tier, model };
}

function replacementImageModel(model: string, tier: ImageTierName): string {
  const key = model.trim().toLowerCase();
  const replacement = RETIRED_IMAGE_MODEL_REPLACEMENTS[key];
  if (!replacement) return model;
  if (tier === "premium" && key.startsWith("gpt-image-2")) {
    return "gpt-image-2.6-sunburst";
  }
  return replacement;
}

/**
 * 一次性把旧配置里已停服/已弃用的模型换成 2.6 系列。
 * 幂等：已经是 2.6 / 自定义模型时原样返回。
 */
export function migrateRetiredImageModels(config: ImageGenerationConfig): {
  config: ImageGenerationConfig;
  changed: boolean;
} {
  let changed = false;
  const tiers = { ...config.tiers };
  for (const tier of Object.keys(tiers) as ImageTierName[]) {
    const current = tiers[tier];
    const nextModel = replacementImageModel(current.model, tier);
    if (nextModel !== current.model) {
      // 模型换了，旧的单价估算也失效；顺手更新成该档的新默认估算。
      tiers[tier] = {
        ...current,
        model: nextModel,
        estimatedCostUsd: DEFAULT_IMAGE_TIERS[tier].estimatedCostUsd
      };
      changed = true;
    }
  }
  return changed ? { config: { ...config, tiers }, changed } : { config, changed };
}

export interface ImageGenerationRequest {
  prompt: string;
  /** 经济/标准/精品；不传则用 config.defaultTier。 */
  tier?: ImageTierName;
  /**
   * 透明背景。注意：
   *   - gpt-image-1 / gpt-image-1-mini ✅ 支持
   *   - gpt-image-2 ❌ 不支持（实测会被 OpenAI 400 BAD_REQUEST 拒绝）
   * 当请求透明背景但模型不支持时，adapter 会**自动跳过这个字段并继续请求**，
   * 不会让整次生图失败；上层（hatch-pet）应在拿到非透明图后通过 chroma 抠白边。
   */
  transparentBackground?: boolean;
  /** 覆盖 tier.size（仅 openaiImages / custom 生效）。 */
  size?: string;
  /** 覆盖 tier.quality（仅 openaiImages / custom 生效）。 */
  quality?: string;
  /** 超时（毫秒），默认 120s。生图通常需要 5-30s。 */
  timeoutMs?: number;
  /** 给主进程日志埋点用的可读标签（如 "hatch:三笠:base"），不影响请求语义。 */
  requestLabel?: string;
}

export interface ImageEditRequest extends ImageGenerationRequest {
  /** 主输入图（base 立绘 / canonical base）。data:image/... 或 https://。 */
  images: string[];
  /** 可选 mask；目前 hatch-pet 不需要。 */
  mask?: string;
}

export interface ImageGenerationResult {
  kind: "done";
  /** PNG / WebP 字节流，PNG 优先（OpenAI 默认返回 PNG b64_json）。 */
  buffer: Buffer;
  /** 文件 MIME，例如 image/png / image/webp。 */
  mimeType: string;
  /** 实际使用的 tier。 */
  tier: ImageTierName;
  /** 实际使用的模型。 */
  model: string;
  /** 端到端耗时（毫秒）。 */
  durationMs: number;
  /** 估算成本（美元）；用于成本面板汇总。 */
  estimatedCostUsd?: number;
}

export interface ImageGenerationError {
  kind: "error";
  code: string;
  message: string;
  /** 端到端耗时，便于上层做超时统计。 */
  durationMs: number;
}

export type ImageGenerationResponse = ImageGenerationResult | ImageGenerationError;

/**
 * ImageGenerationAdapter：纯主进程使用。
 * 与 LLMAdapter 类似，构造时传入「读取当前配置」的 getter，方便用户在 Settings 改完即时生效。
 */
export class ImageGenerationAdapter {
  constructor(
    private readonly readConfig: () => ImageGenerationConfig | null,
    private readonly readLLMProvider: () => LLMProviderConfig | null
  ) {}

  /**
   * 暴露当前生效的 ImageGenerationConfig（含 tiers / defaultTier），
   * 给上层（hatch-pet pipeline）根据具体 tier 的 model 决定 chroma 策略用。
   * 不包含 apiKey；不修改任何状态。
   */
  getConfig(): ImageGenerationConfig {
    return this.config();
  }

  /**
   * 当前 provider 是否准备好生图。
   * 用于 UI 在 hatch-pet 按钮上显示「未配置生图模型」灰色态。
   */
  detectCapability(): { ok: boolean; reason: string } {
    const resolved = this.resolveEndpoint();
    if (!resolved) {
      return {
        ok: false,
        reason: "未配置生图 Provider：请在设置中填写或勾选「复用 LLM Provider」"
      };
    }
    if (!resolved.apiKey) {
      return { ok: false, reason: "生图 Provider 缺少 API Key" };
    }
    return { ok: true, reason: `已就绪：${resolved.baseUrl}` };
  }

  /** 文本生图：用于 base 立绘 / 任何不需要参考输入的步骤。 */
  async generate(req: ImageGenerationRequest): Promise<ImageGenerationResponse> {
    const startedAt = Date.now();
    const resolved = this.resolveEndpoint();
    if (!resolved) {
      return errorResult("CONFIG_MISSING", "未配置生图 Provider", startedAt);
    }
    const config = this.config();
    const tierName = req.tier ?? config.defaultTier;
    const tier = config.tiers[tierName];
    // 通义百炼无 OpenAI Images；走原生 multimodal-generation，并把 qwen-vl-* 映射为生图模型。
    if (shouldUseDashScopeImagePath(resolved.baseUrl, tier.model)) {
      return this.generateViaDashScope(resolved, tier, tierName, req, startedAt);
    }
    const supportsTransparent = modelSupportsTransparent(tier.model);
    const transparent = req.transparentBackground === true && supportsTransparent;
    const requestTier = tierWithResolvedImageModel(tier, resolved.baseUrl);
    const body = buildTierRequestBody(
      requestTier,
      req.prompt,
      { size: req.size, quality: req.quality },
      { transparentBackground: transparent }
    );
    const requestId = `gen#${Math.random().toString(36).slice(2, 7)}`;
    const requestUrl = joinUrl(resolved.baseUrl, "images/generations");
    const logCtx = {
      requestId,
      label: req.requestLabel ?? "anon",
      endpoint: "generations" as const,
      url: requestUrl,
      model: requestTier.model,
      tier: tierName,
      bodyKeys: Object.keys(body),
      supportsTransparent,
      transparentWanted: req.transparentBackground === true
    };

    const first = await this.requestWithTransientRetry(
      (phase) =>
        this.postJsonAndDecodeImage(
          requestUrl,
          resolved.apiKey,
          body,
          tierName,
          tier,
          req.timeoutMs ?? 120_000,
          startedAt,
          { ...logCtx, phase: phase ?? "first" }
        ),
      logCtx
    );
    // 地址像通义但未命中首段路由时：OpenAI Images 404 再回退原生端点。
    if (
      first.kind === "error" &&
      (first.code === "HTTP_404" || /HTTP 404/i.test(first.message)) &&
      isDashScopeImageBaseUrl(resolved.baseUrl) &&
      looksLikeDashScopeImageModel(tier.model)
    ) {
      return this.generateViaDashScope(resolved, tier, tierName, req, startedAt);
    }

    // 关键 fallback：gpt-image-2 不支持 background:transparent，碰到 400 自动去掉重试。
    // 我们提前用 modelSupportsTransparent 拦掉了大部分；这里兜底拦运行时新出限制。
    if (first.kind === "error" && shouldRetryWithoutTransparent(first.message, body)) {
      logImageCall({
        ...logCtx,
        phase: "retry-no-transparent",
        ok: false,
        httpDt: first.durationMs,
        note: "first try rejected by provider, retry without background:transparent"
      });
      const retryBody = buildTierRequestBody(
        requestTier,
        req.prompt,
        { size: req.size, quality: req.quality },
        { transparentBackground: false }
      );
      return this.requestWithTransientRetry(
        (phase) =>
          this.postJsonAndDecodeImage(
            requestUrl,
            resolved.apiKey,
            retryBody,
            tierName,
            tier,
            req.timeoutMs ?? 120_000,
            Date.now(),
            { ...logCtx, phase: phase ?? "retry-no-transparent", bodyKeys: Object.keys(retryBody) }
          ),
        { ...logCtx, phase: "retry-no-transparent", bodyKeys: Object.keys(retryBody) }
      );
    }
    return first;
  }

  /**
   * 编辑 / image-to-image。把 canonical base + layout guide + 参考图喂进去，
   * 让模型在保持身份的前提下绘制 row strip。
   *
   * OpenAI Images Edits 端点要求 multipart/form-data。
   */
  async edit(req: ImageEditRequest): Promise<ImageGenerationResponse> {
    const startedAt = Date.now();
    const resolved = this.resolveEndpoint();
    if (!resolved) {
      return errorResult("CONFIG_MISSING", "未配置生图 Provider", startedAt);
    }
    if (req.images.length === 0) {
      return errorResult("INPUT_MISSING", "edit 需要至少一张参考图", startedAt);
    }
    const config = this.config();
    const tierName = req.tier ?? config.defaultTier;
    const tier = config.tiers[tierName];
    if (shouldUseDashScopeImagePath(resolved.baseUrl, tier.model)) {
      return this.editViaDashScope(resolved, tier, tierName, req, startedAt);
    }
    const supportsTransparent = modelSupportsTransparent(tier.model);
    const wantTransparent = req.transparentBackground === true && supportsTransparent;
    const requestTier = tierWithResolvedImageModel(tier, resolved.baseUrl);

    const buildForm = async (transparent: boolean): Promise<FormData> => {
      const body = buildTierRequestBody(
        requestTier,
        req.prompt,
        { size: req.size, quality: req.quality },
        { transparentBackground: transparent }
      );
      const form = requestBodyToFormData(body);
      for (let i = 0; i < req.images.length; i += 1) {
        const src = req.images[i];
        if (!src) continue;
        const blob = await dataUrlOrUrlToBlob(src);
        // OpenAI/Azure 兼容 Images Edits 端点识别名为 `image` 的 multipart part。
        // 多图通过重复同名字段表达；`image[0]` / `image[1]` 会被部分兼容服务
        // 当成完全不同的未知字段，最终返回 “At least one image is required”。
        form.append("image", blob, `ref-${i}.png`);
      }
      if (req.mask) {
        const blob = await dataUrlOrUrlToBlob(req.mask);
        form.set("mask", blob, "mask.png");
      }
      return form;
    };

    const previewBody = buildTierRequestBody(
      requestTier,
      req.prompt,
      { size: req.size, quality: req.quality },
      { transparentBackground: wantTransparent }
    );
    const requestId = `edit#${Math.random().toString(36).slice(2, 7)}`;
    const requestUrl = joinUrl(resolved.baseUrl, "images/edits");
    const logCtx = {
      requestId,
      label: req.requestLabel ?? "anon",
      endpoint: "edits" as const,
      url: requestUrl,
      model: requestTier.model,
      tier: tierName,
      bodyKeys: [
        ...Object.keys(previewBody),
        `images(${req.images.length})`,
        ...(req.mask ? ["mask"] : [])
      ],
      supportsTransparent,
      transparentWanted: req.transparentBackground === true
    };

    const form = await buildForm(wantTransparent);
    const first = await this.requestWithTransientRetry(
      (phase) =>
        this.postFormAndDecodeImage(
          requestUrl,
          resolved.apiKey,
          form,
          tierName,
          tier,
          req.timeoutMs ?? 180_000,
          startedAt,
          { ...logCtx, phase: phase ?? "first" }
        ),
      logCtx
    );
    if (
      first.kind === "error" &&
      wantTransparent &&
      shouldRetryWithoutTransparent(first.message, { background: "transparent" })
    ) {
      logImageCall({
        ...logCtx,
        phase: "retry-no-transparent",
        ok: false,
        httpDt: first.durationMs,
        note: "first edit rejected by provider, retry without background:transparent"
      });
      const retryForm = await buildForm(false);
      return this.requestWithTransientRetry(
        (phase) =>
          this.postFormAndDecodeImage(
            requestUrl,
            resolved.apiKey,
            retryForm,
            tierName,
            tier,
            req.timeoutMs ?? 180_000,
            Date.now(),
            {
              ...logCtx,
              phase: phase ?? "retry-no-transparent",
              bodyKeys: logCtx.bodyKeys.filter((k) => k !== "background")
            }
          ),
        {
          ...logCtx,
          phase: "retry-no-transparent",
          bodyKeys: logCtx.bodyKeys.filter((k) => k !== "background")
        }
      );
    }
    return first;
  }

  /**
   * 通义百炼原生文生图（同步 multimodal-generation）。
   * OpenAI 兼容 baseUrl 上没有 /images/generations，会 404。
   */
  private async generateViaDashScope(
    resolved: { baseUrl: string; apiKey: string },
    tier: ImageTierConfig,
    tierName: ImageTierName,
    req: ImageGenerationRequest,
    startedAt: number
  ): Promise<ImageGenerationResponse> {
    const model = normalizeDashScopeImageModel(tier.model, "generate");
    const size = toDashScopeSize(req.size ?? tier.size, model);
    const url = dashScopeMultimodalGenerationUrl(resolved.baseUrl);
    const body = {
      model,
      input: {
        messages: [
          {
            role: "user",
            content: [{ text: req.prompt }]
          }
        ]
      },
      parameters: {
        prompt_extend: false,
        watermark: false,
        size,
        n: 1
      }
    };
    const requestId = `gen-ds#${Math.random().toString(36).slice(2, 7)}`;
    const logCtx: ImageLogCtx = {
      requestId,
      label: req.requestLabel ?? "anon",
      endpoint: "generations",
      url,
      model,
      tier: tierName,
      bodyKeys: Object.keys(body),
      supportsTransparent: false,
      transparentWanted: req.transparentBackground === true
    };
    return this.requestWithTransientRetry(
      (phase) =>
        this.postDashScopeAndDecodeImage(
          url,
          resolved.apiKey,
          body,
          tierName,
          { ...tier, model },
          req.timeoutMs ?? 120_000,
          startedAt,
          { ...logCtx, phase: phase ?? "first" }
        ),
      logCtx
    );
  }

  /**
   * 通义图像编辑：同一 multimodal-generation 端点，content 带 image + text。
   * 仅文生图的 max/plus 会改用支持编辑的 qwen-image-2.0。
   */
  private async editViaDashScope(
    resolved: { baseUrl: string; apiKey: string },
    tier: ImageTierConfig,
    tierName: ImageTierName,
    req: ImageEditRequest,
    startedAt: number
  ): Promise<ImageGenerationResponse> {
    const model = normalizeDashScopeImageModel(tier.model, "edit");
    const size = toDashScopeSize(req.size ?? tier.size, model);
    const url = dashScopeMultimodalGenerationUrl(resolved.baseUrl);
    const content: Array<Record<string, string>> = [];
    for (const img of req.images.slice(0, 3)) {
      content.push({ image: img });
    }
    content.push({ text: req.prompt });
    const body = {
      model,
      input: {
        messages: [{ role: "user", content }]
      },
      parameters: {
        prompt_extend: false,
        watermark: false,
        size,
        n: 1
      }
    };
    const requestId = `edit-ds#${Math.random().toString(36).slice(2, 7)}`;
    const logCtx: ImageLogCtx = {
      requestId,
      label: req.requestLabel ?? "anon",
      endpoint: "edits",
      url,
      model,
      tier: tierName,
      bodyKeys: ["model", "input", "parameters", `images(${req.images.length})`],
      supportsTransparent: false,
      transparentWanted: req.transparentBackground === true
    };
    return this.requestWithTransientRetry(
      (phase) =>
        this.postDashScopeAndDecodeImage(
          url,
          resolved.apiKey,
          body,
          tierName,
          { ...tier, model },
          req.timeoutMs ?? 180_000,
          startedAt,
          { ...logCtx, phase: phase ?? "first" }
        ),
      logCtx
    );
  }

  private async postDashScopeAndDecodeImage(
    url: string,
    apiKey: string,
    body: Record<string, unknown>,
    tier: ImageTierName,
    tierCfg: ImageTierConfig,
    timeoutMs: number,
    startedAt: number,
    logCtx: ImageLogCtx
  ): Promise<ImageGenerationResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const httpDt = Date.now() - startedAt;
      const rawText = await safeReadText(res);
      if (!res.ok) {
        logImageCall({
          ...logCtx,
          phase: logCtx.phase ?? "first",
          ok: false,
          httpStatus: res.status,
          httpDt,
          errorPreview: rawText.slice(0, 300)
        });
        return errorResult(
          mapStatusToCode(res.status),
          `HTTP ${res.status}: ${truncate(rawText, 600)}`,
          startedAt
        );
      }
      let json: {
        code?: string;
        message?: string;
        output?: {
          choices?: Array<{
            message?: { content?: Array<{ image?: string; text?: string }> };
          }>;
        };
      };
      try {
        json = JSON.parse(rawText);
      } catch {
        return errorResult("BAD_RESPONSE", "通义生图响应不可解析", startedAt);
      }
      if (json.code && json.code !== "Success") {
        return errorResult(
          json.code,
          json.message ?? "DashScope image generation failed",
          startedAt
        );
      }
      const imageUrl = json.output?.choices?.[0]?.message?.content?.find(
        (c) => typeof c.image === "string" && c.image.length > 0
      )?.image;
      if (!imageUrl) {
        logImageCall({
          ...logCtx,
          phase: logCtx.phase ?? "first",
          ok: false,
          httpStatus: res.status,
          httpDt,
          errorPreview: "missing output.choices[0].message.content[].image"
        });
        return errorResult("DECODE_FAILED", "通义生图未返回 image URL", startedAt);
      }
      const buf = await fetchUrlBuffer(imageUrl);
      if (!buf) {
        return errorResult("DECODE_FAILED", "通义生图 URL 下载失败", startedAt);
      }
      logImageCall({
        ...logCtx,
        phase: logCtx.phase ?? "first",
        ok: true,
        httpStatus: res.status,
        httpDt,
        bytes: buf.length,
        mime: "dashscope.image.url"
      });
      return {
        kind: "done",
        buffer: buf,
        mimeType: detectMime(buf),
        tier,
        model: tierCfg.model,
        durationMs: Date.now() - startedAt,
        estimatedCostUsd: tierCfg.estimatedCostUsd
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(
        controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR",
        msg,
        startedAt
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 对 NETWORK_ERROR / TIMEOUT / RATE_LIMITED / PROVIDER_ERROR 做指数退避重试（最多 2 次）。
   * 透明背景 fallback 在外层单独处理，此处只包单次 HTTP 往返。
   */
  private async requestWithTransientRetry(
    fn: (phase: NonNullable<ImageLogCtx["phase"]>) => Promise<ImageGenerationResponse>,
    logCtx: ImageLogCtx
  ): Promise<ImageGenerationResponse> {
    let last = await fn("first");
    for (let i = 0; i < TRANSIENT_RETRY_DELAYS_MS.length; i += 1) {
      if (last.kind !== "error" || !isTransientImageError(last.code)) break;
      const phase: NonNullable<ImageLogCtx["phase"]> =
        i === 0 ? "retry-transient-1" : "retry-transient-2";
      const delayMs = TRANSIENT_RETRY_DELAYS_MS[i]!;
      logImageCall({
        ...logCtx,
        phase,
        ok: false,
        httpDt: last.durationMs,
        errorPreview: last.message.slice(0, 200),
        note: `transient ${last.code}, retry in ${delayMs}ms`
      });
      await sleepMs(delayMs);
      last = await fn(phase);
    }
    return last;
  }

  /** 配置文件解析；缺失字段用默认填补。 */
  private config(): ImageGenerationConfig {
    return this.readConfig() ?? DEFAULT_IMAGE_GENERATION_CONFIG;
  }

  /** 拿到实际可用的 baseUrl + apiKey；返回 null 表示未配置。 */
  private resolveEndpoint(): { baseUrl: string; apiKey: string } | null {
    const cfg = this.config();
    if (cfg.useLLMProvider) {
      const llm = this.readLLMProvider();
      if (!llm) return null;
      return { baseUrl: llm.baseUrl, apiKey: llm.apiKey };
    }
    if (!cfg.baseUrl || !cfg.apiKey) return null;
    return { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey };
  }

  private async postJsonAndDecodeImage(
    url: string,
    apiKey: string,
    body: Record<string, unknown>,
    tier: ImageTierName,
    tierCfg: ImageTierConfig,
    timeoutMs: number,
    startedAt: number,
    logCtx: ImageLogCtx
  ): Promise<ImageGenerationResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      return await this.decodeImageResponse(res, tier, tierCfg, startedAt, logCtx);
    } catch (err) {
      const httpDt = Date.now() - startedAt;
      const msg = err instanceof Error ? err.message : String(err);
      logImageCall({
        ...logCtx,
        phase: logCtx.phase ?? "first",
        ok: false,
        httpDt,
        httpStatus: 0,
        errorPreview: (controller.signal.aborted ? "TIMEOUT: " : "NETWORK: ") + msg
      });
      return errorResult(
        controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR",
        msg,
        startedAt
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async postFormAndDecodeImage(
    url: string,
    apiKey: string,
    form: FormData,
    tier: ImageTierName,
    tierCfg: ImageTierConfig,
    timeoutMs: number,
    startedAt: number,
    logCtx: ImageLogCtx
  ): Promise<ImageGenerationResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}` },
        body: form,
        signal: controller.signal
      });
      return await this.decodeImageResponse(res, tier, tierCfg, startedAt, logCtx);
    } catch (err) {
      const httpDt = Date.now() - startedAt;
      const msg = err instanceof Error ? err.message : String(err);
      logImageCall({
        ...logCtx,
        phase: logCtx.phase ?? "first",
        ok: false,
        httpDt,
        httpStatus: 0,
        errorPreview: (controller.signal.aborted ? "TIMEOUT: " : "NETWORK: ") + msg
      });
      return errorResult(
        controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR",
        msg,
        startedAt
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async decodeImageResponse(
    res: Response,
    tier: ImageTierName,
    tierCfg: ImageTierConfig,
    startedAt: number,
    logCtx: ImageLogCtx
  ): Promise<ImageGenerationResponse> {
    const httpDt = Date.now() - startedAt;
    if (!res.ok) {
      const text = await safeReadText(res);
      logImageCall({
        ...logCtx,
        phase: logCtx.phase ?? "first",
        ok: false,
        httpStatus: res.status,
        httpDt,
        errorPreview: text.slice(0, 300)
      });
      return errorResult(
        mapStatusToCode(res.status),
        `HTTP ${res.status}: ${truncate(text, 600)}`,
        startedAt
      );
    }
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("application/json")) {
      const json = (await res.json()) as {
        data?: Array<{ b64_json?: string; url?: string }>;
        error?: { message?: string; code?: string };
      };
      if (json.error) {
        logImageCall({
          ...logCtx,
          phase: logCtx.phase ?? "first",
          ok: false,
          httpStatus: res.status,
          httpDt,
          errorPreview: json.error.message ?? "unknown provider error"
        });
        return errorResult(
          json.error.code ?? "PROVIDER_ERROR",
          json.error.message ?? "Provider returned an error",
          startedAt
        );
      }
      const first = json.data?.[0];
      if (first?.b64_json) {
        const buf = Buffer.from(first.b64_json, "base64");
        logImageCall({
          ...logCtx,
          phase: logCtx.phase ?? "first",
          ok: true,
          httpStatus: res.status,
          httpDt,
          bytes: buf.length,
          mime: "image/png(b64)"
        });
        return {
          kind: "done",
          buffer: buf,
          mimeType: detectMime(buf),
          tier,
          model: tierCfg.model,
          durationMs: Date.now() - startedAt,
          estimatedCostUsd: tierCfg.estimatedCostUsd
        };
      }
      if (first?.url) {
        const buf = await fetchUrlBuffer(first.url);
        if (!buf) {
          logImageCall({
            ...logCtx,
            phase: logCtx.phase ?? "first",
            ok: false,
            httpStatus: res.status,
            httpDt,
            errorPreview: "URL_DOWNLOAD_FAILED: " + first.url.slice(0, 100)
          });
          return errorResult(
            "DECODE_FAILED",
            "provider returned a URL but it could not be downloaded",
            startedAt
          );
        }
        logImageCall({
          ...logCtx,
          phase: logCtx.phase ?? "first",
          ok: true,
          httpStatus: res.status,
          httpDt,
          bytes: buf.length,
          mime: "json.data[0].url"
        });
        return {
          kind: "done",
          buffer: buf,
          mimeType: detectMime(buf),
          tier,
          model: tierCfg.model,
          durationMs: Date.now() - startedAt,
          estimatedCostUsd: tierCfg.estimatedCostUsd
        };
      }
      logImageCall({
        ...logCtx,
        phase: logCtx.phase ?? "first",
        ok: false,
        httpStatus: res.status,
        httpDt,
        errorPreview: "JSON missing b64_json/url"
      });
      return errorResult(
        "DECODE_FAILED",
        "provider returned JSON without b64_json or url",
        startedAt
      );
    }
    if (ct.startsWith("image/")) {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      logImageCall({
        ...logCtx,
        phase: logCtx.phase ?? "first",
        ok: true,
        httpStatus: res.status,
        httpDt,
        bytes: buf.length,
        mime: ct
      });
      return {
        kind: "done",
        buffer: buf,
        mimeType: ct,
        tier,
        model: tierCfg.model,
        durationMs: Date.now() - startedAt,
        estimatedCostUsd: tierCfg.estimatedCostUsd
      };
    }
    const text = await safeReadText(res);
    logImageCall({
      ...logCtx,
      phase: logCtx.phase ?? "first",
      ok: false,
      httpStatus: res.status,
      httpDt,
      errorPreview: `unknown ct=${ct}: ${text.slice(0, 150)}`
    });
    return errorResult(
      "UNKNOWN_RESPONSE",
      `unexpected content-type=${ct}, body=${truncate(text, 600)}`,
      startedAt
    );
  }
}

// ===== helpers =====

/** 百炼 / DashScope：LLM 常用 compatible-mode，生图需改走原生 multimodal API。 */
export function isDashScopeImageBaseUrl(baseUrl: string): boolean {
  const u = baseUrl.toLowerCase();
  return (
    u.includes("dashscope") ||
    u.includes("compatible-mode") ||
    u.includes("maas.aliyuncs.com") ||
    u.includes("aliyuncs.com")
  );
}

export function looksLikeDashScopeImageModel(model: string): boolean {
  const lower = model.toLowerCase();
  return (
    lower.includes("qwen-image") ||
    lower.includes("qwen-vl") ||
    lower.startsWith("wan") ||
    lower.includes("wanx") ||
    lower.includes("z-image")
  );
}

export function shouldUseDashScopeImagePath(baseUrl: string, _model?: string): boolean {
  // 必须以地址判定：仅凭模型名会在 OhMyGPT 等中转上误拼原生 URL。
  return isDashScopeImageBaseUrl(baseUrl);
}

/**
 * 用户常把识图模型（qwen-vl-*）误填进生图档位。
 * generate：映射到文生图模型；edit：优先支持编辑的 qwen-image-2.0。
 */
export function normalizeDashScopeImageModel(
  model: string,
  mode: "generate" | "edit"
): string {
  const raw = model.trim();
  const lower = raw.toLowerCase();
  if (!lower) return mode === "edit" ? "qwen-image-2.0" : "qwen-image-plus";

  // 已是生图 / 万相 / z-image
  if (
    lower.includes("qwen-image") ||
    lower.startsWith("wan") ||
    lower.includes("z-image") ||
    lower.includes("wanx")
  ) {
    if (mode === "edit" && (lower.includes("qwen-image-max") || /qwen-image(-plus)?$/.test(lower))) {
      // max / plus / qwen-image 官方不支持编辑
      return "qwen-image-2.0";
    }
    return raw;
  }

  // 识图 VL → 生图
  if (lower.includes("qwen-vl") || lower.includes("-vl-") || lower.includes("-vl.")) {
    if (mode === "edit") return "qwen-image-2.0";
    if (lower.includes("max")) return "qwen-image-max";
    if (lower.includes("plus")) return "qwen-image-plus";
    return "qwen-image-plus";
  }

  // 默认 OpenAI 档位名在通义上无效
  if (lower.includes("gpt-image") || lower.includes("dall-e")) {
    return mode === "edit" ? "qwen-image-2.0" : "qwen-image-plus";
  }

  return mode === "edit" ? "qwen-image-2.0" : raw;
}

/** OpenAI `1024x1024` → 通义 `宽*高`；按模型选合法预设。 */
export function toDashScopeSize(size: string | undefined, model: string): string {
  const lower = model.toLowerCase();
  const parsed = parseOpenAiSize(size);
  if (lower.includes("qwen-image-2.") || lower.includes("qwen-image-3.")) {
    if (!parsed) return "1024*1024";
    const px = parsed.w * parsed.h;
    if (px < 512 * 512 || px > 2048 * 2048) return "1024*1024";
    return `${parsed.w}*${parsed.h}`;
  }
  // max / plus / qwen-image：固定档位
  if (!parsed) return "1328*1328";
  const ratio = parsed.w / parsed.h;
  if (Math.abs(ratio - 1) < 0.15) return "1328*1328";
  if (ratio > 1.3) return "1664*928";
  if (ratio < 0.75) return "928*1664";
  if (ratio > 1) return "1472*1104";
  return "1104*1472";
}

function parseOpenAiSize(size: string | undefined): { w: number; h: number } | null {
  if (!size) return null;
  const m = /^(\d+)\s*[xX*×]\s*(\d+)$/.exec(size.trim());
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return { w, h };
}

export function dashScopeMultimodalGenerationUrl(baseUrl: string): string {
  let root = baseUrl.replace(/\/+$/, "");
  root = root.replace(/\/compatible-mode\/v\d+$/i, "");
  root = root.replace(/\/api\/v\d+$/i, "");
  root = root.replace(/\/v\d+$/i, "");
  return `${root}/api/v1/services/aigc/multimodal-generation/generation`;
}

function joinUrl(baseUrl: string, suffix: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed)
    ? `${trimmed}/${suffix}`
    : `${trimmed}/v1/${suffix}`;
}

function errorResult(
  code: string,
  message: string,
  startedAt: number
): ImageGenerationError {
  return {
    kind: "error",
    code,
    message,
    durationMs: Date.now() - startedAt
  };
}

function mapStatusToCode(status: number): string {
  if (status === 401 || status === 403) return "AUTH_FAILED";
  if (status === 429) return "RATE_LIMITED";
  if (status === 400) return "BAD_REQUEST";
  if (status >= 500) return "PROVIDER_ERROR";
  return `HTTP_${status}`;
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<unreadable body>";
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

async function dataUrlOrUrlToBlob(input: string): Promise<Blob> {
  if (input.startsWith("data:")) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(input);
    if (m && m[1] && m[2] != null) {
      const buf = Buffer.from(m[2], "base64");
      return new Blob([buf], { type: m[1] });
    }
    throw new Error("invalid data URL");
  }
  const res = await fetch(input);
  if (!res.ok) throw new Error(`failed to download image: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  const ct = res.headers.get("content-type") ?? "image/png";
  return new Blob([ab], { type: ct });
}

async function fetchUrlBuffer(url: string): Promise<Buffer | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  } catch {
    return null;
  }
}

/**
 * 简易 magic number 探测：仅区分 PNG / WebP / JPEG，足够 hatch-pet 用。
 */
/**
 * 已知支持 `background:"transparent"` 的生图模型清单（白名单）。
 *
 * 实测 / 官方文档：
 *   ✅ gpt-image-1, gpt-image-1-mini → 接受 background:transparent，返回透明 PNG
 *   ✅ gpt-image-2.6-flare / gpt-image-2.6-sunburst → 支持 transparent（PNG/WebP）
 *   ❌ gpt-image-2 → HTTP 400 "Transparent background is not supported for this model"
 *
 * 其它 provider 模型默认按"不支持"处理；adapter 在 transparent=true 时会自动 fallback。
 */
const TRANSPARENT_BG_MODELS: ReadonlyArray<string> = [
  "gpt-image-1",
  "gpt-image-1-mini",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst"
];

export function modelSupportsTransparent(model: string): boolean {
  // 兼容中转站的命名空间形式：openai/gpt-image-2.6-flare。
  const lower = model.toLowerCase().replace(/^[^/]+\//, "");
  return TRANSPARENT_BG_MODELS.some((m) => lower === m || lower.startsWith(m + "-"));
}

/**
 * 根据 provider 的报错文本判断"如果重试时不传 background:transparent，是否可能成功"。
 *
 * 触发条件：
 *   - body 里曾经传过 background:transparent（不传就没意义重试）
 *   - 错误信息提及 background / transparent / image_generation_user_error
 */
export function shouldRetryWithoutTransparent(
  errorMessage: string,
  body: Record<string, unknown>
): boolean {
  if (body.background !== "transparent") return false;
  const text = errorMessage.toLowerCase();
  return (
    text.includes("transparent") ||
    text.includes("background") ||
    text.includes("image_generation_user_error")
  );
}

/** 内容审核拦截：Azure/OpenAI image safety 返回 moderation_blocked 等。 */
export function isModerationBlocked(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("moderation_blocked") ||
    text.includes("safety system") ||
    text.includes("rejected by the safety")
  );
}

const TRANSIENT_IMAGE_ERROR_CODES = [
  "NETWORK_ERROR",
  "TIMEOUT",
  "RATE_LIMITED",
  "PROVIDER_ERROR"
] as const;

function isTransientImageError(code: string): boolean {
  return (TRANSIENT_IMAGE_ERROR_CODES as readonly string[]).includes(code);
}

const TRANSIENT_RETRY_DELAYS_MS = [1000, 3000];

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildTierRequestBody(
  tier: ImageTierConfig,
  prompt: string,
  overrides: { size?: string; quality?: string },
  opts: { transparentBackground: boolean }
): Record<string, unknown> {
  const mode = resolveParamMode(tier);
  const base: Record<string, unknown> = {
    model: tier.model,
    prompt,
    n: 1,
    response_format: "b64_json"
  };

  if (opts.transparentBackground) {
    base.background = "transparent";
  }

  if (mode === "providerDefault") {
    return base;
  }

  const overrideEntries: Record<string, unknown> = {};
  if (overrides.size !== undefined) overrideEntries.size = overrides.size;
  if (overrides.quality !== undefined) overrideEntries.quality = overrides.quality;

  if (mode === "custom") {
    return { ...base, ...(tier.customBody ?? {}), ...overrideEntries };
  }

  const size = overrides.size ?? tier.size;
  const quality = overrides.quality ?? tier.quality;
  if (size) base.size = size;
  if (quality) base.quality = quality;
  return base;
}

function requestBodyToFormData(body: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;
    form.set(key, String(value));
  }
  return form;
}

export function resolveParamMode(tier: ImageTierConfig): ImageTierParamMode {
  return tier.paramMode ?? "openaiImages";
}

/** 日志上下文，所有 image adapter 调用共享。 */
export interface ImageLogCtx {
  requestId: string;
  /** 调用方语义标签，如 "hatch:三笠:base"。 */
  label: string;
  endpoint: "generations" | "edits";
  url: string;
  model: string;
  tier: ImageTierName;
  bodyKeys: string[];
  supportsTransparent: boolean;
  transparentWanted: boolean;
  /** "first" / "retry-no-transparent" / "retry-transient-*" 之类的阶段标记。 */
  phase?: "first" | "retry-no-transparent" | "retry-transient-1" | "retry-transient-2";
}

interface ImageCallLog extends ImageLogCtx {
  phase: NonNullable<ImageLogCtx["phase"]>;
  ok: boolean;
  httpStatus?: number;
  httpDt: number;
  bytes?: number;
  mime?: string;
  errorPreview?: string;
  note?: string;
}

let cachedImgLogger: { info: (s: string) => void; warn: (s: string) => void } | null = null;
function getImageLog(): { info: (s: string) => void; warn: (s: string) => void } | null {
  if (cachedImgLogger) return cachedImgLogger;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const mod = require("electron-log/main") as {
      info: (s: string) => void;
      warn: (s: string) => void;
    };
    cachedImgLogger = mod;
    return cachedImgLogger;
  } catch {
    return null;
  }
}

/**
 * 双通道日志：dev 终端 + %APPDATA%/Bailin/logs/main.log，
 * 让用户报"生图失败"时一行就能告诉我们：是 400/429/500、是 transparent 被拒、还是 timeout。
 */
function logImageCall(info: ImageCallLog): void {
  const tag = "[ImageGen]";
  const head =
    `${tag} ${info.requestId} label=${info.label} ep=${info.endpoint} model=${info.model} ` +
    `tier=${info.tier} phase=${info.phase} http=${info.httpStatus ?? 0} dt=${info.httpDt}ms`;
  const meta = `bodyKeys=[${info.bodyKeys.join(",")}] tparWant=${info.transparentWanted} tparOk=${info.supportsTransparent}`;
  const elog = getImageLog();
  if (info.ok) {
    const line = `${head} ${meta} bytes=${info.bytes ?? 0} mime=${info.mime ?? "?"}`;
    console.log(line);
    elog?.info(line);
    return;
  }
  const line = `${head} ${meta} ERR="${info.errorPreview ?? "?"}"${info.note ? ` note=${info.note}` : ""}`;
  console.warn(line);
  elog?.warn(line);
}

function detectMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  return "application/octet-stream";
}
