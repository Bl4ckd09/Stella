#!/usr/bin/env python3
"""Link active retail and hospitality companies to one VOA premises.

Code picks an exact house-number and street hit. Jev picks among the rest.
Stdlib only. Does not touch src/ or the database.
"""

import argparse
import csv
import gzip
import json
import os
import random
import re
import sys
import tempfile
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CH_PATH = ROOT / "data" / "seed" / "companies_house.csv.gz"
VOA_GZ = ROOT / "data" / "seed" / "voa_properties.csv.gz"
VOA_CSV = ROOT / "data" / "voa_london_index.csv"
OUT_PATH = ROOT / "data" / "ch_voa_links.csv"
API_URL = "https://api.typesafe.ai/v1/systemone"
# ponytail: $0.042 / 1M input tokens. Output tokens are free on this API.
USD_PER_INPUT_TOKEN = 0.042 / 1_000_000
CAP = 60
WORKERS = 8
SEED = 7
TIMEOUT = 10

SIC_PREFIXES = ("47", "55", "56", "9602", "9604")
SUFFIXES = {
    "ROAD", "STREET", "LANE", "AVENUE", "WAY", "CLOSE", "DRIVE", "PLACE",
    "GARDENS", "GROVE", "CRESCENT", "SQUARE", "TERRACE", "COURT", "MEWS",
    "WALK", "ROW", "PARADE", "RISE", "BROADWAY", "CIRCUS", "YARD", "WHARF",
    "QUAY", "APPROACH", "ARCADE", "EMBANKMENT", "HIGHWAY", "ESPLANADE",
}
AFTER = {"NORTH", "SOUTH", "EAST", "WEST"}
STOP = {
    "HOUSE", "BUILDING", "BUILDINGS", "CENTRE", "CENTER", "CLUB", "HOTEL",
    "TOWER", "HALL", "CHAMBERS", "BLOCK", "POINT", "FLAT", "UNIT", "SUITE",
    "ROOM", "APARTMENT", "APT", "FLOOR", "OFFICE", "OFFICES", "SHOP",
    "SHOPS", "REAR", "THE", "AND", "LTD", "LIMITED", "OF", "ANNEXE", "ANNEX",
    "WING", "BASEMENT",
}
NUM_RE = re.compile(r"\d+[A-Z]?(?:-\d+[A-Z]?)?")
NUM_NORM_RE = re.compile(r"0*(\d+)([A-Z]?)(?:-0*(\d+)([A-Z]?))?")

NONE_TEXT = (
    "None of these is the company's trading premises, for example the address "
    "is a registered office, accountant or home."
)
TRADING_TEXT = (
    "Does the company trade from a property at this postcode, rather than "
    "only using it as a registered office?"
)
PREMISES_TEXT = (
    "Which property in `candidates` is the trading premises of `company`? "
    "Pick none if the company does not trade from any of them."
)

FIELDS = [
    "company_number", "name", "postcode", "n_candidates", "method",
    "uarn", "choice_p", "trading_here_p", "error",
]


def norm_postcode(pc):
    """Upper case, one space before the inward code."""
    compact = "".join((pc or "").upper().split())
    if len(compact) < 5:
        return compact
    return compact[:-3] + " " + compact[-3:]


def norm_num(token):
    match = NUM_NORM_RE.fullmatch(token)
    if not match:
        return token
    left = str(int(match.group(1))) + match.group(2)
    if match.group(3) is None:
        return left
    right = str(int(match.group(3))) + (match.group(4) or "")
    return left + "-" + right


def tokenize(text):
    text = (text or "").upper().replace("&", " AND ")
    text = re.sub(r"(?<=\d)-(?=\d)", "§", text)
    text = re.sub(r"[^A-Z0-9§]+", " ", text)
    return [tok.replace("§", "-") for tok in text.split() if tok]


def _street_in_part(part, prev):
    toks = tokenize(part)
    found = None
    for index, tok in enumerate(toks):
        if tok not in SUFFIXES:
            continue
        end = index + 1
        extra = []
        if end < len(toks) and toks[end] in AFTER:
            extra = [toks[end]]
        name = []
        number = None
        cursor = index - 1
        while cursor >= 0 and len(name) < 3:
            word = toks[cursor]
            if NUM_RE.fullmatch(word):
                number = norm_num(word)
                break
            if word in STOP or word in SUFFIXES:
                break
            name.append(word)
            cursor -= 1
        name.reverse()
        if not name:
            continue
        if number is None and prev:
            previous = tokenize(prev)
            if previous and NUM_RE.fullmatch(previous[-1]):
                number = norm_num(previous[-1])
        found = (number, " ".join(name + [tok] + extra))
    return found


def parse_address(address):
    """Return (house_number, street) from a CH or VOA address."""
    parts = [part.strip() for part in (address or "").upper().split(",") if part.strip()]
    best = None
    for index, part in enumerate(parts):
        found = _street_in_part(part, parts[index - 1] if index else None)
        if not found:
            continue
        number, street = found
        if best is None or number:
            best = (number, street)
    return best if best else (None, None)


def sic_hit(sic1, sic2):
    for raw in (sic1, sic2):
        code = (raw or "").strip().split(" ", 1)[0]
        if code and any(code.startswith(prefix) for prefix in SIC_PREFIXES):
            return True
    return False


