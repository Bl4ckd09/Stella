import { bizProfile } from "./bizProfile";
import { boroughContact, logLookup } from "./db";
import { isPostcode, run, runByName, type BusinessResult } from "./lookup";

const POSTCODE_RE = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;

export function parseSpokenQuery(text: string): { name: string; postcode: string } {
  const raw = text.trim();
  const match = raw.match(POSTCODE_RE);
  const postcode = match ? match[1].toUpperCase().replace(/\s+/, " ") : "";
  const withoutPostcode = match
    ? `${raw.slice(0, match.index)} ${raw.slice((match.index ?? 0) + match[0].length)}`
    : raw;
  const name = withoutPostcode
    .replace(/\b(postcode|please|stella|my business is|business name is)\b/gi, " ")
    .replace(/\b(at|in)\b/gi, " ")
    .replace(/[^a-z0-9&'. -]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { name, postcode };
}

function gbp(n: number): string {
  return `£${Math.round(n).toLocaleString("en-GB")}`;
}

function spokenSummary(
  biz: BusinessResult,
  council: { phone?: string | null } | null,
): string {
  const annual = biz.totals.total_annual_savings;
  const back = biz.totals.total_backdated;
  if (annual <= 0) {
    return (
      `I found a property at ${biz.address}, ${biz.postcode}, in ${biz.borough}. ` +
      `Its rateable value is ${gbp(biz.rateable_value)}. Based on that, it does not currently ` +
      `qualify for Small Business Rate Relief. You can still ask the council to check the valuation.`
    );
  }
  const reliefHeadline = biz.findings.find((f) => f.annual_value > 0)?.headline ?? "Small Business Rate Relief";
  let summary =
    `I found ${biz.address}, ${biz.postcode}, in ${biz.borough}. ` +
    `The rateable value is ${gbp(biz.rateable_value)}. ` +
    `${reliefHeadline} is estimated at ${gbp(annual)} per year. ` +
    `If it has been unclaimed since April 2023, the backdated estimate is ${gbp(back)}. ` +
    `The council decides eligibility, and this relief is not automatic. `;
  if (council?.phone) summary += `The business rates team is on ${council.phone}. `;
  summary += `You can generate the claim letter on this page.`;
  return summary;
}

function bestProperty(properties: BusinessResult[]): BusinessResult | undefined {
  return [...properties].sort(
    (a, b) => b.totals.total_annual_savings - a.totals.total_annual_savings,
  )[0];
}

export async function answerSpokenQuery(text: string): Promise<{ found: boolean; spoken_summary: string }> {
  const { name, postcode } = parseSpokenQuery(text);
  if (!name && !postcode) {
    return {
      found: false,
      spoken_summary: "I didn't catch a business name. Say the business name and postcode again.",
    };
  }

  let biz: BusinessResult | undefined;
  let council: { phone?: string | null } | null = null;
  if (name && postcode) {
    const profile = await bizProfile({ name, postcode });
    if (profile.step === "analysis") {
      biz = profile.property;
      council = profile.council;
    } else if (profile.step === "pick_property") {
      biz = bestProperty(profile.properties);
      if (biz) council = await boroughContact((biz.borough ?? "").toLowerCase());
    }
  } else {
    const result = postcode && isPostcode(postcode) ? await run(postcode) : await runByName(name);
    biz = bestProperty(result.businesses);
    if (biz) council = await boroughContact((biz.borough ?? "").toLowerCase());
  }

  if (!biz) {
    await logLookup({ channel: "web", query: name, postcode });
    const who = name || postcode;
    return {
      found: false,
      spoken_summary:
        `I couldn't find a business rates record for ${who}. ` +
        `Try the registered company name and the premises postcode.`,
    };
  }

  await logLookup({ channel: "web", query: name || biz.name, postcode: biz.postcode, uarn: biz.uarn, result: biz });
  return { found: true, spoken_summary: spokenSummary(biz, council) };
}
