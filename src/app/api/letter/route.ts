/**
 * POST /api/letter
 * Streams a council claim-letter draft (SSE). The £ figures are passed in from
 * the deterministic engine and reproduced verbatim — the LLM only writes prose.
 */
import { NextRequest } from "next/server";
import { buildClaimLetterPrompt, draftClaimLetter, letterStream } from "@/lib/claimLetter";
import { streamChatResponse } from "@/lib/llm";
import { clampStr, clampArr } from "@/lib/sanitize";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const data = await req.json().catch(() => ({}));
  const business = data.business ?? {};
  // Bound untrusted input so the prompt can't be inflated to drive up token cost.
  const findings = clampArr<{ headline: string; annual_value: number }>(business.findings, 12);
  const findingLines = findings
    .filter((f) => f.annual_value)
    .map((f) => `- ${clampStr(f.headline, 120)}: £${Math.round(Number(f.annual_value) || 0).toLocaleString("en-GB")}/yr`)
    .join("\n");

  const prompt =
    `Write a professional email under 120 words. End with [Your name].\n` +
    buildClaimLetterPrompt(business, business.biz_name, findingLines);

  const fallback = draftClaimLetter(business);
  try {
    return letterStream(streamChatResponse(prompt), fallback);
  } catch {
    return letterStream(new Response(""), fallback);
  }
}
