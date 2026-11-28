import { describe, expect, it } from "vitest";
import { modelShortName, providerDisplayName } from "@/lib/model-display";

describe("modelShortName", () => {
  it("shortens known Claude family-first and version-first patterns", () => {
    expect(modelShortName("anthropic", "claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelShortName("anthropic", "claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelShortName("anthropic", "claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelShortName("anthropic", "claude-sonnet-4")).toBe("Sonnet 4");
    expect(modelShortName("anthropic", "claude-3-5-sonnet")).toBe("Sonnet 3.5");
    expect(modelShortName("anthropic", "claude-3-5-sonnet-20241022")).toBe("Sonnet 3.5");
  });

  it("shortens known OpenAI GPT and o-series patterns", () => {
    expect(modelShortName("openai", "gpt-5")).toBe("GPT-5");
    expect(modelShortName("openai", "gpt-5-mini")).toBe("GPT-5 mini");
    expect(modelShortName("openai", "gpt-5-nano")).toBe("GPT-5 nano");
    expect(modelShortName("openai", "gpt-4o-mini")).toBe("GPT-4o mini");
    expect(modelShortName("openai", "gpt-4.1-mini")).toBe("GPT-4.1 mini");
    expect(modelShortName("openai", "gpt-4-turbo")).toBe("GPT-4-turbo");
    expect(modelShortName("openai", "o3")).toBe("o3");
    expect(modelShortName("openai", "o4-mini")).toBe("o4 mini");
  });

  it("shortens known Gemini patterns", () => {
    expect(modelShortName("gemini", "gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(modelShortName("gemini", "gemini-2.5-flash-lite")).toBe("Gemini 2.5 Flash Lite");
    expect(modelShortName("gemini", "gemini-2.5-flash")).toBe("Gemini 2.5 Flash");
  });

  it("strips OpenRouter vendor prefixes and trailing date stamps on known models", () => {
    expect(modelShortName("openrouter", "anthropic/claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(modelShortName("openrouter", "openai/gpt-4o-mini")).toBe("GPT-4o mini");
    expect(modelShortName("openrouter", "google/gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(modelShortName("anthropic", "claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelShortName("anthropic", "claude-sonnet-4-5-2025-10-01")).toBe("Sonnet 4.5");
    expect(modelShortName("anthropic", "claude-sonnet-4-5@20251001")).toBe("Sonnet 4.5");
    expect(modelShortName("openai", "gpt-4o-mini-2024-07-18")).toBe("GPT-4o mini");
    expect(modelShortName("openai", "o4-mini-2025-04-16")).toBe("o4 mini");
  });

  it("returns unknown, wildcard, and non-shortened model IDs byte-for-byte", () => {
    const unchanged: Array<[string, string]> = [
      ["deepseek", "deepseek-chat"],
      ["mistral", "mistral-large-latest"],
      ["groq", "llama-3.3-70b-versatile"],
      ["together", "meta-llama/Llama-3.3-70B-Instruct-Turbo"],
      ["local", "qwen3:8b"],
      ["openai", "gpt-4.1*"],
      ["anthropic", "claude-sonnet-4*"],
      ["openrouter", "deepseek/deepseek-chat"],
      ["custom", "Custom-Model_v9-20251001"],
      ["openai", ""],
    ];

    for (const [provider, raw] of unchanged) {
      expect(modelShortName(provider, raw)).toBe(raw);
    }
  });
});

describe("providerDisplayName", () => {
  it("maps every known provider and preserves unknown values as given", () => {
    expect(providerDisplayName("anthropic")).toBe("Anthropic");
    expect(providerDisplayName("openai")).toBe("OpenAI");
    expect(providerDisplayName("gemini")).toBe("Google Gemini");
    expect(providerDisplayName("openrouter")).toBe("OpenRouter");
    expect(providerDisplayName("mistral")).toBe("Mistral");
    expect(providerDisplayName("deepseek")).toBe("DeepSeek");
    expect(providerDisplayName("xai")).toBe("xAI");
    expect(providerDisplayName("groq")).toBe("Groq");
    expect(providerDisplayName("together")).toBe("Together");
    expect(providerDisplayName("azure")).toBe("Azure OpenAI");
    expect(providerDisplayName("local")).toBe("Local model");
    expect(providerDisplayName("Anthropic")).toBe("Anthropic");
    expect(providerDisplayName("custom-gateway")).toBe("custom-gateway");
  });
});
