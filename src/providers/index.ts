import type { OpenDiveSettings } from "../core/types.js";
import { AnthropicProvider } from "./anthropic.js";
import { DemoOpenDiveProvider } from "./demo.js";
import {
  clearProviderCatalogCache,
  discoverProviderCatalog,
  getCachedProviderCatalog,
  getDiscoveredMagpieBaseUrl,
  inferProviderSourceId,
  isLocalGatewayUrl,
  normalizeV1BaseUrl,
  resolveMagpieCandidateBaseUrl,
  type DiscoveryOptions,
  type ProviderCatalog,
  type ProviderDescriptor,
  type ProviderSourceGroup,
  type ProviderSourceId,
  type ProviderSourceStatus
} from "./discovery.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAICompatProvider } from "./openai-compat.js";
import { OpenAITerraProvider } from "./openai-responses.js";
import type { PlannerProvider } from "./types.js";

export {
  clearProviderCatalogCache,
  discoverProviderCatalog,
  getCachedProviderCatalog,
  getDiscoveredMagpieBaseUrl,
  resolveMagpieCandidateBaseUrl,
  type DiscoveryOptions,
  type ProviderCatalog,
  type ProviderDescriptor,
  type ProviderSourceGroup,
  type ProviderSourceId,
  type ProviderSourceStatus
};

function isResponsesModel(bareModel: string, vendor: string): boolean {
  return (
    vendor === "openai-responses" ||
    /^gpt-[56]/i.test(bareModel) ||
    /(?:terra|sol|astra|luna)/i.test(bareModel)
  );
}

function isGatewayPrefixedModel(model: string): boolean {
  return /^[^/\s]+\/[^/\s]+/i.test(model.trim());
}

export function listProviderDescriptors(
  env = process.env,
  settings?: Partial<OpenDiveSettings>
): ProviderDescriptor[] {
  const cached = getCachedProviderCatalog();
  const envProvider = env.OPENDIVE_PROVIDER || env.SKYDIVE_PROVIDER;
  if (cached && cached.models.length > 0 && !settings?.provider && !envProvider) {
    return cached.models;
  }

  const hasOpenAI = Boolean(settings?.customApiKey || env.OPENAI_API_KEY);
  const descriptors: ProviderDescriptor[] = [
    {
      spec: "openai:gpt-4o",
      label: "OpenAI GPT-4o (Vision Streaming)",
      requiresKey: true,
      configured: hasOpenAI,
      sourceId: "chatgpt"
    },
    {
      spec: "openai:gpt-6.1-terra",
      label: "OpenAI GPT-6.1 Terra (Responses API)",
      requiresKey: true,
      configured: hasOpenAI,
      sourceId: "chatgpt"
    },
    {
      spec: "deepseek:deepseek-chat",
      label: "DeepSeek Chat",
      requiresKey: true,
      configured: Boolean(env.DEEPSEEK_API_KEY),
      sourceId: "deepseek"
    },
    {
      spec: "anthropic:claude-sonnet-4-20250514",
      label: "Anthropic Claude Sonnet 4",
      requiresKey: true,
      configured: Boolean(env.ANTHROPIC_API_KEY),
      sourceId: "claude"
    },
    {
      spec: "gemini:gemini-2.5-flash",
      label: "Google Gemini 2.5 Flash",
      requiresKey: true,
      configured: Boolean(env.GEMINI_API_KEY),
      sourceId: "agy"
    }
  ];

  const extraSpecs = [settings?.provider, envProvider].filter(
    (s): s is string => Boolean(s && s.trim())
  );
  const seen = new Set(descriptors.map((d) => d.spec));
  for (const rawSpec of extraSpecs) {
    const spec = rawSpec.trim();
    if (seen.has(spec)) continue;
    if (/^(?:demo|fake|ollama):/i.test(spec)) continue;
    seen.add(spec);
    descriptors.unshift({
      spec,
      label: `Configured (${spec})`,
      requiresKey: true,
      configured: spec.startsWith("openai:") ? hasOpenAI : true,
      sourceId: inferProviderSourceId(spec)
    });
  }

  return descriptors;
}

