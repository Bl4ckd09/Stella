import { beforeEach, describe, expect, it, vi } from "vitest";
import { bizProfile } from "../src/lib/bizProfile";
import { boroughContact, logLookup } from "../src/lib/db";
import { run, runByName } from "../src/lib/lookup";
import { answerSpokenQuery, parseSpokenQuery } from "../src/lib/voiceReply";

vi.mock("../src/lib/bizProfile", () => ({ bizProfile: vi.fn() }));
vi.mock("../src/lib/db", () => ({ boroughContact: vi.fn(), logLookup: vi.fn() }));
vi.mock("../src/lib/lookup", () => ({
  isPostcode: vi.fn(),
  run: vi.fn(),
  runByName: vi.fn().mockResolvedValue({ businesses: [] }),
}));

describe("parseSpokenQuery", () => {
  it("splits a spoken business and postcode", () => {
    expect(parseSpokenQuery("Beirut BBQ at EC1N 7TE")).toEqual({
      name: "Beirut BBQ",
      postcode: "EC1N 7TE",
    });
  });

  it("keeps a name when no postcode is spoken", () => {
    expect(parseSpokenQuery("Beirut BBQ Limited")).toEqual({
      name: "Beirut BBQ Limited",
      postcode: "",
    });
  });

  it.each([
    ["My business is The Daily Grind Coffee, postcode E C 1 N 7 T E", "The Daily Grind Coffee", "EC1N 7TE"],
    ["The Daily Grind Coffee EC1 N7TE", "The Daily Grind Coffee", "EC1N 7TE"],
    ["The Daily Grind Coffee, the postcode is e c 1 n 7 t e", "The Daily Grind Coffee", "EC1N 7TE"],
    ["Studio 5 E1 6AN", "Studio 5", "E1 6AN"],
    ["Cafe B, S W 1 9 2 R L", "Cafe B", "SW19 2RL"],
    ["EC1N7TE", "", "EC1N 7TE"],
  ])("parses %s", (text, name, postcode) => {
    expect(parseSpokenQuery(text)).toEqual({ name, postcode });
  });
});

describe("answerSpokenQuery", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["The Daily Grind Coffee", "Thanks. What's the postcode of the business? That makes sure I find the right property."],
    ["the postcode is E C 1 N 7 T E", "Thanks. And what's the name of the business?"],
  ])("asks for the missing detail without a lookup for %s", async (text, spoken_summary) => {
    expect(await answerSpokenQuery(text)).toEqual({ found: false, needs_more: true, spoken_summary });
    expect(bizProfile).not.toHaveBeenCalled();
    expect(runByName).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(boroughContact).not.toHaveBeenCalled();
    expect(logLookup).not.toHaveBeenCalled();
  });

  it.each([
    "The Daily Grind Coffee EC1N 7TE",
    "My business is The Daily Grind Coffee, postcode E C 1 N 7 T E",
    "EC1N 7TE The Daily Grind Coffee",
  ])("looks up both details in %s", async (text) => {
    vi.mocked(bizProfile).mockResolvedValueOnce({ step: "error", status: 404, error: "Property not found" });
    const query = { name: "The Daily Grind Coffee", postcode: "EC1N 7TE" };
    const reply = await answerSpokenQuery(text);
    expect(bizProfile).toHaveBeenCalledExactlyOnceWith(query);
    expect(logLookup).toHaveBeenCalledExactlyOnceWith({ channel: "web", query: query.name, postcode: query.postcode });
    expect(reply.found).toBe(false);
    expect(reply.needs_more).toBeUndefined();
  });
});