def keep_company(row):
    return row.get("status", "").strip().lower() == "active" and sic_hit(
        row.get("sic1", ""), row.get("sic2", "")
    )


def starts_with_house(address, number):
    if not number:
        return False
    toks = tokenize(address)
    return bool(toks) and bool(NUM_RE.fullmatch(toks[0])) and norm_num(toks[0]) == number


def cap_candidates(rows, number):
    ranked = sorted(
        enumerate(rows),
        key=lambda item: (
            0 if starts_with_house(item[1]["address"], number) else 1,
            item[0],
        ),
    )
    return [row for _, row in ranked[:CAP]]


def exact_hit(candidates, number, street):
    if not number or not street:
        return None
    hits = [
        row for row in candidates
        if row.get("_hn") == number and row.get("_st") == street
    ]
    if len(hits) == 1:
        return hits[0]
    return None


def rv_text(raw):
    text = (raw or "").strip()
    if text.endswith(".0"):
        return text[:-2]
    return text


def candidate_line(row):
    return " | ".join([
        row.get("address", ""),
        row.get("desc_text", ""),
        row.get("sector", ""),
        rv_text(row.get("rateable_value", "")),
    ])


def sic_text(company):
    parts = [company.get("sic1", "").strip(), company.get("sic2", "").strip()]
    return " | ".join(part for part in parts if part)


def build_request(company, candidates, mask_address=False):
    cand_map = {}
    criteria = {}
    for index, row in enumerate(candidates):
        key = f"c{index}"
        cand_map[key] = candidate_line(row)
        criteria[key] = f"The premises described by `candidates.{key}`."
    criteria["none"] = NONE_TEXT
    return {
        "model": "jev-latest",
        "state": {
            "company": {
                "name": company.get("name", ""),
                "sic": sic_text(company),
                "address": "" if mask_address else company.get("address", ""),
            },
            "candidates": cand_map,
        },
        "questions": {
            "premises": {
                "type": "choice",
                "instructions": PREMISES_TEXT,
                "criteria": criteria,
            },
            "trading_here": {
                "type": "noul",
                "instructions": TRADING_TEXT,
            },
        },
    }


