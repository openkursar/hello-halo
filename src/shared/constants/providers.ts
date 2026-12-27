/**
 * Built-in LLM Providers Configuration
 *
 * This module defines all built-in AI providers that Halo supports out of the box.
 * Users can select these providers and only need to enter their API key.
 *
 * Design Principles:
 * - All providers support OpenAI-compatible chat/completions API
 * - Anthropic is the only exception (native Claude API)
 * - Providers are organized by region (China / Overseas)
 * - Vendor presets may carry a curated model list; protocol entries do not,
 *   because their model namespace belongs to whatever endpoint is configured
 */

import type { AuthType, ModelOption, ProviderId } from '../types/ai-sources'

// ============================================================================
// Provider Configuration Interface
// ============================================================================

/**
 * Built-in provider configuration
 */
export interface BuiltinProvider {
  /** Provider ID (unique identifier) */
  id: ProviderId
  /** Display name */
  name: string
  /** Authentication method */
  authType: AuthType
  /** Default API endpoint URL (base URL) */
  apiUrl: string
  /**
   * `apiUrl` is only a starting value, not where this entry's keys belong (a
   * protocol entry fronting any compatible gateway, a self-hosted proxy). A new
   * account's key is sent nowhere on its own until the person names the address.
   */
  apiUrlIsDefault?: true
  /** API type (default: chat_completions). Use 'anthropic_passthrough' for Anthropic-compatible endpoints */
  apiType?: 'chat_completions' | 'responses' | 'anthropic_passthrough'
  /** Models list endpoint (for dynamic fetching) */
  modelsUrl?: string
  /**
   * Curated fallback models. Vendor presets may carry one; protocol entries
   * (OpenAI API / Claude API) must not, since the endpoint owns the namespace.
   */
  models?: ModelOption[]
  /** Provider description */
  description?: string
  /** Official website */
  website?: string
  /** Region: 'cn' for China, 'global' for overseas */
  region: 'cn' | 'global'
  /** Whether this provider is recommended */
  recommended?: boolean
  /** Icon name (lucide icon) */
  icon?: string
  /** Special notes for this provider */
  notes?: string
  /**
   * First-run model when the endpoint's own list includes it. Without it, the
   * first ID the endpoint lists is used.
   */
  defaultModel?: string
}

// ============================================================================
// Provider Identity
// ============================================================================

/**
 * Provider id of the ChatGPT subscription source (the Codex backend).
 *
 * It is the key the manager registers the provider under and the value persisted
 * as `AISource.provider`, so `authProviders[].type` in product.json must match it
 * exactly.
 */
export const CHATGPT_PROVIDER_ID = 'chatgpt'

// ============================================================================
// Built-in Providers List
// ============================================================================

/**
 * All built-in providers
 * Organized by: Protocol entries first (OpenAI Compatible/Claude), then presets by region
 *
 * OpenAI-compatible leads because most third-party gateways speak that wire
 * format; picking Anthropic for one is a silent misconfiguration (its URL skips
 * normalization and the SDK appends /v1/messages).
 */