export function resolveProvider(
  spec: string,
  env = process.env,
  settings?: Partial<OpenDiveSettings>
): PlannerProvider {
  const idx = spec.indexOf(":");
  const vendor = (idx === -1 ? spec : spec.slice(0, idx)).toLowerCase().trim();
  const model = (idx === -1 ? "" : spec.slice(idx + 1)).trim();

  const openaiKey = settings?.customApiKey || env.OPENAI_API_KEY || "";
  const openaiBase = settings?.customBaseUrl || env.OPENAI_BASE_URL || "https://api.openai.com/v1";

  switch (vendor) {
    case "demo":
    case "fake":
      return new DemoOpenDiveProvider();

    case "magpie": {
      const targetModel = model || "gpt-4o";
      const bareModel = targetModel.includes("/") ? targetModel.split("/").pop()! : targetModel;
      const magpieBase = normalizeV1BaseUrl(
        settings?.customBaseUrl ||
          env.MAGPIE_BASE_URL ||
          getDiscoveredMagpieBaseUrl() ||
          resolveMagpieCandidateBaseUrl(env, settings)
      );
      const magpieKey =
        settings?.customApiKey || env.MAGPIE_API_KEY || env.OPENAI_API_KEY || "magpie";

      if (isResponsesModel(bareModel, vendor)) {
        return new OpenAITerraProvider({
          id: spec,
          name: `Magpie ${targetModel}`,
          model: targetModel,
          apiKey: magpieKey,
          baseUrl: magpieBase,
          preferResponsesApi: true
        });
      }
      return new OpenAICompatProvider({
        id: spec,
        name: `Magpie (${targetModel})`,
        baseUrl: magpieBase,
        apiKey: magpieKey,
        model: targetModel
      });
    }

    case "chatgpt":
    case "openai":
    case "openai-responses": {
      const targetModel = model || "gpt-4o";
      const bareModel = targetModel.includes("/") ? targetModel.split("/").pop()! : targetModel;
      const autoMagpieBase =
        !settings?.customBaseUrl &&
        !env.OPENAI_BASE_URL &&
        isGatewayPrefixedModel(targetModel)
          ? getDiscoveredMagpieBaseUrl()
          : null;
      const effectiveBase = autoMagpieBase || openaiBase;
      const effectiveKey =
        autoMagpieBase && !openaiKey
          ? env.MAGPIE_API_KEY || "magpie"
          : openaiKey;

      if (isResponsesModel(bareModel, vendor)) {
        return new OpenAITerraProvider({
          id: spec,
          name: `OpenAI ${targetModel}`,
          model: targetModel,
          apiKey: effectiveKey,
          baseUrl: effectiveBase,
          preferResponsesApi: true
        });
      }
      return new OpenAICompatProvider({
        id: spec,
        name: `OpenAI (${targetModel})`,
        baseUrl: effectiveBase,
        apiKey: effectiveKey,
        model: targetModel
      });
    }

    case "deepseek": {
      const targetModel = model || "deepseek-chat";
      const base = normalizeV1BaseUrl(
        settings?.customBaseUrl || env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1"
      );
      const key = settings?.customApiKey || env.DEEPSEEK_API_KEY || "";
      return new OpenAICompatProvider({
        id: spec,
        name: `DeepSeek (${targetModel})`,
        baseUrl: base,
        apiKey: key,
        model: targetModel
      });
    }

    case "openrouter":
      return new OpenAICompatProvider({
        id: spec,
        name: `OpenRouter (${model || "anthropic/claude-sonnet-4"})`,
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: settings?.customApiKey || env.OPENROUTER_API_KEY || "",
        model: model || "anthropic/claude-sonnet-4",
        extraHeaders: { "HTTP-Referer": "https://github.com/opendive-oss", "X-Title": "OpenDive" }
      });

    case "ollama":
      return new OpenAICompatProvider({
        id: spec,
        name: `Ollama (${model || "llama3.2-vision"})`,
        baseUrl: settings?.customBaseUrl || env.OLLAMA_BASE_URL || "http://127.0.0.1:11434/v1",
        apiKey: "ollama",
        model: model || "llama3.2-vision"
      });

    case "ark":
      return new OpenAICompatProvider({
        id: spec,
        name: `Volcengine Ark (${model || "doubao-1.5-vision-pro"})`,
        baseUrl: settings?.customBaseUrl || env.ARK_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: settings?.customApiKey || env.ARK_API_KEY || "",
        model: model || "doubao-1.5-vision-pro"
      });

    case "claude":
    case "anthropic":
      return new AnthropicProvider(
        model || "claude-sonnet-4-20250514",
        settings?.customApiKey || env.ANTHROPIC_API_KEY || "",
        settings?.customBaseUrl || env.ANTHROPIC_BASE_URL
      );

    case "agy":
    case "gemini":
      return new GeminiProvider(
        model || "gemini-2.5-flash",
        settings?.customApiKey || env.GEMINI_API_KEY || "",
        settings?.customBaseUrl || env.GEMINI_BASE_URL
      );

    default:
      if (isLocalGatewayUrl(env.MAGPIE_BASE_URL)) {
        return new OpenAICompatProvider({
          id: spec,
          name: `Magpie (${spec})`,
          baseUrl: normalizeV1BaseUrl(env.MAGPIE_BASE_URL!),
          apiKey: settings?.customApiKey || env.MAGPIE_API_KEY || "magpie",
          model: spec
        });
      }
      return new DemoOpenDiveProvider();
  }
}
