import { bizProfile } from "./bizProfile";
import { boroughContact, logLookup } from "./db";
import type { BusinessResult } from "./lookup";

const POSTCODE_RE = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;
const SPOKEN_POSTCODE_RE = /\b([A-Z](?:\s*[A-Z])?\s*\d(?:\s*[A-Z\d])?\s*\d\s*[A-Z]\s*[A-Z])\b/i;

export function parseSpokenQuery(text: string): { name: string; postcode: string } {
  const raw = text.trim();
  const match = raw.match(POSTCODE_RE) ?? raw.match(SPOKEN_POSTCODE_RE);
  const compact = match ? match[1].toUpperCase().replace(/\s+/g, "") : "";
  const postcode = compact ? `${compact.slice(0, -3)} ${compact.slice(-3)}` : "";
  const withoutPostcode = match
    ? `${raw.slice(0, match.index)} ${raw.slice((match.index ?? 0) + match[0].length)}`
    : raw;
  const name = withoutPostcode
    .replace(/\b((?:the\s+)?postcode(?:\s+is)?|please|stella|my business is|business name is)\b/gi, " ")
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

export async function answerSpokenQuery(text: string): Promise<{ found: boolean; needs_more?: true; spoken_summary: string }> {
  const { name, postcode } = parseSpokenQuery(text);
  if (!name || !postcode) {
    return {
      found: false,
      needs_more: true,
      spoken_summary: name
        ? "Thanks. What's the postcode of the business? That makes sure I find the right property."
        : "Thanks. And what's the name of the business?",
    };
  }

  let biz: BusinessResult | undefined;
  let council: { phone?: string | null } | null = null;
  const profile = await bizProfile({ name, postcode });
  if (profile.step === "analysis") {
    biz = profile.property;
    council = profile.council;
  } else if (profile.step === "pick_property") {
    biz = bestProperty(profile.properties);
    if (biz) council = await boroughContact((biz.borough ?? "").toLowerCase());
  }

  if (!biz) {
    await logLookup({ channel: "web", query: name, postcode });
    return {
      found: false,
      spoken_summary:
        `I couldn't find a business rates record for ${name}. ` +
        `Try the registered company name and the premises postcode.`,
    };
  }

  await logLookup({ channel: "web", query: name, postcode: biz.postcode, uarn: biz.uarn, result: biz });
  return { found: true, spoken_summary: spokenSummary(biz, council) };
}
