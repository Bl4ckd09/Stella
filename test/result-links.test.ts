import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parse } from "csv-parse/sync";
import { expect, it } from "vitest";
import contacts from "../src/lib/borough_contacts.json";
import { matchGrants } from "../src/lib/engines/grants";
import { assess } from "../src/lib/engines/relief";
import grantFixtures from "./fixtures/grant_fixtures.json";
import reliefFixtures from "./fixtures/relief_fixtures.json";

it("keeps known dead addresses out of results and borough contacts", () => {
  const dead = [
    "londongrowthub.co.uk",
    "elbp.co.uk",
    "businessclimatesupport.co.uk",
    "cityoflondon.gov.uk/business/business-rates",
    "redbridge.gov.uk/business-rates/business-rates-relief",
    "hillingdon.gov.uk/article/1965",
  ];
  const seed = parse<{ apply_url: string }>(
    gunzipSync(readFileSync(new URL("../data/seed/borough_contacts.csv.gz", import.meta.url))),
    { columns: true },
  );
  const links = [
    ...grantFixtures.flatMap(({ input }) => matchGrants(input).flatMap(({ url, action }) => [url, action])),
    ...reliefFixtures.flatMap(({ rv, borough, sector }) =>
      assess({ name: "Test", rateable_value: rv, borough, sector }).flatMap(({ source, action }) => [source, action]),
    ),
    ...Object.values(contacts).map(({ apply_url }) => apply_url),
    ...seed.map(({ apply_url }) => apply_url),
  ];
  expect(links.filter((link) => dead.some((address) => link.toLowerCase().includes(address)))).toEqual([]);
});