export const BUILTIN_PROVIDERS: BuiltinProvider[] = [
  // ============================================================================
  // Protocol Entries (Top 2 - Always visible, support custom URL)
  // ============================================================================
  {
    id: 'openai',
    name: 'OpenAI API',
    authType: 'api-key',
    apiUrl: 'https://api.openai.com/v1',
    apiUrlIsDefault: true,
    modelsUrl: 'https://api.openai.com/v1/models',
    // No vendor defaults: this entry also fronts every compatible gateway, so
    // the model must come from that endpoint or from the user.
    description: 'Official and all compatible providers',
    website: 'https://platform.openai.com/',
    region: 'global',
    recommended: true,
    icon: 'bot'
  },
  {
    id: 'anthropic',
    name: 'Claude (Anthropic) API',
    authType: 'api-key',
    apiUrl: 'https://api.anthropic.com',
    apiUrlIsDefault: true,
    // Same rule for the Anthropic wire format: a compatible proxy serves its
    // own model namespace, never the official Claude list.
    description: 'Official and compatible proxies',
    website: 'https://console.anthropic.com/',
    region: 'global',
    recommended: true,
    icon: 'brain'
  },

  // ============================================================================
  // China Region Providers (Presets)
  // ============================================================================
  {
    id: 'deepseek',
    name: 'DeepSeek',
    authType: 'api-key',
    apiUrl: 'https://api.deepseek.com',
    modelsUrl: 'https://api.deepseek.com/models',
    models: [
      { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }
    ],
    description: 'DeepSeek official API',
    website: 'https://platform.deepseek.com/',
    region: 'cn',
    recommended: true,
    icon: 'search',
    notes: 'DeepSeek Flash supports image input and thinking mode. V4 Pro supports thinking mode.'
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    authType: 'api-key',
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelsUrl: 'https://api.siliconflow.cn/v1/models',
    models: [
      { id: 'Pro/deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3' },
      { id: 'Pro/deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1' },
      { id: 'Pro/zai-org/GLM-4.7', name: 'GLM-4.7' },
      { id: 'Pro/moonshotai/Kimi-K2.5', name: 'Kimi K2.5' }
    ],
    description: 'SiliconFlow aggregator with multiple models',
    website: 'https://siliconflow.cn/',
    region: 'cn',
    recommended: true,
    icon: 'cpu',
    notes: 'Model IDs contain slashes, may need URL encoding. 402 = insufficient balance'
  },
  {
    id: 'aliyun',
    name: 'Aliyun DashScope (Qwen)',
    authType: 'api-key',
    apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelsUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    models: [
      { id: 'qwen3-max', name: 'Qwen3 Max' },
      { id: 'qwen3-coder', name: 'Qwen3 Coder' },
      { id: 'qwen-plus', name: 'Qwen Plus' }
    ],
    description: 'Alibaba Cloud Qwen models',
    website: 'https://dashscope.console.aliyun.com/',
    region: 'cn',
    icon: 'cloud',
    notes: 'Base URL must include compatible-mode. Use extra_body.enable_search for web search'
  },
  {
    id: 'moonshot',
    name: 'Kimi (中国)',
    authType: 'api-key',
    apiUrl: 'https://api.moonshot.cn/v1',
    modelsUrl: 'https://api.moonshot.cn/v1/models',
    models: [
      { id: 'kimi-k2.5', name: 'Kimi K2.5' },
      { id: 'kimi-k2', name: 'Kimi K2' },
      { id: 'moonshot-v1-128k', name: 'Moonshot V1 128K' }
    ],
    description: 'Moonshot AI Kimi models (China mainland)',
    website: 'https://platform.moonshot.cn/',
    region: 'cn',
    icon: 'moon',
    notes: 'Kimi K2.5 is the latest multimodal agentic model'
  },
  {
    id: 'moonshot-global',
    name: 'Kimi (Global)',
    authType: 'api-key',
    apiUrl: 'https://api.moonshot.ai/v1',
    modelsUrl: 'https://api.moonshot.ai/v1/models',
    models: [
      { id: 'kimi-k2.5', name: 'Kimi K2.5' },
      { id: 'kimi-k2', name: 'Kimi K2' },
      { id: 'moonshot-v1-128k', name: 'Moonshot V1 128K' }
    ],
    description: 'Moonshot AI Kimi models (Global)',
    website: 'https://platform.moonshot.ai/',
    region: 'global',
    icon: 'moon',
    notes: 'Kimi K2.5 is the latest multimodal agentic model'
  },
  {
    id: 'zhipu',
    name: 'Zhipu AI (GLM)',
    authType: 'api-key',
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelsUrl: 'https://open.bigmodel.cn/api/paas/v4/models',
    models: [
      { id: 'glm-4.7', name: 'GLM-4.7' },
      { id: 'glm-4.7-flash', name: 'GLM-4.7 Flash' },
      { id: 'glm-4-plus', name: 'GLM-4 Plus' }
    ],
    description: 'Zhipu AI GLM models',
    website: 'https://open.bigmodel.cn/',
    region: 'cn',
    icon: 'sparkles',
    notes: 'GLM-4.7 is 355B MoE model with strong coding capabilities'
  },
  {
    id: 'zhipu-coding',
    name: 'Zhipu GLM (Coding Plan)',
    authType: 'api-key',
    apiUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    modelsUrl: 'https://open.bigmodel.cn/api/coding/paas/v4/models',
    // Offline fallback only — the live list is fetched from the gateway on save.
    // Verified against GET /api/coding/paas/v4/models (2026-06).
    models: [
      { id: 'glm-5.2', name: 'GLM-5.2' },
      { id: 'glm-5.1', name: 'GLM-5.1' },
      { id: 'glm-5', name: 'GLM-5' },
      { id: 'glm-4.7', name: 'GLM-4.7' },
      { id: 'glm-4.6', name: 'GLM-4.6' },
      { id: 'glm-4.5', name: 'GLM-4.5' }
    ],
    description: 'Zhipu GLM Coding Plan gateway (OpenAI-compatible)',
    website: 'https://open.bigmodel.cn/',
    region: 'cn',
    icon: 'sparkles',
    notes: 'Coding Plan endpoint; the live model list is fetched from the gateway'
  },
  {
    id: 'minimax',
    name: 'MiniMax (中国)',
    authType: 'api-key',
    apiUrl: 'https://api.minimaxi.com/v1',
    modelsUrl: 'https://api.minimaxi.com/v1/models',
    models: [
      { id: 'MiniMax-M2.7', name: 'MiniMax M2.7' },
      { id: 'MiniMax-M2.1', name: 'MiniMax M2.1' },
      { id: 'MiniMax-M1', name: 'MiniMax M1' }
    ],
    description: 'MiniMax AI models (China mainland)',
    website: 'https://www.minimaxi.com/',
    region: 'cn',
    icon: 'minimize'
  },
  {
    id: 'minimax-global',
    name: 'MiniMax (Global)',
    authType: 'api-key',
    apiUrl: 'https://api.minimax.io/v1',
    modelsUrl: 'https://api.minimax.io/v1/models',
    models: [
      { id: 'MiniMax-M2.7', name: 'MiniMax M2.7' },
      { id: 'MiniMax-M2.1', name: 'MiniMax M2.1' },
      { id: 'MiniMax-M1', name: 'MiniMax M1' }
    ],
    description: 'MiniMax AI models (Global)',
    website: 'https://www.minimax.io/',
    region: 'global',
    icon: 'minimize'
  },
  {
    id: 'minimax-token-plan',
    name: 'MiniMax Token Plan (中国)',
    authType: 'api-key',
    apiType: 'anthropic_passthrough',
    apiUrl: 'https://api.minimaxi.com/anthropic',
    models: [
      { id: 'MiniMax-M2.7', name: 'MiniMax M2.7' },
      { id: 'MiniMax-M2.7-highspeed', name: 'MiniMax M2.7 Highspeed' },
      { id: 'DeepSeek-Flash', name: 'DeepSeek Flash' }
    ],
    description: 'MiniMax Token Plan (China mainland, Anthropic compatible)',
    website: 'https://platform.minimaxi.com/subscribe/token-plan',
    region: 'cn',
    icon: 'minimize',
    notes: 'Token Plan uses a dedicated API Key, not interchangeable with pay-per-use keys'
  },
  {
    id: 'minimax-token-plan-global',
    name: 'MiniMax Token Plan (Global)',
    authType: 'api-key',
    apiType: 'anthropic_passthrough',
    apiUrl: 'https://api.minimax.io/anthropic',
    models: [
      { id: 'MiniMax-M2.7', name: 'MiniMax M2.7' },
      { id: 'MiniMax-M2.7-highspeed', name: 'MiniMax M2.7 Highspeed' },
      { id: 'DeepSeek-Flash', name: 'DeepSeek Flash' }
    ],
    description: 'MiniMax Token Plan (Global, Anthropic compatible)',
    website: 'https://platform.minimaxi.com/subscribe/token-plan',
    region: 'global',
    icon: 'minimize',
    notes: 'Token Plan uses a dedicated API Key, not interchangeable with pay-per-use keys'
  },
  {
    id: 'yi',
    name: '01.AI (Yi)',
    authType: 'api-key',
    apiUrl: 'https://api.lingyiwanwu.com/v1',
    modelsUrl: 'https://api.lingyiwanwu.com/v1/models',
    models: [
      { id: 'yi-lightning', name: 'Yi Lightning' },
      { id: 'yi-large', name: 'Yi Large' },
      { id: 'yi-medium', name: 'Yi Medium 200K' }
    ],
    description: '01.AI Yi models',
    website: 'https://platform.lingyiwanwu.com/',
    region: 'cn',
    icon: 'eye',
    notes: 'Yi-Lightning uses MoE architecture with 40% faster inference'
  },
  {
    id: 'stepfun',
    name: 'StepFun',
    authType: 'api-key',
    apiUrl: 'https://api.stepfun.com/v1',
    modelsUrl: 'https://api.stepfun.com/v1/models',
    models: [
      { id: 'step-2', name: 'Step-2 (Trillion)' },
      { id: 'step-2-mini', name: 'Step-2 Mini' }
    ],
    description: 'StepFun with trillion-parameter models',
    website: 'https://platform.stepfun.com/',
    region: 'cn',
    icon: 'film',
    notes: 'Step-2 is trillion-parameter MoE model. Supports video_url content type'
  },

  // ============================================================================
  // Global/Overseas Providers (Presets)
  // ============================================================================
  {
    id: 'openrouter',
    name: 'OpenRouter',
    authType: 'api-key',
    apiUrl: 'https://openrouter.ai/api/v1',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    models: [
      { id: 'anthropic/claude-opus-4.5', name: 'Claude Opus 4.5' },
      { id: 'openai/gpt-5.2', name: 'GPT-5.2' },
      { id: 'google/gemini-3-pro-preview', name: 'Gemini 3 Pro' },
      { id: 'deepseek/deepseek-v3.2', name: 'DeepSeek V3.2' }
    ],
    description: 'OpenRouter aggregator with 400+ models',
    website: 'https://openrouter.ai/',
    region: 'global',
    recommended: true,
    icon: 'route',
    notes: 'Requires HTTP-Referer and X-Title headers. Supports model array for failover'
  },
  {
    id: 'orcarouter',
    name: 'OrcaRouter',
    authType: 'api-key',
    apiUrl: 'https://api.orcarouter.ai/v1',
    modelsUrl: 'https://api.orcarouter.ai/v1/models',
    models: [
      { id: 'openai/gpt-5.5', name: 'GPT-5.5' },
      { id: 'google/gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
      { id: 'anthropic/claude-opus-4.8', name: 'Claude Opus 4.8' },
      { id: 'grok/grok-4.3', name: 'Grok 4.3' },
      { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'minimax/minimax-m2.7', name: 'MiniMax M2.7' },
      { id: 'qwen/qwen3.7-max', name: 'Qwen3.7 Max' },
      { id: 'orcarouter/auto', name: 'OrcaRouter Auto (Adaptive)' }
    ],
    description: 'OrcaRouter AI gateway with adaptive routing across 190+ models',
    website: 'https://www.orcarouter.ai/',
    region: 'global',
    icon: 'route',
    notes: 'orcarouter/auto is a virtual router, not a model — it routes each request to the best upstream. Model list fetched dynamically'
  },
  {
    id: 'cheaperinference',
    name: 'Cheaper Inference',
    authType: 'api-key',
    apiUrl: 'https://api.cheaperinference.com/v1',
    modelsUrl: 'https://api.cheaperinference.com/v1/models',
    models: [
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' },
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }
    ],
    description: 'Cheaper Inference OpenAI-compatible LLM gateway',
    website: 'https://cheaperinference.com/',
    region: 'global',
    icon: 'route',
    notes: 'Model ids have no vendor prefix. Model list fetched dynamically'
  },
  {
    id: 'atlascloud',
    name: 'Atlas Cloud',
    authType: 'api-key',
    apiUrl: 'https://api.atlascloud.ai/v1',
    modelsUrl: 'https://api.atlascloud.ai/v1/models',
    models: [
      { id: 'deepseek-ai/deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      { id: 'deepseek-ai/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'qwen/qwen3.5-27b', name: 'Qwen3.5 27B' }
    ],
    description: 'Atlas Cloud OpenAI-compatible model API',
    website: 'https://www.atlascloud.ai/',
    region: 'global',
    icon: 'cloud'
  },
  {
    id: 'gmicloud',
    name: 'GMI Cloud',
    authType: 'api-key',
    apiUrl: 'https://api.gmi-serving.com/v1',
    modelsUrl: 'https://api.gmi-serving.com/v1/models',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    models: [
      { id: 'deepseek-ai/DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-ai/DeepSeek-V4-Pro', name: 'DeepSeek V4 Pro' },
      { id: 'zai-org/GLM-5.3', name: 'GLM 5.3' },
      { id: 'moonshotai/kimi-k3', name: 'Kimi K3' },
      { id: 'MiniMaxAI/MiniMax-M3', name: 'MiniMax M3' },
      { id: 'Qwen/Qwen3.8-Max', name: 'Qwen3.8 Max' }
    ],
    description: 'GMI Cloud OpenAI-compatible model API',
    website: 'https://console.gmicloud.ai/',
    region: 'global',
    icon: 'cloud'
  },
  {
    id: 'runcrate',
    name: 'Runcrate',
    authType: 'api-key',
    apiUrl: 'https://api.runcrate.ai/v1',
    modelsUrl: 'https://api.runcrate.ai/v1/models',
    models: [
      { id: 'deepseek-ai/DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'moonshotai/Kimi-K2.6', name: 'Kimi K2.6' },
      { id: 'zai-org/GLM-5.3', name: 'GLM 5.3' },
      { id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo', name: 'Qwen3 Coder 480B A35B' },
      { id: 'openai/gpt-oss-120b', name: 'gpt-oss 120B' }
    ],
    description: 'Runcrate OpenAI-compatible API for open-weight models',
    website: 'https://runcrate.ai/',
    region: 'global',
    icon: 'server',
    notes: 'The /v1/models catalog also lists image, audio and video models. Model list fetched dynamically'
  },
  {
    id: 'martllm',
    name: 'MartLLM',
    authType: 'api-key',
    apiUrl: 'https://api.martllm.com/v1',
    modelsUrl: 'https://api.martllm.com/v1/models',
    defaultModel: 'deepseek/deepseek-v4.1-flash',
    models: [
      { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'openai/gpt-6.1-sol', name: 'GPT-6.1 Sol' },
      { id: 'google/gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro' },
      { id: 'moonshotai/kimi-k3', name: 'Kimi K3' },
      { id: 'openai/gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'z-ai/glm-5', name: 'GLM-5' }
    ],
    description: 'MartLLM OpenAI-compatible model API',
    website: 'https://martllm.com/',
    region: 'global',
    icon: 'route'
  },
  {
    id: 'standardcompute',
    name: 'Standard Compute',
    authType: 'api-key',
    apiUrl: 'https://api.stdcmpt.com/v1',
    modelsUrl: 'https://api.stdcmpt.com/v1/models',
    models: [
      { id: 'StandardCompute', name: 'StandardCompute (routed)' },
      { id: 'anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
      { id: 'openai/gpt-5.6-sol', name: 'GPT-5.6 Sol' },
      { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'z-ai/glm-5.3', name: 'GLM 5.3' },
      { id: 'moonshotai/kimi-k3', name: 'Kimi K3' }
    ],
    description: 'Standard Compute OpenAI-compatible LLM gateway',
    website: 'https://standardcompute.com/',
    region: 'global',
    icon: 'route'
  },
  {
    id: 'requesty',
    name: 'Requesty',
    authType: 'api-key',
    apiUrl: 'https://router.requesty.ai/v1',
    modelsUrl: 'https://router.requesty.ai/v1/models',
    models: [
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini' },
      { id: 'openai/gpt-4o', name: 'GPT-4o' },
      { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }
    ],
    description: 'Requesty router with 400+ models across providers',
    website: 'https://requesty.ai/',
    region: 'global',
    icon: 'route',
    notes: 'OpenAI-compatible. Supports optional HTTP-Referer and X-Title headers'
  },
  {
    id: 'groq',
    name: 'Groq',
    authType: 'api-key',
    apiUrl: 'https://api.groq.com/openai/v1',
    modelsUrl: 'https://api.groq.com/openai/v1/models',
    models: [
      { id: 'meta-llama/llama-4-maverick-17b-128e-instruct', name: 'Llama 4 Maverick' },
      { id: 'meta-llama/llama-4-scout-17b-16e-instruct', name: 'Llama 4 Scout' },
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B' }
    ],
    description: 'Groq ultra-fast inference',
    website: 'https://console.groq.com/',
    region: 'global',
    icon: 'zap',
    notes: 'Do not set temperature=0, use 0.01 instead. Strict rate limits, implement exponential backoff'
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    authType: 'api-key',
    apiUrl: 'https://api.mistral.ai/v1',
    modelsUrl: 'https://api.mistral.ai/v1/models',
    models: [
      { id: 'mistral-large-2512', name: 'Mistral Large' },
      { id: 'mistral-medium-3.1', name: 'Mistral Medium 3.1' },
      { id: 'codestral-2508', name: 'Codestral' }
    ],
    description: 'Mistral AI French models',
    website: 'https://console.mistral.ai/',
    region: 'global',
    icon: 'wind',
    notes: 'safe_prompt parameter for content filtering'
  },
  {
    id: 'deepinfra',
    name: 'DeepInfra',
    authType: 'api-key',
    apiUrl: 'https://api.deepinfra.com/v1/openai',
    modelsUrl: 'https://api.deepinfra.com/v1/openai/models',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3' },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1' },
      { id: 'Qwen/Qwen3-235B-A22B-Instruct-2507', name: 'Qwen3 235B' }
    ],
    description: 'DeepInfra cost-effective inference',
    website: 'https://deepinfra.com/',
    region: 'global',
    icon: 'server',
    notes: 'Cold models may have 10s+ startup delay'
  },
  {
    id: 'together',
    name: 'Together AI',
    authType: 'api-key',
    apiUrl: 'https://api.together.xyz/v1',
    modelsUrl: 'https://api.together.xyz/v1/models',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3' },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1' },
      { id: 'meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8', name: 'Llama 4 Maverick' }
    ],
    description: 'Together AI inference platform',
    website: 'https://api.together.xyz/',
    region: 'global',
    icon: 'users',
    notes: 'Supports repetition_penalty parameter'
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    authType: 'api-key',
    apiUrl: 'https://api.fireworks.ai/inference/v1',
    modelsUrl: 'https://api.fireworks.ai/inference/v1/models',
    models: [
      { id: 'accounts/fireworks/models/deepseek-v3p2', name: 'DeepSeek V3.2' },
      { id: 'accounts/fireworks/models/deepseek-r1-0528', name: 'DeepSeek R1' },
      { id: 'accounts/fireworks/models/qwen3-coder-480b-a35b-instruct', name: 'Qwen3 Coder 480B' }
    ],
    description: 'Fireworks AI fast inference',
    website: 'https://fireworks.ai/',
    region: 'global',
    icon: 'flame',
    notes: 'Model IDs have long path format'
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    authType: 'api-key',
    apiUrl: 'https://api.x.ai/v1',
    modelsUrl: 'https://api.x.ai/v1/models',
    models: [
      { id: 'grok-4', name: 'Grok-4' },
      { id: 'grok-4.1-fast', name: 'Grok-4.1 Fast' },
      { id: 'grok-3', name: 'Grok-3' }
    ],
    description: 'xAI Grok models',
    website: 'https://x.ai/',
    region: 'global',
    icon: 'message-circle',
    notes: 'Grok-4.1 Fast has 2M context window for agentic tasks'
  },

  {
    id: 'litellm',
    name: 'LiteLLM',
    authType: 'api-key',
    apiUrl: 'http://localhost:4000',
    apiUrlIsDefault: true,
    modelsUrl: 'http://localhost:4000/v1/models',
    models: [],
    description: 'AI gateway proxy for 100+ LLM providers',
    website: 'https://github.com/BerriAI/litellm',
    region: 'global',
    icon: 'network',
    notes: 'Models are auto-discovered from the proxy. Set your proxy URL and optional API key'
  },

  // ============================================================================
  // OAuth Providers
  // ============================================================================
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    authType: 'oauth',
    apiUrl: 'https://api.githubcopilot.com',
    models: [], // Fetched dynamically after OAuth login
    description: 'Login with GitHub account',
    website: 'https://github.com/features/copilot',
    region: 'global',
    icon: 'github'
  },
  {
    id: 'claude',
    name: 'Claude (OAuth)',
    authType: 'oauth',
    apiUrl: 'https://api.anthropic.com',
    models: [
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' }
    ],
    description: 'Login with Claude.ai account (Pro/Max subscription)',
    website: 'https://claude.ai/',
    region: 'global',
    icon: 'brain',
    notes: 'Uses OAuth PKCE flow. Requires anthropic-beta: oauth-2025-04-20 header. Tool names must be prefixed with mcp_'
  },
  {
    id: CHATGPT_PROVIDER_ID,
    name: 'ChatGPT',
    authType: 'oauth',
    apiUrl: 'https://chatgpt.com/backend-api/codex',
    apiType: 'responses',
    models: [
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
      { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' },
      { id: 'gpt-6-astra', name: 'GPT-6-Astra' },
      { id: 'gpt-6-sol', name: 'GPT-6-Sol' },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna' }
    ],
    description: 'Login with ChatGPT account (Plus/Pro/Business subscription)',
    website: 'https://chatgpt.com/',
    region: 'global',
    icon: 'terminal',
    notes: 'Speaks the Codex Responses wire. Requests are reshaped by the Codex request adapter.'
  },
]

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Get provider by ID
 */
