"""Structured rows from the reviewed portal list pages (applied companies, all companies, my tests/PPTs).

Pure functions over cached page documents (``{"tables": [[cells...], ...]}``); no network access here.
Times are returned as "YYYY-MM-DD HH:MM" in IST (the portal displays IST).
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta

MONTHS = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}
STAMP = re.compile(r"([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*([AP]M)", re.I)
RANGE_END = re.compile(r"-\s*(\d{1,2}):(\d{2})\s*([AP]M)", re.I)
PLACEHOLDER_RE = re.compile(r"^\s*(-+|tba|tbd|na|n/?a|test|update later|will decide|to be (decided|updated?|informed|announced|shared)|"
                            r"(venue )?will be (informed|updated|decided|shared|announced)( later)?|update soon)\s*\.?\s*$", re.I)


def _is_placeholder(text: str) -> bool:
    return not text.strip() or bool(PLACEHOLDER_RE.match(text))


def _int(text) -> int | None:
    text = str(text or "").strip()
    return int(text) if text.isdigit() else None


def credit_summary(doc: dict) -> dict:
    """All Companies header: 'Total Credits : 150 | Used Credits : 93 | Balance Credits : 57' + incentive points table."""
    text = doc.get("text") or ""
    out = {}
    for key, label in (("total", "Total"), ("used", "Used"), ("balance", "Balance")):
        m = re.search(label + r"\s+Credits\s*:\s*(\d+)", text, re.I)
        if m:
            out[key] = int(m.group(1))
    for r in _rows(doc, {"Incentive Points"}):
        if _int(r.get("Incentive Points")) is not None:
            out["incentive_points"] = _int(r.get("Incentive Points"))
            break
    return out


def _hm(h: str, m: str, ampm: str) -> tuple[int, int]:
    hour = int(h) % 12 + (12 if ampm.upper() == "PM" else 0)
    return hour, int(m)


def portal_time(text: str) -> tuple[str | None, str | None]:
    """'20261113 19:30 Nov 13, 2026 07:30 PM - 09:30 PM' -> ('2026-11-13 19:30', '2026-11-13 21:30')."""
    match = STAMP.search(text or "")
    if not match:
        return None, None
    mon, day, year, h, m, ampm = match.groups()
    hour, minute = _hm(h, m, ampm)
    start = datetime(int(year), MONTHS[mon.lower()], int(day), hour, minute)
    end = None
    tail = RANGE_END.search(text[match.end():])
    if tail:
        eh, em = _hm(*tail.groups())
        end = start.replace(hour=eh, minute=em)
        if end <= start:  # e.g. 11:00 PM - 02:00 AM ends the next day
            end += timedelta(days=1)
    return start.strftime("%Y-%m-%d %H:%M"), end.strftime("%Y-%m-%d %H:%M") if end else None


def clean_profile(text: str) -> str:
    """Portal repeats the profile name and appends 'Registered Count: N'."""
    text = re.sub(r"\s*Registered Count:\s*\d+\s*$", "", (text or "").strip())
    words = text.split()
    half = len(words) // 2
    if len(words) % 2 == 0 and half and words[:half] == words[half:]:
        words = words[:half]
    return " ".join(words)


def _rows(doc: dict, required: set[str]) -> list[dict]:
    refs_all = doc.get("table_refs") or []
    for ti, table in enumerate(doc.get("tables") or []):
        if not table:
            continue
        header = [h.strip() for h in table[0]]
        if required <= set(header):
            refs = refs_all[ti] if ti < len(refs_all) else []
            out = []
            for ri, row in enumerate(table[1:], 1):
                if len(row) >= len(required):
                    d = dict(zip(header, row))
                    if ri < len(refs) and refs[ri]:
                        d["_profile_id"] = refs[ri][0]
                    out.append(d)
            return out
    return []


def applied(doc: dict) -> list[dict]:
    fields = ["Test SL", "Test Attendance", "GD SL", "Interview SL", "Offer Status", "Acceptance Status"]
    out = []
    for r in _rows(doc, {"Company Name", "Profile Name", "Test SL", "Interview SL"}):
        out.append({"company": r["Company Name"].strip(), "role": clean_profile(r["Profile Name"]),
                    "credits": _int(r.get("Credits")), "status": r.get("Offer Status", "").strip(),
                    "fields": {k: (r.get(k) or "").strip() for k in fields if k != "Offer Status"}})
    return out


def companies(doc: dict) -> list[dict]:
    out = []
    for r in _rows(doc, {"Company Name", "Profile Name", "Resume Deadline", "External Link", "Action"}):
        deadline, _ = portal_time(r.get("Resume Deadline", ""))
        link = (r.get("External Link") or "").strip()
        out.append({"company": r["Company Name"].strip(), "role": clean_profile(r["Profile Name"]),
                    "category": (r.get("Profile Category") or "").strip() or None, "deadline": deadline,
                    "credits": _int(r.get("Credits")), "registered_count": _int((re.search(r"Registered Count:\s*(\d+)", r.get("Profile Name") or "") or [None, None])[1]),
                    "external_link": link if link.startswith("http") else None,
                    "whatsapp_link": (r.get("Whats App Link") or "").strip() or None, "profile_id": r.get("_profile_id"),
                    "action": (r.get("Action") or "").strip()})
    return out


def tests(doc: dict) -> list[dict]:
    out = []
    for r in _rows(doc, {"Company Name", "Mode", "Date & Time", "Stage"}):
        start, end = portal_time(r.get("Date & Time", ""))
        if not start:
            continue
        venue = " ".join(x for x in [(r.get("Venue / Link") or "").strip(), (r.get("Room") or "").strip()]
                         if not _is_placeholder(x)) or None
        stage = (r.get("Stage") or "").strip().lower()
        out.append({"schedule_id": (r.get("Schedule Id") or "").strip() or None, "company": r["Company Name"].strip(),
                    "kind": {"test": "test", "ppt": "ppt", "gd": "gd", "interview": "interview", "pi": "interview"}.get(stage, "other"),
                    "mode": (r.get("Mode") or "").strip().lower() or None, "start": start, "end": end, "venue": venue})
    return out


def _money(text: str):
    t = re.sub(r"[,\s₹]", "", text or "")
    try:
        return float(t) if t else None
    except ValueError:
        return None


def profile(html: str) -> dict:
    """The All Companies profile popup (/getprofileinfopopup): job fields, eligibility per program, salary per program."""
    from bs4 import BeautifulSoup
    s = BeautifulSoup(html or "", "html.parser")
    for e in s.select("script,style"):
        e.decompose()
    title = s.find(["h4", "h5", "h3"])
    out = {"title": title.get_text(" ", strip=True) if title else None, "fields": {}, "eligible": {}, "salary": {}}
    for label in s.find_all("label"):
        key = label.get_text(" ", strip=True)
        if not key.endswith(":"):
            continue
        span = label.find_next_sibling("span")
        val = span.get_text(" ", strip=True) if span else ""
        link = span.find("a") if span else None
        if link and link.get("href", "").startswith("http"):
            val = (val + " " + link["href"]).strip()
        out["fields"][re.sub(r"\s+", " ", key.rstrip(":")).strip()] = None if _is_placeholder(val) else val
    level = program = None
    for el in s.find_all(["h6", "label"]):
        cls = " ".join(el.get("class") or [])
        text = el.get_text(" ", strip=True)
        if el.name == "h6" and "text-primary" in cls:
            level = text
        elif el.name == "h6" and "text-danger" in cls:
            program = text
            out["eligible"].setdefault(program, [])
        elif el.name == "label" and text.startswith("*") and program:
            out["eligible"][program].append(text.lstrip("* ").strip())
    table = s.find("table")
    if table:
        rows = [[c.get_text(" ", strip=True) for c in tr.find_all(["th", "td"])] for tr in table.find_all("tr")]
        if rows:
            head = [re.sub(r"\s*\*?\s*\((Annual|Monthly) Income\)", "", h).strip() for h in rows[0]]
            for r in rows[1:]:
                if len(r) == len(head) and r[0]:
                    d = dict(zip(head, r))
                    out["salary"][r[0].strip()] = {"ctc": _money(d.get("CTC")), "gross": _money(d.get("Gross Taxable")),
                                                   "fixed": _money(d.get("Fixed Basic pay")), "esops": d.get("ESOPS Information") or None,
                                                   "one_time_in_ctc": d.get("Does the CTC include a One-Time Allowance?") or None,
                                                   "other": d.get("Other Information") or None, "stipend": _money(d.get("Stipend"))}
    return out
