import crypto from 'node:crypto';

export type LlmProviderName = 'gemini' | 'groq' | 'openrouter' | 'openai' | 'heuristic';

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
  name?: string;
  raw_model_parts?: unknown[];
}

export interface LlmCompletionResult {
  provider: LlmProviderName;
  model: string;
  content: string | null;
  tool_calls: LlmToolCall[];
  raw_model_parts?: unknown[];
  prompt_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
}

interface ProviderConfig {
  provider: Exclude<LlmProviderName, 'heuristic'>;
  endpoint: string;
  apiKey: string;
  model: string;
  inputCostPer1M: number;
  outputCostPer1M: number;
}

function cleanKey(val?: string): string {
  const trimmed = (val || '').trim();
  if (!trimmed || trimmed.startsWith('PASTE_')) return '';
  return trimmed;
}

export function resolveActiveLlmConfig(): ProviderConfig | null {
  const preferred = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  if (preferred === 'heuristic') return null;

  const geminiKey = cleanKey(process.env.GEMINI_API_KEY);
  const groqKey = cleanKey(process.env.GROQ_API_KEY);
  const openRouterKey = cleanKey(process.env.OPENROUTER_API_KEY);
  const openaiKey = cleanKey(process.env.OPENAI_API_KEY);

  const candidates: Array<ProviderConfig | null> = [
    geminiKey
      ? {
          provider: 'gemini',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: geminiKey,
          model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
          inputCostPer1M: 0.15,
          outputCostPer1M: 0.6
        }
      : null,
    groqKey
      ? {
          provider: 'groq',
          endpoint: 'https://api.groq.com/openai/v1/chat/completions',
          apiKey: groqKey,
          model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
          inputCostPer1M: 0.59,
          outputCostPer1M: 0.79
        }
      : null,
    openRouterKey
      ? {
          provider: 'openrouter',
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: openRouterKey,
          model: process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash',
          inputCostPer1M: 0.15,
          outputCostPer1M: 0.6
        }
      : null,
    openaiKey
      ? {
          provider: 'openai',
          endpoint: 'https://api.openai.com/v1/chat/completions',
          apiKey: openaiKey,
          model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
          inputCostPer1M: 0.15,
          outputCostPer1M: 0.6
        }
      : null
  ];

  if (preferred) {
    const match = candidates.find((c) => c && c.provider === preferred);
    if (match) return match;
  }

  return candidates.find((c) => c !== null) || null;
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  'additionalProperties',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'default'
]);

export function sanitizeSchemaForLlm(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(sanitizeSchemaForLlm);
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (UNSUPPORTED_SCHEMA_KEYS.has(k)) continue;
      out[k] = sanitizeSchemaForLlm(v);
    }
    return out;
  }
  return node;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  provider: string
): Promise<Response> {
  let response: Response | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(45000) });
    if (response.status !== 429 && response.status < 500) {
      break;
    }
    if (attempt < 3) {
      const retryAfterSec = Number(response.headers.get('retry-after') || 0);
      const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : (attempt + 1) * 8000;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  if (!response || !response.ok) {
    const status = response ? response.status : 0;
    const errorText = response ? await response.text().catch(() => '') : 'No response';
    throw new Error(`LLM (${provider}) HTTP ${status}: ${errorText.slice(0, 300)}`);
  }
  return response;
}

function safeJsonResponseObject(raw: string | null): Record<string, unknown> {
  if (!raw) return { result: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { text: raw };
  }
}

