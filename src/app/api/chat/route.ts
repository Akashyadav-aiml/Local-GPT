/**
 * SERVER-ONLY proxy: POST /api/chat
 *
 * Translates the app's {@link ChatRequest} into an {@link OllamaChatRequest},
 * forwards it to the local Ollama daemon, and streams the upstream NDJSON body
 * straight back to the client (passthrough). Stores nothing. The client never
 * talks to :11434 directly (this avoids browser CORS).
 */

import { NextResponse } from "next/server";
import type { ChatRequest, OllamaChatRequest, OllamaMessage } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function ollamaBaseUrl(): string {
  return process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
}

export async function POST(request: Request): Promise<Response> {
  let body: ChatRequest;
  try {
    body = (await request.json()) as ChatRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body." }, { status: 400 });
  }

  if (
    !body ||
    typeof body.model !== "string" ||
    !Array.isArray(body.messages) ||
    typeof body.parameters !== "object" ||
    body.parameters === null
  ) {
    return NextResponse.json({ error: "Malformed chat request." }, { status: 400 });
  }

  const messages: OllamaMessage[] = [];
  const systemPrompt = body.systemPrompt?.trim();
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  for (const m of body.messages) {
    const message: OllamaMessage = { role: m.role, content: m.content };
    // Carry base64 images (no data: prefix) through to vision-capable models.
    if (Array.isArray(m.images) && m.images.length > 0) {
      message.images = m.images;
    }
    messages.push(message);
  }

  const params = body.parameters;
  const upstreamRequest: OllamaChatRequest = {
    model: body.model,
    messages,
    stream: true,
    options: {
      temperature: params.temperature,
      top_p: params.topP,
      num_predict: params.maxTokens,
    },
  };

  let upstream: Response;
  try {
    upstream = await fetch(`${ollamaBaseUrl()}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(upstreamRequest),
      // Cancel the upstream fetch when the client disconnects / aborts.
      signal: request.signal,
    });
  } catch (err) {
    const message =
      err instanceof Error
        ? `Could not reach Ollama: ${err.message}`
        : "Could not reach Ollama.";
    return NextResponse.json({ error: message }, { status: 502 });
  }

  if (!upstream.ok || !upstream.body) {
    let message = `Ollama returned ${upstream.status}.`;
    try {
      const text = await upstream.text();
      if (text) message = text;
    } catch {
      // keep status-based message
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }

  // Passthrough the NDJSON stream verbatim.
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
