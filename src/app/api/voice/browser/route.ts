import { NextRequest, NextResponse } from "next/server";
import { answerSpokenQuery } from "@/lib/voiceReply";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  const data = await req.json().catch(() => ({}));
  const text = String(data.text ?? "").trim().slice(0, 240);
  if (!text) {
    return NextResponse.json({
      found: false,
      spoken_summary: "Say the business name and postcode.",
    });
  }
  try {
    const answer = await answerSpokenQuery(text);
    return NextResponse.json(answer, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json(
      { found: false, spoken_summary: "I couldn't check that just now. Please try again." },
      { status: 200 },
    );
  }
}
