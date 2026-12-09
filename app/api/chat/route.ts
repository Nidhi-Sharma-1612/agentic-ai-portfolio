import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import { openai } from "@ai-sdk/openai";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  toUIMessageStream,
} from "ai";
import { agentInstructions, agentTools } from "@/lib/agent-context";
import { classifyQuestion, LIMITS, looksLikeInjection, REFUSALS, sanitizeMessages, textOf } from "@/lib/guardrails";
import { usingFallback, withFallback } from "@/lib/model-fallback";
import { clientIp, rateLimit, sameOrigin } from "@/lib/rate-limit";

export const maxDuration = 30;

// `guard` is a smaller, cheaper model for the topic classifier. On Gemini it also
// has its own free-tier quota, so classification doesn't eat the agent's allowance.
const GUARD_GEMINI = process.env.AI_GUARD_MODEL || "gemini-3.1-flash-lite";
const MODELS = {
  anthropic: {
    defaultId: "claude-haiku-4-5",
    make: (id: string) => anthropic(id),
    guardId: "claude-haiku-4-5",
    guard: () => anthropic("claude-haiku-4-5"),
  },
  openai: {
    defaultId: "gpt-4o-mini",
    make: (id: string) => openai(id),
    guardId: "gpt-4o-mini",
    guard: () => openai("gpt-4o-mini"),
  },
  google: {
    defaultId: "gemini-3.8-flash",
    make: (id: string) => google(id),
    guardId: GUARD_GEMINI,
    guard: () => google(GUARD_GEMINI),
  },
};

/** "gemini-3.1-flash-lite" -> "Gemini 3.1 Flash Lite", "gpt-4o-mini" -> "GPT-4o Mini". */
const prettyModel = (id: string) =>
  id
    .split("-")
    .map((w) => (/^(gpt|ai)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")
    .replace(/^GPT (\w)/, "GPT-$1")
    .replace(/(\d) (\d)/g, "$1.$2");
const KEYS = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
} as const;

/** Model chosen via env. AI_PROVIDER = google (default) | anthropic | openai. */
function getModel() {
  const provider = (process.env.AI_PROVIDER || "google").toLowerCase() as keyof typeof MODELS;
  if (!(provider in MODELS) || !process.env[KEYS[provider]]) return null;
  const { defaultId, make, guardId, guard } = MODELS[provider];
  const id = process.env.AI_MODEL || defaultId;
  const lite = guard();
  // If the main model is rate-limited, overloaded or slow to start, the lite model answers instead.
  return {
    label: () => prettyModel(usingFallback() ? guardId : id),
    model: id === guardId ? lite : withFallback(make(id), lite),
    guard: lite,
  };
}

const json = (status: number, error: string, headers?: HeadersInit) => Response.json({ error }, { status, headers });

/** A fixed reply streamed in the same format as the agent, without calling the LLM. */
function cannedReply(text: string, guardrail: string) {
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      writer.write({ type: "start", messageMetadata: { guardrail } });
      writer.write({ type: "text-start", id: "guardrail" });
      writer.write({ type: "text-delta", id: "guardrail", delta: text });
      writer.write({ type: "text-end", id: "guardrail" });
      writer.write({ type: "finish" });
    },
  });
  return createUIMessageStreamResponse({ stream });
}

function withLimitHeaders(res: Response, remaining: number) {
  res.headers.set("X-RateLimit-Remaining", String(remaining));
  res.headers.set("Cache-Control", "no-store");
  return res;
}

/** Health check so the UI can show whether the agent is online and which model it uses. */
export function GET() {
  const active = getModel();
  return Response.json(
    { online: Boolean(active), model: active?.label() ?? null },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(req: Request) {
  const active = getModel();
  if (!active) return json(503, "offline");

  // Cheap checks first, before any work or LLM spend.
  if (!sameOrigin(req)) return json(403, "forbidden");
  if (!req.headers.get("content-type")?.includes("application/json")) return json(415, "bad_request");
  if (Number(req.headers.get("content-length") ?? 0) > LIMITS.bodyBytes) return json(413, "too_large");

  const limit = await rateLimit(clientIp(req));
  if (!limit.ok) {
    return json(429, "rate_limited", {
      "Retry-After": String(limit.retryAfter),
      "X-RateLimit-Scope": limit.tier ?? "",
    });
  }

  let raw: string;
  try {
    raw = await req.text();
    if (raw.length > LIMITS.bodyBytes) return json(413, "too_large");
  } catch {
    return json(400, "bad_request");
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, "bad_request");
  }
  const messages = sanitizeMessages(body);
  if (!messages) return json(400, "bad_request");

  // Guardrails: regex screen, then a small LLM classifier.
  const question = textOf(messages.at(-1)!);
  if (looksLikeInjection(question)) {
    return withLimitHeaders(cannedReply(REFUSALS.injection, "injection"), limit.remaining);
  }
  const verdict = await classifyQuestion(active.guard, messages);
  if (verdict !== "allowed") {
    return withLimitHeaders(cannedReply(REFUSALS[verdict], verdict), limit.remaining);
  }

  const result = streamText({
    model: active.model,
    instructions: agentInstructions,
    messages: await convertToModelMessages(messages),
    tools: agentTools,
    stopWhen: isStepCount(4),
    maxOutputTokens: 500,
    temperature: 0.3,
    // One retry only: retrying a quota error just burns more of the quota.
    maxRetries: 1,
    abortSignal: AbortSignal.any([req.signal, AbortSignal.timeout(25_000)]),
  });

  const res = createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.stream,
      // Never leak provider/internal error details to the browser.
      onError: (error) =>
        /quota|rate.?limit|RESOURCE_EXHAUSTED|429|high demand|overloaded|503/i.test(
          String((error as Error)?.message ?? error),
        )
          ? "I'm getting a lot of questions right now. Please try again in about a minute."
          : "The agent hit an error. Please try again in a moment.",
    }),
  });
  return withLimitHeaders(res, limit.remaining);
}
