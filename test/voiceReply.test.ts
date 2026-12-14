import { describe, expect, it } from "vitest";
import { parseSpokenQuery } from "../src/lib/voiceReply";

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
});
