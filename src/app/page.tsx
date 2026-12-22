"use client";

import { useState } from "react";

const gbp = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;

interface Finding {
  headline: string;
  annual_value: number;
  backdated_value: number;
  confidence: string;
  action: string;
  explanation: string;
  source: string;
}
interface Property {
  uarn: string;
  name: string;
  address: string;
  postcode: string;
  borough: string;
  sector: string;
  rateable_value: number;
  findings: Finding[];
  totals: { total_annual_savings: number; total_backdated: number; highest_confidence: string };
}
interface Grant {
  name: string;
  funder: string;
  value: string;
  eligibility: string;
  match_reasons: string[];
  blockers: string[];
  action: string;
  url: string;
  deadline: string;
}
interface Analysis {
  step: "analysis";
  property: Property;
  biz_name: string;
  ch_verification: string;
  ch_note: string;
  grants: Grant[];
  council: { apply_url?: string; email?: string; phone?: string } | null;
}
interface PickProperty {
  step: "pick_property";
  properties: Property[];
  reason: string;
}

export default function Home() {
  const [name, setName] = useState("");
  const [postcode, setPostcode] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [picker, setPicker] = useState<PickProperty | null>(null);
  const [letter, setLetter] = useState<string>("");
  const [letterLoading, setLetterLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  async function lookup(name: string, postcode: string, uarn?: string) {
    setLoading(true);
    setError(null);
    setAnalysis(null);
    setPicker(null);
    setLetter("");
    try {
      const res = await fetch("/api/biz-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, postcode, uarn }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Something went wrong");
      } else if (data.step === "pick_property") {
        setPicker(data);
      } else {
        setAnalysis(data);
      }
    } catch {
      setError("Network error — please try again");
    } finally {
      setLoading(false);
    }
  }

  function tryExample() {
    const name = "Souls Food UK Limited";
    const postcode = "E17 7JR";
    setName(name);
    setPostcode(postcode);
    void lookup(name, postcode);
  }

  async function generateLetter() {
    if (!analysis) return;
    setLetterLoading(true);
    setLetter("");
    setError(null);
    let wrote = false;
    try {
      const res = await fetch("/api/letter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ business: { ...analysis.property, biz_name: analysis.biz_name } }),
      });
      if (!res.ok) {
        setError("Could not write the claim letter. Please try again.");
        return;
      }
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const m = line.match(/^data: (.*)$/s);
          if (!m) continue;
          if (m[1] === "[DONE]") continue;
          try {
            const obj = JSON.parse(m[1]);
            if (obj.t) {
              wrote = true;
              setLetter((prev) => prev + obj.t);
            } else if (obj.error) {
              setError("Could not write the claim letter. Please try again.");
            }
          } catch {
            /* ignore */
          }
        }
      }
      if (!wrote) setError("Could not write the claim letter. Please try again.");
    } catch {
      setError("Network error — please try again");
    } finally {
      setLetterLoading(false);
    }
  }

  const p = analysis?.property;

  return (
    <div className="wrap">
      <div className="hero">
        <h1>Rateback</h1>
        <p>
          <span className="big">£317m</span> in Small Business Rate Relief goes unclaimed in London every year.
          Enter your business to see what you can claim.
        </p>
      </div>

      <form className="card" onSubmit={(e) => {
        e.preventDefault();
        if (!loading && name && postcode) void lookup(name, postcode);
      }}>
        <div className="form-row">
          <div className="grow">
            <label htmlFor="business-name">Business name</label>
            <input
              id="business-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. The Daily Grind Coffee"
            />
          </div>
          <div style={{ flex: "0 1 180px" }}>
            <label htmlFor="business-postcode">Postcode</label>
            <input
              id="business-postcode"
              value={postcode}
              onChange={(e) => setPostcode(e.target.value)}
              placeholder="EC1N 7TE"
            />
          </div>
        </div>
        <div className="lookup-actions">
          <button type="submit" className="primary" disabled={loading || !name || !postcode}>
            {loading ? "Checking…" : "Check what I can claim"}
          </button>
          <button type="button" className="ghost" onClick={tryExample} disabled={loading}>
            Try an example
          </button>
        </div>
        <p className="sub example-note">The example is a real London business from public records.</p>
        {error && <p className="error" style={{ marginTop: 12 }}>{error}</p>}
      </form>

      {picker && (
        <div className="card">
          <p>{picker.reason}</p>
          {picker.properties.map((pr) => (
            <div className="picker-item" key={pr.uarn}>
              <div>
                <div className="addr">{pr.address}</div>
                <div className="sub">
                  RV {gbp(pr.rateable_value)} · {pr.sector} · saves {gbp(pr.totals.total_annual_savings)}/yr
                </div>
              </div>
              <button className="ghost" onClick={() => lookup(name, postcode, pr.uarn)}>This is mine</button>
            </div>
          ))}
        </div>
      )}

      {analysis && p && (
        <>
          <div className="card">
            <div className="sub">{analysis.ch_note}</div>
            <div className="headline-figure">{gbp(p.totals.total_annual_savings)}/yr</div>
            <div className="sub">
              potential saving · backdated estimate {gbp(p.totals.total_backdated)} · {p.address}, {p.postcode} ({p.borough})
            </div>

            {p.findings.map((f, i) => (
              <div className="finding" key={i}>
                <div className="h">
                  {f.headline} {f.annual_value > 0 && <span className="v">· {gbp(f.annual_value)}/yr</span>}
                </div>
                <div className="ex">{f.explanation}</div>
                <div className="ex"><strong>Action:</strong> {f.action} · <a href={f.source} target="_blank" rel="noreferrer">source</a></div>
              </div>
            ))}

            {analysis.council && (
              <div className="sub" style={{ marginTop: 14 }}>
                Your council:{" "}
                {analysis.council.apply_url && <a href={analysis.council.apply_url} target="_blank" rel="noreferrer">apply online</a>}
                {analysis.council.phone && <> · {analysis.council.phone}</>}
                {analysis.council.email && <> · {analysis.council.email}</>}
              </div>
            )}

            <div style={{ marginTop: 16 }}>
              <button className="primary" onClick={generateLetter} disabled={letterLoading}>
                {letterLoading ? "Writing…" : "Generate claim letter"}
              </button>
            </div>
            {letter && (
              <>
                <pre className="letter" style={{ marginTop: 14 }}>{letter}</pre>
                {!letterLoading && (
                  <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      className="primary"
                      onClick={() => {
                        const subject = `Small Business Rate Relief claim — UARN ${p?.uarn ?? ""}`;
                        const url =
                          `https://mail.google.com/mail/?view=cm&fs=1` +
                          `&to=${encodeURIComponent(analysis.council?.email ?? "")}` +
                          `&su=${encodeURIComponent(subject)}` +
                          `&body=${encodeURIComponent(letter)}`;
                        window.open(url, "_blank", "noopener,noreferrer");
                      }}
                    >
                      Send via Gmail
                    </button>
                    <button
                      className="ghost"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(letter);
                          setCopied(true);
                          setTimeout(() => setCopied(false), 2000);
                        } catch {
                          /* clipboard unavailable */
                        }
                      }}
                    >
                      {copied ? "Copied ✓" : "Copy"}
                    </button>
                  </div>
                )}
                {analysis.council?.email && (
                  <div className="sub" style={{ marginTop: 8 }}>
                    Opens a Gmail compose window addressed to {analysis.council.email}. Review, add your name, and send — it goes from your own Gmail.
                  </div>
                )}
              </>
            )}
          </div>

          {analysis.grants.length > 0 && (
            <div className="card">
              <h3 style={{ marginTop: 0 }}>Grants you may qualify for</h3>
              {analysis.grants.map((g, i) => (
                <div className="grant" key={i}>
                  <div className="name">
                    {g.name} <span className={`pill ${g.eligibility}`}>{g.eligibility}</span>
                  </div>
                  <div className="meta">{g.funder} · {g.value} · {g.deadline}</div>
                  <ul>{g.match_reasons.map((r, j) => <li key={j}>{r}</li>)}</ul>
                  <div className="meta"><a href={g.url} target="_blank" rel="noreferrer">{g.action}</a></div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <section className="card guide">
        <h2>How it works</h2>
        <ol>
          <li><strong>Enter your business.</strong> Type the business name and postcode, or press Start a call and say them.</li>
          <li><strong>See what you could save.</strong> You get a yearly figure, a backdated estimate and any grants that may fit.</li>
          <li><strong>Send the letter.</strong> Generate a claim letter, check it, add your name and send it to your council.</li>
        </ol>
      </section>

      <section className="card guide">
        <h2>Who qualifies</h2>
        <ul>
          <li>Rateable value of £12,000 or less: usually 100% off your business rates.</li>
          <li>Between £12,001 and £14,999: a smaller discount that shrinks as the value rises.</li>
          <li>£15,000 or more: no small business rate relief.</li>
          <li>You usually need to use only one property. Some businesses with more still qualify.</li>
          <li>Rateback can&apos;t see your bill. Check whether you already get the relief before you apply.</li>
        </ul>
        <h3>Where the numbers come from</h3>
        <p>
          Rateable values come from the Valuation Office Agency. Company details come from Companies House. Fixed 2026/27 rules from GOV.UK work out every rate relief figure. AI only writes the letter.{" "}
          <a href="https://www.gov.uk/apply-for-business-rate-relief/small-business-rate-relief" target="_blank" rel="noreferrer">Read the GOV.UK rules</a>
        </p>
      </section>
    </div>
  );
}