export function getBuiltinProvider(id: ProviderId): BuiltinProvider | undefined {
  return BUILTIN_PROVIDERS.find(p => p.id === id)
}

/**
 * Check if a provider ID is built-in
 */
export function isBuiltinProvider(id: string): boolean {
  return BUILTIN_PROVIDERS.some(p => p.id === id)
}

/**
 * Get all recommended providers
 */
export function getRecommendedProviders(): BuiltinProvider[] {
  return BUILTIN_PROVIDERS.filter(p => p.recommended)
}

/**
 * Get providers by region
 */
export function getProvidersByRegion(region: 'cn' | 'global'): BuiltinProvider[] {
  return BUILTIN_PROVIDERS.filter(p => p.region === region)
}

/**
 * Get all API-key based providers (exclude OAuth)
 */
export function getApiKeyProviders(): BuiltinProvider[] {
  return BUILTIN_PROVIDERS.filter(p => p.authType === 'api-key')
}

/**
 * Get provider display info for UI
 */
export function getProviderDisplayInfo(id: ProviderId): {
  name: string
  icon: string
  description: string
} {
  const provider = getBuiltinProvider(id)
  if (provider) {
    return {
      name: provider.name,
      icon: provider.icon || 'server',
      description: provider.description || ''
    }
  }
  return {
    name: id,
    icon: 'server',
    description: ''
  }
}

/**
 * Get default model for a provider
 */
export function getDefaultModel(id: ProviderId): string | undefined {
  const provider = getBuiltinProvider(id)
  return provider?.models?.[0]?.id
}

/**
 * Check if provider requires OAuth
 */
export function isOAuthProvider(id: ProviderId): boolean {
  const provider = getBuiltinProvider(id)
  return provider?.authType === 'oauth'
}

/**
 * Check if provider is Anthropic (uses native API, not OpenAI-compat)
 */
export function isAnthropicProvider(id: ProviderId): boolean {
  return id === 'anthropic'
}

/**
 * Get all provider IDs
 */
export function getAllProviderIds(): ProviderId[] {
  return BUILTIN_PROVIDERS.map(p => p.id)
}