async function callGeminiNative(
  config: ProviderConfig,
  messages: LlmMessage[],
  tools: LlmToolDefinition[]
): Promise<LlmCompletionResult> {
  const systemText = messages
    .filter((m) => m.role === 'system' && m.content)
    .map((m) => m.content)
    .join('\n\n');

  const contents: Array<{ role: 'user' | 'model'; parts: unknown[] }> = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: m.content || '' }] });
    } else if (m.role === 'assistant') {
      if (m.raw_model_parts && m.raw_model_parts.length > 0) {
        contents.push({ role: 'model', parts: m.raw_model_parts });
      } else {
        contents.push({ role: 'model', parts: [{ text: m.content || '' }] });
      }
    } else if (m.role === 'tool') {
      const toolParts: unknown[] = [];
      while (i < messages.length && messages[i].role === 'tool') {
        const tm = messages[i];
        toolParts.push({
          functionResponse: {
            name: tm.name || 'tool',
            response: safeJsonResponseObject(tm.content)
          }
        });
        i++;
      }
      i--;
      contents.push({ role: 'user', parts: toolParts });
    }
  }

  const functionDeclarations = tools.map((t) => {
    const cleaned = sanitizeSchemaForLlm(t.function.parameters) as Record<string, unknown>;
    const props = cleaned.properties as Record<string, unknown> | undefined;
    const decl: Record<string, unknown> = {
      name: t.function.name,
      description: t.function.description
    };
    if (props && Object.keys(props).length > 0) {
      decl.parameters = cleaned;
    }
    return decl;
  });

  const url = `${config.endpoint}/models/${encodeURIComponent(config.model)}:generateContent`;
  const response = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.apiKey
      },
      body: JSON.stringify({
        systemInstruction: systemText ? { parts: [{ text: systemText }] } : undefined,
        contents,
        tools: [{ functionDeclarations }],
        generationConfig: { temperature: 0.2 }
      })
    },
    config.provider
  );

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
          functionCall?: { name: string; args?: Record<string, unknown> };
        }>;
      };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
  };

  const rawParts = data.candidates?.[0]?.content?.parts || [];
  const textContent = rawParts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();

  const toolCalls: LlmToolCall[] = rawParts
    .filter((p) => Boolean(p.functionCall))
    .map((p) => ({
      id: `call_${crypto.randomUUID().slice(0, 10)}`,
      type: 'function' as const,
      function: {
        name: p.functionCall!.name,
        arguments: JSON.stringify(p.functionCall!.args || {})
      }
    }));

  const promptTokens = data.usageMetadata?.promptTokenCount || 0;
  const completionTokens = data.usageMetadata?.candidatesTokenCount || 0;
  const cost =
    (promptTokens / 1_000_000) * config.inputCostPer1M +
    (completionTokens / 1_000_000) * config.outputCostPer1M;

  return {
    provider: config.provider,
    model: config.model,
    content: textContent || null,
    tool_calls: toolCalls,
    raw_model_parts: rawParts,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    estimated_cost_usd: Number(cost.toFixed(6))
  };
}

export async function callLlmWithTools(
  config: ProviderConfig,
  messages: LlmMessage[],
  tools: LlmToolDefinition[]
): Promise<LlmCompletionResult> {
  if (config.provider === 'gemini') {
    return callGeminiNative(config, messages, tools);
  }

  const sanitizedTools = tools.map((t) => ({
    ...t,
    function: {
      ...t.function,
      parameters: sanitizeSchemaForLlm(t.function.parameters)
    }
  }));

  const response = await fetchWithRetry(
    config.endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model,
        messages: messages.map(({ raw_model_parts, ...rest }) => rest),
        tools: sanitizedTools,
        tool_choice: 'auto',
        temperature: 0.2
      })
    },
    config.provider
  );

  const data = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: LlmToolCall[];
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
    };
  };

  const msg = data.choices?.[0]?.message;
  const promptTokens = data.usage?.prompt_tokens || 0;
  const completionTokens = data.usage?.completion_tokens || 0;
  const cost =
    (promptTokens / 1_000_000) * config.inputCostPer1M +
    (completionTokens / 1_000_000) * config.outputCostPer1M;

  return {
    provider: config.provider,
    model: config.model,
    content: msg?.content ?? null,
    tool_calls: Array.isArray(msg?.tool_calls) ? msg.tool_calls : [],
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    estimated_cost_usd: Number(cost.toFixed(6))
  };
}
