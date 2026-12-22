import { describe, expect, it } from "vitest";
import { ageFromCreation } from "../src/lib/bizProfile";

describe("ageFromCreation", () => {
  it.each(["23/08/2023", "2023-08-23"])("uses the creation year from %s", (created) => {
    expect(ageFromCreation(created)).toBe(new Date().getFullYear() - 2023);
  });

  it.each([null, "", "garbage", "2023", "2023-08-23\n", "31/02/2023", "2023-13-01"])(
    "rejects invalid creation date %j",
    (created) => {
      expect(ageFromCreation(created)).toBeNull();
    },
  );

  it("rejects a future creation year in either format", () => {
    const nextYear = new Date().getFullYear() + 1;
    expect(ageFromCreation(`01/01/${nextYear}`)).toBeNull();
    expect(ageFromCreation(`${nextYear}-01-01`)).toBeNull();
  });
});
