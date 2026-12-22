import { clampArr, clampStr } from "./sanitize";

export function buildClaimLetterPrompt(
  business: { address?: unknown; uarn?: unknown; borough?: unknown; rateable_value?: unknown },
  businessName: unknown,
  findingLines: string,
): string {
  const name = clampStr(businessName, 120).replace(/[\r\n\u2028\u2029]+/g, " ").replace(/"/g, "").trim();
  const rv = Math.round(Number(business.rateable_value ?? 0)).toLocaleString("en-GB");
  return [
    "The email is written by the person who runs the business and asks their council for business rates relief.",
    "Do not state or imply that the writer owns, rents or leases the premises.",
    "Do not state any fact about the business that is not listed. Reproduce every figure exactly and include the UARN.",
    "Ask the council to confirm eligibility because the council decides.",
    name ? `Use the business name in the email.\nBusiness name: "${name}"` : "Do not invent a business name.",
    `Premises address: ${clampStr(business.address, 200)}. UARN: ${clampStr(business.uarn, 40)}. Borough: ${clampStr(business.borough, 80)}.`,
    `Rateable value: £${rv}.`,
    `Relief being claimed:\n${findingLines}`,
  ].join("\n");
}

/** Council letter from engine figures. Used when the prose model is unavailable. */
export function draftClaimLetter(business: Record<string, unknown>): string {
  const findings = clampArr<{ headline?: unknown; annual_value?: unknown }>(business.findings, 12)
    .filter((f) => Number(f.annual_value))
    .map(
      (f) =>
        `- ${clampStr(f.headline, 120)}: £${Math.round(Number(f.annual_value) || 0).toLocaleString("en-GB")}/yr`,
    );
  const trading = clampStr(business.biz_name, 120);
  const address = clampStr(business.address, 200) || "the premises";
  const postcode = clampStr(business.postcode, 16);
  const uarn = clampStr(business.uarn, 40);
  const borough = clampStr(business.borough, 80) || "the council";
  const rv = Math.round(Number(business.rateable_value ?? 0) || 0);
  const where = [address, postcode].filter(Boolean).join(", ");
  const owner = trading ? `the owner of ${trading}` : "the owner of the business";

  return [
    `To: ${borough} Council — Business Rates Team`,
    `Re: Small Business Rate Relief — ${where}${uarn ? ` (UARN ${uarn})` : ""}`,
    ``,
    `Dear Business Rates Team,`,
    ``,
    `I am writing as ${owner} at ${where} to apply for business rates relief.` +
      ` The rateable value is £${rv.toLocaleString("en-GB")}${uarn ? `, and the UARN is ${uarn}` : ""}.`,
    ``,
    `From public valuation data, I ask you to confirm whether the following applies, and to backdate it where the rules allow:`,
    findings.join("\n") || "- Small Business Rate Relief",
    ``,
    `I understand the council makes the eligibility decision. These amounts are estimates and must be confirmed by you. Please tell me what evidence you need.`,
    ``,
    `Yours faithfully,`,
    `[Your name]`,
  ].join("\n");
}

/** Pass model text through. If the model returns nothing, emit the draft instead. */
export function letterStream(upstream: Response, fallback: string): Response {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      let text = "";
      let loggedError = false;
      const reader = upstream.body?.getReader();
      let buf = "";
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop() ?? "";
          for (const part of parts) {
            const line = part.trim();
            const m = line.match(/^data: (.*)$/s);
            if (!m || m[1] === "[DONE]") continue;
            try {
              const obj = JSON.parse(m[1]) as { t?: string; error?: unknown };
              if (typeof obj.error === "string") {
                if (!loggedError) {
                  console.error("[letter] model failed:", obj.error);
                  loggedError = true;
                }
                continue;
              }
              if (obj.t) {
                text += obj.t;
                send({ t: obj.t });
              }
            } catch {
              /* ignore a malformed model event */
            }
          }
        }
      }
      if (!text.trim()) send({ t: fallback });
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
