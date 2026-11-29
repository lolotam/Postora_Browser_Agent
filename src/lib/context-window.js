// Approximate context windows per model family, in input tokens. Providers
// advertise exact numbers per model version; these buckets stay deliberately
// coarse and conservative, because the estimate drives a percentage bar and
// an early-compaction guard, not a hard limit.
//
// Order matters: the first rule that matches wins, so a newer, larger family
// comes before the older rule for the same prefix. Figures follow each
// provider's own model documentation (checked 2026-11-29); where a source and
// a reseller disagreed, the smaller figure is used.
const RULES = [
  // OpenAI: GPT-6 and GPT-5.4 onward advertise 1.05M; earlier GPT-5 is 400k.
  // The mini and nano sizes keep a 400k window, so they come first.
  [/^gpt-(?:5\.[4-9]|6)(?!\d)\S*-(?:mini|nano)/i, 400000],
  [/^gpt-6(?!\d)/i, 1050000],
  [/^gpt-5\.(?:[4-9](?!\d)|[1-9]\d)/i, 1050000],
  [/^gpt-5/i, 400000],
  [/^gpt-4\.1/i, 1000000],
  [/^gpt-4/i, 128000],
  [/^o[134](?![a-z])/i, 200000],
  // Anthropic: the 5 family (Opus, Sonnet, Haiku, Fable, Mythos) and Opus and
  // Sonnet 4.6 onward have a 1M window on the API; older 4.x models keep 200k.
  [/^claude-(?:opus|sonnet|haiku|fable|mythos)-5(?!\d)/i, 1000000],
  [/^claude-(?:opus|sonnet)-4[-.][6-8](?!\d)/i, 1000000],
  [/^claude-(opus|sonnet|haiku|fable|mythos)/i, 200000],
  [/^gemini/i, 1000000],
  // xAI: Grok 4.3 lists 1M, Grok 4.4 to 4.9 list 500k, older Grok 3 and 4 256k.
  [/^grok-4[-.]3(?!\d)/i, 1000000],
  [/^grok-4[-.][4-9](?!\d)/i, 500000],
  [/^grok-[34]/i, 256000],
  // Moonshot: Kimi K3 is 1M; K2 and the coding endpoint stay at 256k.
  [/^kimi-k3(?!\d)/i, 1048576],
  [/^kimi-/i, 256000],
  // Z.ai: GLM-5.2 to 5.9 are 1M, except the small Flash and Air variants.
  [/^glm-\S*-(?:flash|air)/i, 200000],
  [/^glm-5[-.][2-9](?!\d)/i, 1000000],
  [/^glm/i, 200000],
  [/^minimax/i, 1000000],
  // DeepSeek: V4 is 1M; the older chat and reasoner names keep 128k.
  [/^deepseek-v4(?!\d)/i, 1000000],
  [/^deepseek/i, 128000],
  // Alibaba: Qwen3.7 and 3.8 Max are 1M; earlier Qwen3 is 262k. The dot is
  // required: "qwen3-8b" is a parameter count, not version 3.8.
  [/^qwen-?3\.[7-8]-max/i, 1000000],
  [/^qwen/i, 262144],
  [/nemotron/i, 128000],
  [/^apodex/i, 128000],
];

// The conservative answer for a model this table does not know.
const DEFAULT_WINDOW = 128000;

export function contextWindowFor(model = '') {
  // A gateway prefixes the maker ("anthropic/claude-opus-5-5"); the rules
  // start at the model name, so the prefix goes first.
  const name = String(model ?? '').replace(/^[^/\s]+\//, '');
  for (const [pattern, window] of RULES) {
    if (pattern.test(name)) return window;
  }
  return DEFAULT_WINDOW;
}
