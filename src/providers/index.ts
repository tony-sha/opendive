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
  isMagpieGatewayUrl,
  normalizeV1BaseUrl,
  resolveMagpieCandidateBaseUrl,
  sanitizeStatusText,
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
  isMagpieGatewayUrl,
  resolveMagpieCandidateBaseUrl,
  sanitizeStatusText,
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

  const hasOpenAI = Boolean(
    settings?.providerKeys?.openai || settings?.customApiKey || env.OPENAI_API_KEY
  );
  const descriptors: ProviderDescriptor[] = [
    {
      spec: "openai:gpt-4o",
      label: "OpenAI GPT-4o (Vision Streaming)",
      requiresKey: true,
      configured: hasOpenAI,
      sourceId: "chatgpt",
      supportsVision: true
    },
    {
      spec: "openai:gpt-6.1-terra",
      label: "OpenAI GPT-6.1 Terra (Responses API)",
      requiresKey: true,
      configured: hasOpenAI,
      sourceId: "chatgpt",
      supportsVision: true
    },
    {
      spec: "deepseek:deepseek-chat",
      label: "DeepSeek Chat",
      requiresKey: true,
      configured: Boolean(settings?.providerKeys?.deepseek || env.DEEPSEEK_API_KEY),
      sourceId: "deepseek",
      supportsVision: false
    },
    {
      spec: "anthropic:claude-sonnet-4-20250514",
      label: "Anthropic Claude Sonnet 4",
      requiresKey: true,
      configured: Boolean(settings?.providerKeys?.anthropic || env.ANTHROPIC_API_KEY),
      sourceId: "claude",
      supportsVision: true
    },
    {
      spec: "gemini:gemini-2.5-flash",
      label: "Google Gemini 2.5 Flash",
      requiresKey: true,
      configured: Boolean(settings?.providerKeys?.gemini || env.GEMINI_API_KEY),
      sourceId: "agy",
      supportsVision: true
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

  const rawCustomBase = settings?.customBaseUrl?.trim() || "";
  const customGatewayKey = (settings?.providerKeys?.custom || settings?.customApiKey || "").trim();

  switch (vendor) {
    case "demo":
    case "fake":
      return new DemoOpenDiveProvider();

    case "custom": {
      const targetModel = model || "gpt-4o";
      const bareModel = targetModel.includes("/") ? targetModel.split("/").pop()! : targetModel;
      const customBase = normalizeV1BaseUrl(
        rawCustomBase || env.OPENAI_BASE_URL || "https://api.openai.com/v1"
      );
      const effectiveKey =
        customGatewayKey ||
        settings?.providerKeys?.openai?.trim() ||
        env.OPENAI_API_KEY?.trim() ||
        (isLocalGatewayUrl(customBase) ? "local" : "");

      const extraHeaders: Record<string, string> = {};
      if (/openrouter\.ai/i.test(customBase)) {
        extraHeaders["HTTP-Referer"] = "https://github.com/tony-sha/opendive";
        extraHeaders["X-Title"] = "OpenDive";
      }
      if (/azure\.com/i.test(customBase) && effectiveKey) {
        extraHeaders["api-key"] = effectiveKey;
      }

      if (isResponsesModel(bareModel, vendor)) {
        return new OpenAITerraProvider({
          id: spec,
          name: `Custom (${targetModel})`,
          model: targetModel,
          apiKey: effectiveKey,
          baseUrl: customBase,
          preferResponsesApi: true
        });
      }
      return new OpenAICompatProvider({
        id: spec,
        name: `Custom (${targetModel})`,
        baseUrl: customBase,
        apiKey: effectiveKey,
        model: targetModel,
        extraHeaders: Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined
      });
    }

    case "magpie": {
      const targetModel = model || "gpt-4o";
      const bareModel = targetModel.includes("/") ? targetModel.split("/").pop()! : targetModel;
      const magpieBase = normalizeV1BaseUrl(
        (isMagpieGatewayUrl(rawCustomBase) ? rawCustomBase : "") ||
          env.MAGPIE_BASE_URL ||
          getDiscoveredMagpieBaseUrl() ||
          resolveMagpieCandidateBaseUrl(env, settings)
      );
      const magpieKey =
        env.MAGPIE_API_KEY ||
        (isMagpieGatewayUrl(rawCustomBase) ? customGatewayKey : "") ||
        env.OPENAI_API_KEY ||
        "magpie";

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
      const explicitOpenAiKey = settings?.providerKeys?.openai?.trim() || "";
      const envOpenAiKey = env.OPENAI_API_KEY?.trim() || "";
      const hasRealEnvOpenAiKey = Boolean(envOpenAiKey && envOpenAiKey.toLowerCase() !== "magpie");
      const nonMagpieEnvBase =
        env.OPENAI_BASE_URL && !isMagpieGatewayUrl(env.OPENAI_BASE_URL)
          ? env.OPENAI_BASE_URL
          : undefined;

      const autoMagpieBase =
        !explicitOpenAiKey &&
        !rawCustomBase &&
        (!env.OPENAI_BASE_URL || isMagpieGatewayUrl(env.OPENAI_BASE_URL)) &&
        isGatewayPrefixedModel(targetModel)
          ? getDiscoveredMagpieBaseUrl() ||
            (isMagpieGatewayUrl(env.OPENAI_BASE_URL) ? env.OPENAI_BASE_URL! : null)
          : null;

      let effectiveBase: string;
      let effectiveKey: string;

      if (explicitOpenAiKey) {
        effectiveBase = nonMagpieEnvBase || "https://api.openai.com/v1";
        effectiveKey = explicitOpenAiKey;
      } else if (autoMagpieBase) {
        effectiveBase = autoMagpieBase;
        effectiveKey = env.MAGPIE_API_KEY || settings?.customApiKey || envOpenAiKey || "magpie";
      } else if (rawCustomBase && !hasRealEnvOpenAiKey) {
        effectiveBase = normalizeV1BaseUrl(rawCustomBase);
        effectiveKey =
          customGatewayKey || envOpenAiKey || (isLocalGatewayUrl(effectiveBase) ? "local" : "");
      } else if (rawCustomBase && hasRealEnvOpenAiKey) {
        effectiveBase = nonMagpieEnvBase || "https://api.openai.com/v1";
        effectiveKey = envOpenAiKey;
      } else {
        const legacyCustomKey = settings?.customApiKey?.trim() || "";
        const hasRealLegacyKey = Boolean(legacyCustomKey && legacyCustomKey.toLowerCase() !== "magpie");
        effectiveBase =
          (hasRealLegacyKey && isMagpieGatewayUrl(env.OPENAI_BASE_URL)
            ? "https://api.openai.com/v1"
            : env.OPENAI_BASE_URL) || "https://api.openai.com/v1";
        effectiveKey = legacyCustomKey || envOpenAiKey || "";
      }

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
      const key = (
        settings?.providerKeys?.deepseek ||
        env.DEEPSEEK_API_KEY ||
        (!rawCustomBase ? settings?.customApiKey : "") ||
        ""
      ).trim();
      const base = normalizeV1BaseUrl(
        env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1"
      );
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
        apiKey: customGatewayKey || env.OPENROUTER_API_KEY || "",
        model: model || "anthropic/claude-sonnet-4",
        extraHeaders: { "HTTP-Referer": "https://github.com/tony-sha/opendive", "X-Title": "OpenDive" }
      });

    case "ollama":
      return new OpenAICompatProvider({
        id: spec,
        name: `Ollama (${model || "llama3.2-vision"})`,
        baseUrl: rawCustomBase || env.OLLAMA_BASE_URL || "http://127.0.0.1:11434/v1",
        apiKey: "ollama",
        model: model || "llama3.2-vision"
      });

    case "ark":
      return new OpenAICompatProvider({
        id: spec,
        name: `Volcengine Ark (${model || "doubao-1.5-vision-pro"})`,
        baseUrl: rawCustomBase || env.ARK_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: customGatewayKey || env.ARK_API_KEY || "",
        model: model || "doubao-1.5-vision-pro"
      });

    case "claude":
    case "anthropic": {
      const key = (
        settings?.providerKeys?.anthropic ||
        env.ANTHROPIC_API_KEY ||
        (!rawCustomBase ? settings?.customApiKey : "") ||
        ""
      ).trim();
      return new AnthropicProvider(
        model || "claude-sonnet-4-20250514",
        key,
        env.ANTHROPIC_BASE_URL
      );
    }

    case "agy":
    case "gemini": {
      const key = (
        settings?.providerKeys?.gemini ||
        env.GEMINI_API_KEY ||
        (!rawCustomBase ? settings?.customApiKey : "") ||
        ""
      ).trim();
      return new GeminiProvider(
        model || "gemini-2.5-flash",
        key,
        env.GEMINI_BASE_URL
      );
    }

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