def estimate_tokens(payload):
    # ponytail: char/4 times 2. Last run mean was about 1,880
    # (23,819,927 input tokens over 12,659 calls). char/4 was about half.
    # Real calls still settle on usage.input_tokens.
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    return max(1, ((len(raw) + 3) // 4) * 2)


def open_csv(path):
    if str(path).endswith(".gz"):
        return gzip.open(path, "rt", newline="", encoding="utf-8")
    return open(path, newline="", encoding="utf-8")


def voa_path():
    if VOA_GZ.exists():
        return VOA_GZ
    return VOA_CSV


def load_tables():
    by_pc = {}
    with open_csv(voa_path()) as handle:
        for row in csv.DictReader(handle):
            pc = norm_postcode(row.get("postcode", ""))
            if not pc:
                continue
            number, street = parse_address(row.get("address", ""))
            row["_hn"] = number
            row["_st"] = street
            by_pc.setdefault(pc, []).append(row)
    companies = []
    with open_csv(CH_PATH) as handle:
        for row in csv.DictReader(handle):
            if keep_company(row):
                companies.append(row)
    return companies, by_pc


def prepare(companies, by_pc):
    """Filtered companies that have at least one VOA row at the postcode."""
    jobs = []
    filtered = len(companies)
    for company in companies:
        pc = norm_postcode(company.get("postcode", ""))
        rows = by_pc.get(pc)
        if not rows:
            continue
        number, street = parse_address(company.get("address", ""))
        candidates = cap_candidates(rows, number)
        jobs.append({
            "company": company,
            "postcode": pc,
            "candidates": candidates,
            "exact": exact_hit(candidates, number, street),
        })
    return filtered, jobs


def select_jobs(jobs, pilot, limit):
    chosen = jobs
    if pilot is not None:
        rng = random.Random(SEED)
        chosen = rng.sample(chosen, min(pilot, len(chosen)))
    if limit is not None:
        chosen = chosen[:limit]
    return chosen


def fmt_p(value):
    if value is None or value == "":
        return ""
    return f"{float(value):.6f}".rstrip("0").rstrip(".")


def call_once(payload, api_key):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        API_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": "Bearer " + api_key,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        return json.loads(resp.read().decode("utf-8"))


def call_jev(payload, api_key):
    """POST once. Retry once on timeout, transport error, 429, or 5xx."""
    err = "error"
    for _ in range(2):
        try:
            return call_once(payload, api_key), None
        except urllib.error.HTTPError as exc:
            exc.read()
            err = f"http_{exc.code}"
            if not (exc.code == 429 or exc.code >= 500):
                return None, err
        except (TimeoutError, urllib.error.URLError, json.JSONDecodeError, OSError) as exc:
            err = type(exc).__name__
    return None, err


def read_choice(resp, candidates):
    answers = resp.get("answers") or {}
    premises = answers.get("premises") or {}
    trading = answers.get("trading_here") or {}
    choice = premises.get("choice")
    probs = premises.get("probabilities") or {}
    if not choice:
        return None
    uarn = ""
    if choice != "none":
        if not choice.startswith("c") or not choice[1:].isdigit():
            return None
        index = int(choice[1:])
        if index >= len(candidates):
            return None
        uarn = candidates[index].get("uarn", "")
    tokens = (resp.get("usage") or {}).get("input_tokens")
    return {
        "uarn": uarn,
        "choice_p": fmt_p(probs.get(choice)),
        "trading_here_p": fmt_p(trading.get("noul")),
        "choice": choice,
        "input_tokens": tokens,
    }


def blank_row(company, postcode, n_candidates, method="", uarn="", error=""):
    return {
        "company_number": company.get("company_number", ""),
        "name": company.get("name", ""),
        "postcode": postcode,
        "n_candidates": n_candidates,
        "method": method,
        "uarn": uarn,
        "choice_p": "",
        "trading_here_p": "",
        "error": error,
    }


class Budget:
    def __init__(self, max_usd):
        self.max_usd = max_usd
        self.spent = 0.0
        self.reserved = 0.0
        self.tokens = 0
        self.lock = threading.Lock()

    def try_reserve(self, est_tokens):
        cost = est_tokens * USD_PER_INPUT_TOKEN
        with self.lock:
            if self.spent + self.reserved + cost > self.max_usd:
                return False
            self.reserved += cost
            return True

    def settle(self, est_tokens, actual_tokens):
        est_cost = est_tokens * USD_PER_INPUT_TOKEN
        actual = est_tokens if actual_tokens is None else actual_tokens
        with self.lock:
            self.reserved -= est_cost
            self.spent += actual * USD_PER_INPUT_TOKEN
            self.tokens += actual


def run_jev_jobs(pending, api_key, budget):
    """pending items: dicts with payload. Returns list of (parsed|None, error)."""
    results = [None] * len(pending)

    def work(index, item):
        est = item["est"]
        if not budget.try_reserve(est):
            return index, None, "budget", None
        resp, err = call_jev(item["payload"], api_key)
        parsed = read_choice(resp, item["candidates"]) if resp else None
        actual = parsed.get("input_tokens") if parsed else None
        if resp and actual is None:
            actual = (resp.get("usage") or {}).get("input_tokens")
        if err or parsed is None:
            budget.settle(est, actual if actual is not None else est)
            return index, None, err or "bad_response", actual
        budget.settle(est, actual)
        return index, parsed, "", actual

    workers = min(WORKERS, max(1, len(pending)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [
            pool.submit(work, index, item) for index, item in enumerate(pending)
        ]
        for future in as_completed(futures):
            index, parsed, err, _actual = future.result()
            results[index] = (parsed, err)
    return results


def summarise_counts(rows):
    counts = {"exact": 0, "jev": 0, "none": 0, "linked": 0, "error": 0, "budget": 0}
    for row in rows:
        if row["error"] == "budget":
            counts["budget"] += 1
            continue
        if row["error"]:
            counts["error"] += 1
        if row["method"] == "exact":
            counts["exact"] += 1
        elif row["method"] == "jev":
            counts["jev"] += 1
            if row["uarn"]:
                counts["linked"] += 1
            elif not row["error"]:
                counts["none"] += 1
    return counts


def write_csv(rows):
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    ordered = sorted(rows, key=lambda row: row["company_number"])
    with OUT_PATH.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows(ordered)


def write_rows_atomic(rows, path):
    """Write rows in this order, then replace path."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with tmp.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows(rows)
    os.replace(tmp, path)


def load_link_rows(path):
    if not path.exists():
        raise SystemExit(f"missing {path}")
    with path.open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def budget_jobs(jobs, rows):
    """Jobs whose saved row has error budget."""
    wanted = {
        row["company_number"] for row in rows if row.get("error") == "budget"
    }
    return [
        job for job in jobs
        if job["company"].get("company_number", "") in wanted
    ]


def merge_resume(original, fresh):
    """Keep non-budget rows. Replace budget rows. Original order."""
    by_num = {row["company_number"]: row for row in fresh}
    merged = []
    for row in original:
        if row.get("error") != "budget":
            merged.append(row)
            continue
        merged.append(by_num.get(row["company_number"], row))
    return merged


def print_run(rows, budget):
    counts = summarise_counts(rows)
    print(f"rows {len(rows)}")
    print(f"exact {counts['exact']}")
    print(f"jev {counts['jev']}")
    print(f"linked {counts['linked']}")
    print(f"none {counts['none']}")
    print(f"errors {counts['error']}")
    print(f"budget {counts['budget']}")
    print(f"input_tokens {budget.tokens}")
    print(f"cost_usd {budget.spent:.6f}")
    print(f"wrote {OUT_PATH}")


def print_merged(rows):
    counts = summarise_counts(rows)
    print(f"merged_rows {len(rows)}")
    print(f"merged_exact {counts['exact']}")
    print(f"merged_jev {counts['jev']}")
    print(f"merged_linked {counts['linked']}")
    print(f"merged_none {counts['none']}")
    print(f"merged_errors {counts['error']}")
    print(f"budget_left {counts['budget']}")


def jev_token_estimate(jobs):
    exact = 0
    tokens = 0
    for job in jobs:
        if job["exact"]:
            exact += 1
            continue
        tokens += estimate_tokens(build_request(job["company"], job["candidates"]))
    return exact, tokens


def dry_run(filtered, jobs):
    exact, tokens = jev_token_estimate(jobs)
    jev = len(jobs) - exact
    print(f"filtered {filtered}")
    print(f"with_candidates {len(jobs)}")
    print(f"exact {exact}")
    print(f"jev_needed {jev}")
    print(f"est_input_tokens {tokens}")
    print(f"est_cost_usd {tokens * USD_PER_INPUT_TOKEN:.6f}")


def dry_run_resume(jobs):
    exact, tokens = jev_token_estimate(jobs)
    print(f"to_process {len(jobs)}")
    print(f"exact {exact}")
    print(f"jev_needed {len(jobs) - exact}")
    print(f"est_input_tokens {tokens}")
    print(f"est_cost_usd {tokens * USD_PER_INPUT_TOKEN:.6f}")


def link_jobs(jobs, api_key, max_usd):
    budget = Budget(max_usd)
    pending = []
    pending_at = []
    rows = [None] * len(jobs)
    for index, job in enumerate(jobs):
        company = job["company"]
        n_cand = len(job["candidates"])
        if job["exact"]:
            rows[index] = blank_row(
                company, job["postcode"], n_cand, method="exact",
                uarn=job["exact"].get("uarn", ""),
            )
            continue
        payload = build_request(company, job["candidates"])
        pending.append({
            "payload": payload,
            "candidates": job["candidates"],
            "est": estimate_tokens(payload),
        })
        pending_at.append(index)
        rows[index] = blank_row(company, job["postcode"], n_cand)
    if pending:
        if not api_key:
            raise SystemExit("TYPESAFE_API_KEY is not set")
        answered = run_jev_jobs(pending, api_key, budget)
        for slot, (parsed, err) in zip(pending_at, answered):
            row = rows[slot]
            if parsed:
                row["method"] = "jev"
                row["uarn"] = parsed["uarn"]
                row["choice_p"] = parsed["choice_p"]
                row["trading_here_p"] = parsed["trading_here_p"]
            elif err == "budget":
                row["error"] = "budget"
            else:
                row["method"] = "jev"
                row["error"] = err or "bad_response"
    return rows, budget


def eval_masked(jobs, n, api_key, max_usd):
    silver = [job for job in jobs if job["exact"]]
    rng = random.Random(SEED)
    sample = rng.sample(silver, min(n, len(silver)))
    if not sample:
        raise SystemExit("no exact-match companies to eval")
    if not api_key:
        raise SystemExit("TYPESAFE_API_KEY is not set")
    budget = Budget(max_usd)
    pending = []
    # House-number rows sit first in the normal list. Shuffle so position
    # does not point at the silver UARN once the company address is blank.
    for job in sample:
        candidates = list(job["candidates"])
        rng.shuffle(candidates)
        payload = build_request(job["company"], candidates, mask_address=True)
        pending.append({
            "payload": payload,
            "candidates": candidates,
            "est": estimate_tokens(payload),
            "silver": job["exact"].get("uarn", ""),
            "n": len(candidates),
        })
    answered = run_jev_jobs(pending, api_key, budget)
    correct = 0
    none = 0
    errors = 0
    chance_sum = 0.0
    for item, (parsed, err) in zip(pending, answered):
        chance_sum += 1 / item["n"]
        if not parsed:
            errors += 1
            continue
        if parsed["choice"] == "none":
            none += 1
        if parsed["uarn"] and parsed["uarn"] == item["silver"]:
            correct += 1
    total = len(sample)
    stats = {
        "n": total,
        "correct": correct,
        "accuracy": correct / total,
        "chance": chance_sum / total,
        "none": none,
        "none_rate": none / total,
        "errors": errors,
        "tokens": budget.tokens,
        "cost": budget.spent,
    }
    folder = ROOT / "artifacts"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"jev-link-eval-{date.today().isoformat()}.md"
    path.write_text(eval_markdown(stats), encoding="utf-8")
    print(f"n {stats['n']}")
    print(f"accuracy {stats['accuracy']:.4f}")
    print(f"chance {stats['chance']:.4f}")
    print(f"none_rate {stats['none_rate']:.4f}")
    print(f"errors {stats['errors']}")
    print(f"input_tokens {stats['tokens']}")
    print(f"cost_usd {stats['cost']:.6f}")
    print(f"wrote {path}")
    return stats


PERTURB_RULES = (
    "abbrev", "case", "move", "prefix", "split", "drop_town", "comma",
)
PERTURB_PREFIXES = ("Unit", "Shop", "Ground Floor")
PERTURB_ABBREV = (
    ("ROAD", "Rd"), ("STREET", "St"), ("AVENUE", "Ave"), ("LANE", "Ln"),
)
PERTURB_CUTS = (0.5, 0.6, 0.7, 0.8, 0.9, 0.95)


def _perturb_options(addr, rng):
    commas = addr.count(",")
    return {
        "case": rng.choice(("lower", "title")),
        "prefix": rng.choice(PERTURB_PREFIXES),
        "comma_at": rng.randrange(commas) if commas else 0,
    }


def _draw_rules(addr, rng):
    count = rng.choice((2, 3))
    names = list(rng.sample(PERTURB_RULES, count))
    return names, _perturb_options(addr, rng)


def _tidy_addr(addr):
    text = re.sub(r"[ \t]{2,}", " ", addr)
    text = re.sub(r"\s+,", ",", text)
    text = re.sub(r",(?:\s*,)+", ",", text)
    text = re.sub(r"^,\s*", "", text)
    text = re.sub(r",\s*$", "", text)
    return text.strip()


def _number_pattern(number):
    def one(part):
        match = re.fullmatch(r"(\d+)([A-Z]*)", part)
        if not match:
            return re.escape(part)
        return "0*" + match.group(1) + match.group(2)

    body = "-".join(one(part) for part in number.split("-"))
    return re.compile(
        r"(?<![A-Z0-9])(" + body + r")(?![A-Z0-9])",
        re.I,
    )


def _move_number(addr):
    """Put the house number after the street: 'HIGH STREET 14A'."""
    number, street = parse_address(addr)
    if not number or not street:
        return addr
    street_re = re.compile(
        r"\b" + r"\s+".join(re.escape(word) for word in street.split()) + r"\b",
        re.I,
    )
    found = street_re.search(addr)
    if not found:
        return addr
    hits = list(_number_pattern(number).finditer(addr[:found.start()]))
    if not hits:
        return addr
    hit = hits[-1]
    num_text = hit.group(1)
    removed = hit.end() - hit.start()
    cut = addr[:hit.start()] + addr[hit.end():]
    insert_at = found.end() - removed
    cut = cut[:insert_at].rstrip() + " " + num_text + cut[insert_at:]
    return _tidy_addr(cut)


def _abbrev_streets(addr):
    mapping = dict(PERTURB_ABBREV)

    def repl(match):
        return mapping[match.group(0).upper()]

    return re.sub(
        r"\b(ROAD|STREET|AVENUE|LANE)\b", repl, addr, flags=re.I,
    )


def _split_letter(addr):
    return re.sub(r"(\d)([A-Za-z])(?![A-Za-z])", r"\1 \2", addr)


def _drop_town(addr):
    """Drop a town token 'LONDON'. Leave it inside a street name."""
    kept = []
    for part in (piece.strip() for piece in addr.split(",")):
        if not part:
            continue
        words = part.split()
        if words[-1].upper() == "LONDON":
            words = words[:-1]
        if words:
            kept.append(" ".join(words))
    return _tidy_addr(", ".join(kept))


def _swap_comma(addr, index):
    seen = -1
    chars = []
    for char in addr:
        if char == ",":
            seen += 1
            if seen == index:
                chars.append("-")
                continue
        chars.append(char)
    return "".join(chars)


def _apply_rules(addr, names, options):
    chosen = set(names)
    if "split" in chosen:
        addr = _split_letter(addr)
    if "move" in chosen:
        addr = _move_number(addr)
    if "abbrev" in chosen:
        addr = _abbrev_streets(addr)
    if "drop_town" in chosen:
        addr = _drop_town(addr)
    if "comma" in chosen:
        addr = _swap_comma(addr, options["comma_at"])
    if "prefix" in chosen:
        addr = options["prefix"] + " " + addr
    if "case" in chosen:
        addr = addr.lower() if options["case"] == "lower" else addr.title()
    return _tidy_addr(addr)


def perturb_address(addr, rng):
    """Apply 2 or 3 address rules. Same rng state gives the same text."""
    names, options = _draw_rules(addr, rng)
    return _apply_rules(addr, names, options)


def _exact_still(addr, candidates):
    number, street = parse_address(addr)
    return exact_hit(candidates, number, street) is not None


def perturb_unmatched(addr, candidates, rng):
    """Perturb so exact-match misses. None if it still hits after 3 tries."""
    names, options = _draw_rules(addr, rng)
    out = _apply_rules(addr, names, options)
    if not _exact_still(out, candidates):
        return out
    for _ in range(2):
        rest = [rule for rule in PERTURB_RULES if rule not in names]
        if not rest:
            return None
        names.append(rng.choice(rest))
        out = _apply_rules(addr, names, options)
        if not _exact_still(out, candidates):
            return out
    return None


def _prob(value):
    if value is None or value == "":
        return None
    return float(value)


def _md_cell(value):
    return " ".join((value or "").split()).replace("|", "/")


def _picked_address(parsed, candidates):
    if not parsed:
        return "error"
    choice = parsed.get("choice") or ""
    if choice == "none":
        return "none"
    if not choice.startswith("c") or not choice[1:].isdigit():
        return "error"
    index = int(choice[1:])
    if index >= len(candidates):
        return "error"
    return candidates[index].get("address", "")


def _threshold_lines(records, total):
    lines = [
        "| choice_p | accepted_share | precision | wrong_accepted |",
        "| --- | --- | --- | --- |",
    ]
    for cut in PERTURB_CUTS:
        accepted = [
            row for row in records
            if row["kind"] in ("correct", "wrong")
            and row["p_value"] is not None
            and row["p_value"] >= cut
        ]
        correct = sum(1 for row in accepted if row["kind"] == "correct")
        wrong = len(accepted) - correct
        share = len(accepted) / total if total else 0.0
        if accepted:
            precision = f"{correct / len(accepted):.4f}"
        else:
            precision = "n/a"
        lines.append(
            f"| {cut:.2f} | {share:.4f} | {precision} | {wrong} |"
        )
    return lines


def _mean_text(values):
    if not values:
        return "n/a"
    return f"{sum(values) / len(values):.4f}"


def perturbed_markdown(stats, records):
    total = stats["n"]
    lines = [
        f"# Jev perturbed-address eval {date.today().isoformat()}",
        "",
        "| metric | value |",
        "| --- | --- |",
        f"| n | {total} |",
        f"| skips | {stats['skips']} |",
        f"| accuracy | {stats['accuracy']:.4f} |",
        f"| wrong_pick_rate | {stats['wrong_rate']:.4f} |",
        f"| none_rate | {stats['none_rate']:.4f} |",
        f"| errors | {stats['errors']} |",
        f"| input_tokens | {stats['tokens']} |",
        f"| cost_usd | {stats['cost']:.6f} |",
        "",
        "n is the number of Jev calls.",
        "Skips are companies that still exact-matched after 3 tries.",
        "Accuracy is the share of calls that picked the silver UARN.",
        "Wrong-pick rate is the share that picked a different UARN.",
        "None rate is the share that chose none.",
        "Cost is 0.042 USD per million input tokens.",
        "",
        *_threshold_lines(records, total),
        "",
        "Accepted means a picked premises whose choice_p is at or above the cut.",
        "None is not accepted.",
        "Precision is correct divided by accepted.",
        "",
        "| group | trading_here_p mean |",
        "| --- | --- |",
        f"| correct | {_mean_text(stats['trading_correct'])} |",
        f"| wrong | {_mean_text(stats['trading_wrong'])} |",
        "",
        "| original | perturbed | picked | p |",
        "| --- | --- | --- | --- |",
    ]
    for row in records[:5]:
        lines.append("| " + " | ".join([
            _md_cell(row["original"]),
            _md_cell(row["perturbed"]),
            _md_cell(row["picked"]),
            _md_cell(row["p"]),
        ]) + " |")
    lines.extend([
        "",
        "Sampled exact-match companies with seed 7.",
        "The company address sent to Jev was the perturbed string.",
        "Candidate lists and question text were the production request.",
        "Model was jev-latest.",
        "",
    ])
    return "\n".join(lines)


def eval_perturbed(jobs, n, api_key, max_usd):
    silver = [job for job in jobs if job["exact"]]
    rng = random.Random(SEED)
    sample = rng.sample(silver, min(n, len(silver)))
    if not sample:
        raise SystemExit("no exact-match companies to eval")
    pending = []
    skips = 0
    for job in sample:
        original = job["company"].get("address", "")
        perturbed = perturb_unmatched(original, job["candidates"], rng)
        if perturbed is None:
            skips += 1
            continue
        company = dict(job["company"])
        company["address"] = perturbed
        payload = build_request(company, job["candidates"])
        pending.append({
            "payload": payload,
            "candidates": job["candidates"],
            "est": estimate_tokens(payload),
            "silver": job["exact"].get("uarn", ""),
            "original": original,
            "perturbed": perturbed,
        })
    if not pending:
        raise SystemExit("every sampled address still exact-matched")
    if not api_key:
        raise SystemExit("TYPESAFE_API_KEY is not set")
    budget = Budget(max_usd)
    answered = run_jev_jobs(pending, api_key, budget)
    correct = 0
    wrong = 0
    none = 0
    errors = 0
    records = []
    trading_correct = []
    trading_wrong = []
    for item, (parsed, err) in zip(pending, answered):
        record = {
            "original": item["original"],
            "perturbed": item["perturbed"],
            "picked": _picked_address(parsed, item["candidates"]),
            "p": "",
            "p_value": None,
            "kind": "error",
        }
        if not parsed:
            errors += 1
        elif not parsed["uarn"]:
            none += 1
            record["kind"] = "none"
            record["p"] = parsed["choice_p"]
            record["p_value"] = _prob(parsed["choice_p"])
        elif parsed["uarn"] == item["silver"]:
            correct += 1
            record["kind"] = "correct"
            record["p"] = parsed["choice_p"]
            record["p_value"] = _prob(parsed["choice_p"])
            trading = _prob(parsed["trading_here_p"])
            if trading is not None:
                trading_correct.append(trading)
        else:
            wrong += 1
            record["kind"] = "wrong"
            record["p"] = parsed["choice_p"]
            record["p_value"] = _prob(parsed["choice_p"])
            trading = _prob(parsed["trading_here_p"])
            if trading is not None:
                trading_wrong.append(trading)
        records.append(record)
    total = len(pending)
    stats = {
        "n": total,
        "skips": skips,
        "accuracy": correct / total,
        "wrong_rate": wrong / total,
        "none_rate": none / total,
        "errors": errors,
        "tokens": budget.tokens,
        "cost": budget.spent,
        "trading_correct": trading_correct,
        "trading_wrong": trading_wrong,
    }
    folder = ROOT / "artifacts"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"jev-link-perturbed-{date.today().isoformat()}.md"
    text = perturbed_markdown(stats, records)
    path.write_text(text, encoding="utf-8")
    print(text, end="")
    print(f"wrote {path}")
    return stats


def eval_markdown(stats):
    return "\n".join([
        f"# Jev link eval {date.today().isoformat()}",
        "",
        "| metric | value |",
        "| --- | --- |",
        f"| n | {stats['n']} |",
        f"| accuracy | {stats['accuracy']:.4f} |",
        f"| chance | {stats['chance']:.4f} |",
        f"| none_rate | {stats['none_rate']:.4f} |",
        f"| errors | {stats['errors']} |",
        f"| input_tokens | {stats['tokens']} |",
        f"| cost_usd | {stats['cost']:.6f} |",
        "",
        "Accuracy is the share of silver UARNs that Jev selected.",
        "Chance is the mean of 1/n_candidates.",
        "None rate is the share of answers that chose none.",
        "The company address was blank in the Jev state.",
        "Candidate lists still used the real postcode.",
        "Their order was shuffled so the house-number row was not always first.",
        "Model was jev-latest.",
        "",
    ])


def self_test():
    assert norm_postcode("sw1a1aa") == "SW1A 1AA"
    assert norm_postcode("SW1A  1AA") == "SW1A 1AA"
    assert norm_postcode(" e1 7aa ") == "E1 7AA"
    assert norm_postcode("E1   6PW") == "E1 6PW"
    assert norm_postcode("NW107TR") == "NW10 7TR"
    assert norm_postcode("") == ""

    assert parse_address("14A, JOHNSONS WAY, LONDON") == ("14A", "JOHNSONS WAY")
    assert parse_address("BEAUFORT HOUSE, 5 MIDDLESEX STREET, LONDON") == (
        "5", "MIDDLESEX STREET",
    )
    assert parse_address("309 WEST END LANE, LONDON") == ("309", "WEST END LANE")
    assert parse_address("FLAT 9 METROPOLITAN COURT, 6 HAYLING WAY, EDGWARE") == (
        "6", "HAYLING WAY",
    )
    assert parse_address("17 WHALEBONE LANE SOUTH, DAGENHAM") == (
        "17", "WHALEBONE LANE SOUTH",
    )
    assert parse_address("07 BELL YARD, LONDON") == ("7", "BELL YARD")
    assert parse_address("ZEETA HOUSE, 200 UPPER RICHMOND ROAD, PUTNEY") == (
        "200", "UPPER RICHMOND ROAD",
    )
    assert parse_address("281, SOUTHWARK PARK ROAD, LONDON") == (
        "281", "SOUTHWARK PARK ROAD",
    )
    assert parse_address("786, LONDON ROAD, THORNTON HEATH") == ("786", "LONDON ROAD")
    number, street = parse_address("20 MIDTOWN, PROCTER STREET, LONDON")
    assert street == "PROCTER STREET"
    assert number is None

    assert sic_hit("47190 - Other retail sale", "")
    assert sic_hit("", "96020 - Hairdressing")
    assert sic_hit("96040 - Physical well-being", "")
    assert sic_hit("56101 - Licensed restaurants", "99999 - Other")
    assert not sic_hit("98000 - Residents property management", "")
    assert not sic_hit("96030 - Funeral", "17220 - Manufacture")
    assert keep_company({
        "status": "active", "sic1": "47110 - Retail", "sic2": "",
    })
    assert not keep_company({
        "status": "dissolved", "sic1": "47110 - Retail", "sic2": "",
    })

    shop = {
        "uarn": "A", "address": "5, MIDDLESEX STREET, LONDON",
        "desc_text": "SHOP AND PREMISES", "sector": "retail",
        "rateable_value": "10000", "_hn": "5", "_st": "MIDDLESEX STREET",
    }
    other = {
        "uarn": "B", "address": "7, MIDDLESEX STREET, LONDON",
        "desc_text": "OFFICES AND PREMISES", "sector": "office",
        "rateable_value": "11000.0", "_hn": "7", "_st": "MIDDLESEX STREET",
    }
    twin = dict(shop, uarn="C")
    assert exact_hit([shop, other], "5", "MIDDLESEX STREET")["uarn"] == "A"
    assert exact_hit([shop, twin], "5", "MIDDLESEX STREET") is None
    assert exact_hit([other], "5", "MIDDLESEX STREET") is None
    assert exact_hit([shop], None, "MIDDLESEX STREET") is None

    rows = [
        {"address": f"{i} OTHER ROAD", "uarn": str(i)} for i in range(70)
    ]
    rows.append({"address": "99 HIGH STREET", "uarn": "hit"})
    capped = cap_candidates(rows, "99")
    assert len(capped) == 60
    assert capped[0]["uarn"] == "hit"
    assert starts_with_house("14, LEYTON GRANGE ESTATE, LONDON", "14")
    assert not starts_with_house("140, LEYTON HIGH ROAD", "14")
    assert not starts_with_house("14A, JOHNSONS WAY", "14")
    assert starts_with_house("07 BELL YARD", "7")

    company = {
        "name": "ACME CAFE LTD",
        "sic1": "56101 - Licensed restaurants",
        "sic2": "",
        "address": "5 MIDDLESEX STREET, LONDON",
        "company_number": "1",
    }
    payload = build_request(company, [shop, other])
    assert payload["model"] == "jev-latest"
    assert payload["state"]["company"]["name"] == "ACME CAFE LTD"
    assert payload["state"]["company"]["address"] == "5 MIDDLESEX STREET, LONDON"
    assert set(payload["state"]["candidates"]) == {"c0", "c1"}
    assert payload["state"]["candidates"]["c0"] == (
        "5, MIDDLESEX STREET, LONDON | SHOP AND PREMISES | retail | 10000"
    )
    assert payload["state"]["candidates"]["c1"].endswith("| 11000")
    criteria = payload["questions"]["premises"]["criteria"]
    assert list(criteria) == ["c0", "c1", "none"]
    assert criteria["none"] == NONE_TEXT
    assert payload["questions"]["premises"]["type"] == "choice"
    assert payload["questions"]["trading_here"]["type"] == "noul"
    assert payload["questions"]["trading_here"]["instructions"] == TRADING_TEXT
    masked = build_request(company, [shop], mask_address=True)
    assert masked["state"]["company"]["address"] == ""
    assert "c0" in masked["questions"]["premises"]["criteria"]
    assert estimate_tokens(payload) > 50

    parsed = read_choice({
        "answers": {
            "premises": {
                "type": "choice",
                "choice": "c0",
                "confidence": 0.8,
                "probabilities": {"c0": 0.8, "none": 0.2},
            },
            "trading_here": {"type": "noul", "noul": 0.91},
        },
        "usage": {"input_tokens": 400, "output_tokens": 20},
    }, [shop, other])
    assert parsed["uarn"] == "A"
    assert parsed["choice_p"] == "0.8"
    assert parsed["trading_here_p"] == "0.91"
    none_pick = read_choice({
        "answers": {
            "premises": {
                "choice": "none",
                "probabilities": {"c0": 0.2, "none": 0.8},
            },
            "trading_here": {"noul": 0.1},
        },
        "usage": {"input_tokens": 10, "output_tokens": 1},
    }, [shop])
    assert none_pick["uarn"] == ""
    assert none_pick["choice"] == "none"

    plain = "14A, HIGH STREET, LONDON"
    hit = {
        "uarn": "S", "address": plain, "_hn": "14A", "_st": "HIGH STREET",
    }
    opts = {"case": "title", "prefix": "Unit", "comma_at": 0}
    assert exact_hit([hit], *parse_address(plain))["uarn"] == "S"
    assert _exact_still(_apply_rules(plain, ("case", "prefix"), opts), [hit])
    moved = _apply_rules(plain, ("move",), opts)
    assert "HIGH STREET 14A" in moved.upper()
    assert not _exact_still(moved, [hit])
    first = perturb_address(plain, random.Random(7))
    second = perturb_address(plain, random.Random(7))
    assert first == second
    assert first != plain
    assert not _exact_still(first, [hit])
    payload = build_request(
        {"name": "ACME", "sic1": "", "sic2": "", "address": first},
        [hit],
    )
    assert payload["model"] == "jev-latest"
    assert payload["state"]["company"]["address"] == first
    assert payload["questions"]["premises"]["instructions"] == PREMISES_TEXT
    assert payload["questions"]["trading_here"]["instructions"] == TRADING_TEXT

    done = {
        "company_number": "1", "name": "DONE CO", "postcode": "E1 1AA",
        "n_candidates": "1", "method": "exact", "uarn": "U1",
        "choice_p": "", "trading_here_p": "", "error": "",
    }
    budget_row = {
        "company_number": "9", "name": "BUDGET CO", "postcode": "E1 1AB",
        "n_candidates": "2", "method": "", "uarn": "",
        "choice_p": "", "trading_here_p": "", "error": "budget",
    }
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "links.csv"
        with path.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=FIELDS)
            writer.writeheader()
            writer.writerows([budget_row, done])
        loaded = load_link_rows(path)
    assert loaded[0]["error"] == "budget"
    assert loaded[1] == done
    picked = budget_jobs([
        {"company": {"company_number": "1"}},
        {"company": {"company_number": "9"}},
        {"company": {"company_number": "3"}},
    ], loaded)
    assert [job["company"]["company_number"] for job in picked] == ["9"]
    fresh = blank_row(
        {"company_number": "9", "name": "BUDGET CO"}, "E1 1AB", 2,
        method="jev", uarn="U9",
    )
    merged = merge_resume(loaded, [fresh])
    assert merged[1] is loaded[1]
    assert merged[0]["company_number"] == "9"
    assert merged[0]["uarn"] == "U9"
    assert merged[0]["error"] == ""
    assert len(merged) == 2
    print("self-test ok")


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot", nargs="?", const=200, type=int, default=None,
                        help="random sample of linkable companies, seed 7 (default 200)")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--max-usd", type=float, default=3.0)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--eval-masked", type=int, metavar="N")
    parser.add_argument(
        "--eval-perturbed", nargs="?", const=200, type=int, default=None,
        metavar="N",
        help="perturbed-address eval on N exact matches, seed 7 (default 200)",
    )
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument(
        "--resume", action="store_true",
        help="rerun rows with error budget and merge them back",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.self_test:
        self_test()
        return 0
    companies, by_pc = load_tables()
    filtered, jobs = prepare(companies, by_pc)
    chosen = select_jobs(jobs, args.pilot, args.limit)
    if args.dry_run:
        if args.resume:
            dry_run_resume(budget_jobs(chosen, load_link_rows(OUT_PATH)))
        else:
            dry_run(filtered, chosen)
        return 0
    api_key = os.environ.get("TYPESAFE_API_KEY", "")
    if args.eval_masked is not None:
        eval_masked(jobs, args.eval_masked, api_key, args.max_usd)
        return 0
    if args.eval_perturbed is not None:
        eval_perturbed(jobs, args.eval_perturbed, api_key, args.max_usd)
        return 0
    if args.resume:
        original = load_link_rows(OUT_PATH)
        fresh, budget = link_jobs(
            budget_jobs(chosen, original), api_key, args.max_usd,
        )
        merged = merge_resume(original, fresh)
        write_rows_atomic(merged, OUT_PATH)
        print_run(fresh, budget)
        print_merged(merged)
        return 0
    rows, budget = link_jobs(chosen, api_key, args.max_usd)
    write_csv(rows)
    print_run(rows, budget)
    return 0


if __name__ == "__main__":
    sys.exit(main())
