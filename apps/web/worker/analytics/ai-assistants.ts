/**
 * AI assistant attribution: name → lowercase aliases. Aliases are referrer hosts
 * (sans www.), Android app ids seen as `android-app://` referrers, and bare
 * utm_source values taggers use.
 */
export const AI_ASSISTANTS: Record<string, string[]> = {
  ChatGPT: ["chatgpt.com", "chat.openai.com", "com.openai.chatgpt", "chatgpt"],
  Claude: ["claude.ai", "com.anthropic.claude", "claude"],
  Perplexity: ["perplexity.ai", "ai.perplexity.app.android", "perplexity"],
  Gemini: ["gemini.google.com", "bard.google.com", "com.google.android.apps.bard", "gemini"],
  Copilot: ["copilot.microsoft.com", "copilot.com", "com.microsoft.copilot", "copilot"],
  "Meta AI": ["meta.ai", "l.meta.ai"],
  Grok: ["grok.com", "ai.x.grok", "grok"],
  DeepSeek: ["deepseek.com", "chat.deepseek.com", "com.deepseek.chat", "deepseek"],
  Mistral: ["chat.mistral.ai"],
  "Duck.ai": ["duck.ai"],
  Lumo: ["lumo.proton.me"],
};

export const AI_ASSISTANT_NAMES = Object.keys(AI_ASSISTANTS);

/** Lowercase alias → assistant name, for normalizing filter values. */
export const AI_ASSISTANT_ALIASES = new Map(
  Object.entries(AI_ASSISTANTS).flatMap(([name, aliases]) =>
    aliases.map((alias) => [alias, name] as const),
  ),
);
