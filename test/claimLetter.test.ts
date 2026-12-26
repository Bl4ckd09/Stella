import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as webLetter } from "../src/app/api/letter/route";
import { POST as voiceLetter } from "../src/app/api/voice-letter/route";
import { buildClaimLetterPrompt, draftClaimLetter, letterStream } from "../src/lib/claimLetter";
import { chat, streamChatResponse } from "@/lib/llm";
import { sendSms } from "@/lib/sms";

const property = vi.hoisted(() => ({
  name: "Shop and premises",
  address: "49 Leather Lane",
  postcode: "EC1N 7TE",
  borough: "Camden",
  uarn: "000123",
  rateable_value: 12250,
  findings: [{ headline: "Small Business Rate Relief", annual_value: 4289.54 }],
  totals: { total_annual_savings: 4289.54 },
}));
const businessName = "BEIRUT BBQ LTD";
const webFindings = "- Small Business Rate Relief: £4,290/yr";
const voiceFindings = "- Small Business Rate Relief: £4,290 per year";

vi.mock("@/lib/llm", () => ({
  chat: vi.fn(async () => "Dear Business Rates Team,\n[Your name]"),
  streamChatResponse: vi.fn(() => new Response('data: {"t":"Dear council"}\n\ndata: [DONE]\n\n')),
}));
vi.mock("@/lib/bizProfile", () => ({
  bizProfile: vi.fn(async () => ({ step: "analysis", property, council: null })),
}));
vi.mock("@/lib/db", () => ({ boroughContact: vi.fn(), logLookup: vi.fn() }));
vi.mock("@/lib/sms", () => ({
  normalizePhone: vi.fn((phone: string) => phone),
  sendSms: vi.fn(async () => ({ ok: true })),
}));

afterEach(() => vi.unstubAllEnvs());

describe("buildClaimLetterPrompt", () => {
  it("names the occupier's business without claiming ownership of the premises", () => {
    const prompt = buildClaimLetterPrompt(property, businessName, webFindings);
    expect(prompt).toContain(`Business name: "${businessName}"`);
    expect(prompt).toContain("Use the business name in the email.");
    expect(prompt).toContain("UARN: 000123");
    expect(prompt).toContain("Rateable value: £12,250");
    expect(prompt).toContain(webFindings);
    expect(prompt).toContain("Do not state or imply that the writer owns, rents or leases the premises.");
  });

  it("does not invent an empty business name", () => {
    const prompt = buildClaimLetterPrompt(property, "", webFindings);
    expect(prompt).not.toContain("Business name:");
    expect(prompt).toContain("Do not invent a business name.");
  });

  it("keeps a name with quotes and newlines on one quoted line", () => {
    const prompt = buildClaimLetterPrompt(property, 'BEIRUT\r\n"BBQ"\u2028LTD', webFindings);
    expect(prompt.split("\n").filter((line) => line.startsWith("Business name:"))).toEqual([
      `Business name: "${businessName}"`,
    ]);
  });
});

describe("letter routes", () => {
  it("streams a web letter with the shared prompt and web format", async () => {
    const response = await webLetter(new NextRequest("https://stella.example.com/api/letter", {
      method: "POST",
      body: JSON.stringify({ business: { ...property, biz_name: businessName } }),
    }));
    expect(await response.text()).toContain("Dear council");
    const prompt = vi.mocked(streamChatResponse).mock.calls[0][0];
    expect(prompt).toContain(buildClaimLetterPrompt(property, businessName, webFindings));
    expect(prompt).toContain("Write a professional email under 120 words. End with [Your name].");
  });

  it("uses the caller's business name and the voice format for the SMS letter", async () => {
    vi.stubEnv("VOICE_TOOL_SECRET", "test-secret");
    const response = await voiceLetter(new NextRequest("https://stella.example.com/api/voice-letter", {
      method: "POST",
      headers: { "x-tool-secret": "test-secret" },
      body: JSON.stringify({ business_name: businessName, postcode: property.postcode, to_phone: "+447700900123" }),
    }));
    expect(await response.json()).toMatchObject({ sent: true });
    expect(sendSms).toHaveBeenCalledWith("+447700900123", expect.stringMatching(/^Rateback: /));
    const prompt = vi.mocked(chat).mock.calls[0][0];
    expect(prompt).toContain(buildClaimLetterPrompt(property, businessName, voiceFindings));
    expect(prompt).toContain("UNDER 110 WORDS");
    expect(prompt).toContain("Plain text only. No markdown, no subject line.");
    expect(prompt).toContain('Start directly with "Dear Business Rates Team," and end with "[Your name]".');
  });
});

describe("draftClaimLetter", () => {
  it("keeps the engine figures and the business identity", () => {
    const letter = draftClaimLetter({
      biz_name: "BEIRUT BBQ LTD",
      address: "GND F 49, LEATHER LANE, LONDON",
      postcode: "EC1N 7TE",
      uarn: "000123",
      borough: "Camden",
      rateable_value: 12250,
      findings: [{ headline: "Small Business Rate Relief — 100% off", annual_value: 4289.54 }],
    });
    expect(letter).toContain("BEIRUT BBQ LTD");
    expect(letter).toContain("EC1N 7TE");
    expect(letter).toContain("UARN 000123");
    expect(letter).toContain("£12,250");
    expect(letter).toContain("£4,290/yr");
    expect(letter).toContain("[Your name]");
    expect(letter.toLowerCase()).not.toContain("guaranteed");
  });
});

describe("letterStream", () => {
  it("replaces a model error with the draft", async () => {
    const error = "openai endpoint http 403";
    const event = `data: ${JSON.stringify({ error })}\n\n`;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const upstream = new Response(`${event}${event}data: [DONE]\n\n`);
      const text = await letterStream(upstream, "Dear council").text();
      expect(text).toContain("Dear council");
      expect(text).not.toContain(error);
      expect(text).toContain("data: [DONE]");
      expect(log).toHaveBeenCalledExactlyOnceWith("[letter] model failed:", error);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps model text when the model writes", async () => {
    const upstream = new Response("data: {\"t\":\"Hello\"}\n\ndata: {\"t\":\" council\"}\n\ndata: [DONE]\n\n");
    const res = letterStream(upstream, "fallback");
    const text = await res.text();
    expect(text).toContain("Hello");
    expect(text).toContain(" council");
    expect(text).not.toContain("fallback");
  });
});
