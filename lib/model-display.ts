// Display-only labels for model IDs and provider names (2.0 UI).
// Never used in storage, queries, server actions, receipts, statements, exports, API or CLI.
// Conservative by design: only known patterns are shortened; anything else returns the raw id
// unchanged and never guesses a version.

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  xai: "xAI",
  groq: "Groq",
  together: "Together",
  azure: "Azure OpenAI",
  local: "Local model",
};

const VENDOR_PREFIX_RE = /^[a-z0-9._-]+\//i;
const TRAILING_DATE_RE = /(?:-(?:20\d{6}|20\d{2}-\d{2}-\d{2})|@20\d{6})$/;

const CLAUDE_FAMILY_FIRST_RE = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/i;
const CLAUDE_VERSION_FIRST_RE = /^claude-(\d+)(?:-(\d+))?-([a-z]+)$/i;
const OPENAI_GPT_RE = /^gpt-([0-9][a-zA-Z0-9._-]*)$/i;
const OPENAI_O_SERIES_RE = /^(o\d+)(?:-(mini|nano))?$/;
const GEMINI_RE = /^gemini-(\d+(?:\.\d+)?)-(pro|flash|ultra|nano)(?:-(lite))?$/i;

function capitalize(word: string): string {
  return word.length === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

export function providerDisplayName(provider: string): string {
  const key = provider.trim().toLowerCase();
  return PROVIDER_DISPLAY_NAMES[key] ?? provider;
}

export function modelShortName(provider: string, modelId: string): string {
  if (!modelId || modelId.includes("*") || provider.trim().toLowerCase() === "local") {
    return modelId;
  }

  const candidate = modelId
    .replace(VENDOR_PREFIX_RE, "")
    .replace(TRAILING_DATE_RE, "");

  const claudeNew = CLAUDE_FAMILY_FIRST_RE.exec(candidate);
  if (claudeNew?.[1] && claudeNew[2]) {
    const family = claudeNew[1];
    const major = claudeNew[2];
    const minor = claudeNew[3];
    return `${capitalize(family)} ${minor ? `${major}.${minor}` : major}`;
  }

  const claudeOld = CLAUDE_VERSION_FIRST_RE.exec(candidate);
  if (claudeOld?.[1] && claudeOld[3]) {
    const major = claudeOld[1];
    const minor = claudeOld[2];
    const family = claudeOld[3];
    return `${capitalize(family)} ${minor ? `${major}.${minor}` : major}`;
  }

  const gpt = OPENAI_GPT_RE.exec(candidate);
  if (gpt?.[1]) {
    const rest = gpt[1].replace(/-(mini|nano)(?=-|$)/gi, (_, tier: string) => ` ${tier.toLowerCase()}`);
    return `GPT-${rest}`;
  }

  const oSeries = OPENAI_O_SERIES_RE.exec(candidate);
  if (oSeries?.[1]) {
    const base = oSeries[1];
    const tier = oSeries[2];
    return tier ? `${base} ${tier}` : base;
  }

  const gemini = GEMINI_RE.exec(candidate);
  if (gemini?.[1] && gemini[2]) {
    const version = gemini[1];
    const tier = gemini[2];
    const sub = gemini[3];
    return sub
      ? `Gemini ${version} ${capitalize(tier)} ${capitalize(sub)}`
      : `Gemini ${version} ${capitalize(tier)}`;
  }

  return modelId;
}
