import type { google } from "@ai-sdk/google";
import { wrapLanguageModel } from "ai";

// The v4 model type all three providers (Google, Anthropic, OpenAI) return.
type Model = ReturnType<typeof google>;
type StreamParams = Parameters<Model["doStream"]>[0];
type StreamResult = Awaited<ReturnType<Model["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

/** How long the primary model gets to start answering before the fallback takes over. */
const FIRST_CHUNK_MS = 6_000;
/** After the primary fails, skip it for this long so later requests and agent steps don't wait again. */
const COOLDOWN_MS = 5 * 60_000;

let primaryDownUntil = 0;

/** True while the primary model is cooling down and requests go straight to the fallback. */
export const usingFallback = () => Date.now() < primaryDownUntil;

const BOOKKEEPING = new Set(["stream-start", "response-metadata", "raw"]);

class FirstChunkTimeout extends Error {
  constructor() {
    super("primary model did not start streaming in time");
  }
}

/** Quota, overload, retired-model and server errors, plus our own first-chunk timeout. */
function shouldFallBack(error: unknown) {
  if (error instanceof FirstChunkTimeout) return true;
  const e = error as { statusCode?: number; message?: string };
  if (typeof e?.statusCode === "number") return e.statusCode === 429 || e.statusCode === 404 || e.statusCode >= 500;
  return /quota|rate.?limit|RESOURCE_EXHAUSTED|high demand|overloaded|unavailable/i.test(e?.message ?? "");
}

/**
 * Opens the primary stream and waits for its first chunk. Free-tier models under
 * load often hang instead of returning 429/503, and without a deadline the request
 * runs into the route's overall timeout with no answer at all. Resolves with a
 * stream that replays the first chunk, so nothing is lost.
 */
async function streamWithDeadline(model: Model, params: StreamParams): Promise<StreamResult> {
  const controller = new AbortController();
  const outer = params.abortSignal;
  const forwardAbort = () => controller.abort(outer?.reason);
  outer?.addEventListener("abort", forwardAbort, { once: true });
  const cleanup = () => outer?.removeEventListener("abort", forwardAbort);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new FirstChunkTimeout();
      controller.abort(err);
      reject(err);
    }, FIRST_CHUNK_MS);
  });

  try {
    const result = await Promise.race([model.doStream({ ...params, abortSignal: controller.signal }), deadline]);
    const reader = result.stream.getReader();
    // Providers emit bookkeeping parts (stream-start, response-metadata) immediately,
    // even when the model then hangs. Only real output counts as "started".
    const buffered: StreamPart[] = [];
    let done = false;
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) {
        done = true;
        break;
      }
      buffered.push(next.value);
      if (!BOOKKEEPING.has((next.value as { type: string }).type)) break;
    }
    clearTimeout(timer);

    const stream = new ReadableStream<StreamPart>({
      start(c) {
        for (const part of buffered) c.enqueue(part);
        if (done) {
          cleanup();
          c.close();
        }
      },
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          c.close();
        } else c.enqueue(value);
      },
      cancel(reason) {
        cleanup();
        return reader.cancel(reason);
      },
    });
    return { ...result, stream };
  } catch (error) {
    clearTimeout(timer);
    cleanup();
    throw error;
  }
}

/**
 * Uses `primary`, but answers with `fallback` when the primary is rate-limited,
 * overloaded, retired, erroring, or too slow to start. On Gemini's free tier the
 * full Flash models are often at capacity, so the lite fallback keeps the chat
 * working. After a failure the primary is skipped for a few minutes, so each
 * step of a multi-step tool loop doesn't pay the timeout again.
 */
export function withFallback(primary: Model, fallback: Model) {
  const fallBack = (error: unknown) => {
    primaryDownUntil = Date.now() + COOLDOWN_MS;
    console.warn("[agent] primary model unavailable, using fallback:", (error as Error)?.message);
  };

  return wrapLanguageModel({
    model: primary,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate, params }) => {
        if (usingFallback()) return fallback.doGenerate(params);
        try {
          return await doGenerate();
        } catch (error) {
          if (params.abortSignal?.aborted || !shouldFallBack(error)) throw error;
          fallBack(error);
          return fallback.doGenerate(params);
        }
      },
      wrapStream: async ({ params }) => {
        if (usingFallback()) return fallback.doStream(params);
        try {
          return await streamWithDeadline(primary, params);
        } catch (error) {
          if (params.abortSignal?.aborted || !shouldFallBack(error)) throw error;
          fallBack(error);
          return fallback.doStream(params);
        }
      },
    },
  });
}
