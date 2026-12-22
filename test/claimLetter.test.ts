import { describe, expect, it, vi } from "vitest";
import { draftClaimLetter, letterStream } from "../src/lib/claimLetter";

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
