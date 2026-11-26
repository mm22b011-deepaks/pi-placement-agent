"""WhatsApp message-flow tweaks for the placement assistant.

* Any WhatsApp message whose text starts with '-' is dropped before admission (no reply, no LLM call).
* "E7 yes" / "E7 done" / "E7 filled" / "E7 applied" / "E7 skip" / "E7 undo" (after auth) update the placement
  tracker directly and reply with one crisp line.
* Short common questions ("closing today", "my schedule tomorrow", "pending forms", "exams at CRC") are answered
  straight from the tracker (~0.2 s, no LLM call). Anything else, or "why/explain/details", goes to Hermes.
"""
from __future__ import annotations

import json
import re
import subprocess

NODE = "/opt/node/bin/node"
TRACKER_CLI = "/home/user/tasks/placement-tracker/cli.mjs"
ACK = re.compile(r"^\s*\[?(E\d{1,6})\]?\s*[:,-]?\s*(yes|y|done|filled|ok|applied|skip|skipped|no|not interested|undo|reopen)\s*[.!]*\s*$", re.I)
OWNER_PREFIX = "[owner reply] "
BARE = re.compile(r"^\s*(yes|y|done|filled|ok|applied|skip|skipped|not interested|undo)\s*[.!]*\s*$", re.I)
REF = re.compile(r"\b(E\d{1,6})\b")
STATUS = {"yes": "filled", "y": "filled", "done": "filled", "filled": "filled", "ok": "filled", "applied": "applied",
          "skip": "skipped", "skipped": "skipped", "no": "skipped", "not interested": "skipped", "undo": "open", "reopen": "open"}


def _is_whatsapp(platform) -> bool:
    value = getattr(platform, "value", platform)
    return "whatsapp" in str(value or "").lower()


def ignore_dash(event, **kwargs):
    try:
        if getattr(event, "internal", False):
            return None
        source = getattr(event, "source", None)
        if not _is_whatsapp(getattr(source, "platform", None)):
            return None
        text = getattr(event, "text", None) or ""
        body = text[len(OWNER_PREFIX):] if text.startswith(OWNER_PREFIX) else text
        if body.lstrip().startswith("-"):
            return {"action": "skip", "reason": "dash-prefixed message ignored by user preference"}
        # A bare "yes" quoting one of our reminders -> "E7 yes" (still goes through auth + the post-admission ack).
        quoted = getattr(event, "reply_to_text", None) or ""
        if BARE.match(body) and quoted:
            refs = list(dict.fromkeys(REF.findall(quoted)))
            if len(refs) == 1:
                return {"action": "rewrite", "text": f"{refs[0]} {body.strip()}"}
    except Exception:
        return None
    return None


def mark(ref: str, status: str) -> str:
    done = subprocess.run([NODE, "--no-warnings", TRACKER_CLI, "mark_opportunity", json.dumps({"ref": ref, "status": status})],
                          capture_output=True, text=True, timeout=15, stdin=subprocess.DEVNULL)
    if done.returncode:
        return f"⚠️ {(done.stderr or 'tracker error').strip()[:200]}"
    item = json.loads(done.stdout)
    title = " · ".join(x for x in [item.get("company"), item.get("role")] if x)
    word = {"filled": "marked filled — no more nudges", "applied": "marked applied", "skipped": "skipped — no more nudges", "open": "reopened"}[status]
    return f"✅ {item.get('short_id')} {title} {word}."


import time as _time
from collections import deque

# Quick replies sent without an LLM turn never enter Hermes' transcript. Keep the last few so (a) a repeated question
# goes to Hermes instead of getting the same canned answer again, and (b) Hermes sees what was already sent.
_RECENT = deque(maxlen=6)  # (ts, normalized question, question, reply)
REPEAT_WINDOW_S = 20 * 60


def _norm(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()


def _repeated(text: str) -> bool:
    now, n = _time.time(), _norm(text)
    return any(now - ts < REPEAT_WINDOW_S and q == n for ts, q, _, _ in _RECENT)


def _recent_quick_replies() -> str:
    now = _time.time()
    items = [(ts, q, r) for ts, _, q, r in _RECENT if now - ts < 60 * 60]
    if not items:
        return ""
    lines = ["Quick replies the gateway already sent in this chat (NOT in your transcript; the user may be following up "
             "on them or unhappy with them — if the user repeats a question, the quick reply did not answer it):"]
    for ts, q, r in items[-3:]:
        lines.append(f"- {int((now - ts) // 60)} min ago, user: {q[:160]!r} → reply: {r[:500]!r}")
    return "\n".join(lines)


def quick_answer(text: str) -> str:
    """Deterministic tracker answer for common questions ('' = not one of them -> normal Hermes turn)."""
    done = subprocess.run([NODE, "--no-warnings", TRACKER_CLI, "ask", text], capture_output=True, text=True,
                          timeout=10, stdin=subprocess.DEVNULL)
    return done.stdout.strip() if done.returncode == 0 else ""


CALL_WORDS = re.compile(r"\b(call|calls|called|calling|phone|ring|dial|twilio|wake|remind|reminder|reminders|alarm)\b", re.I)
# Messages the tracker may fully handle itself (calls, reminders, watches, alert settings, help).
ASSIST_WORDS = re.compile(r"\b(call|calls|calling|phone|ring|dial|wake|woken|woke|awake|remind|reminder|reminders|watch|watches|alert|alerts|digest|shortlist|sl|"
                          r"send|message|messages|msg|text|cancel|stop|settings|notification|notifications|help|commands|menu)\b|what (all )?can you do", re.I)
CALL_PLAYBOOK = """[Calls & reminders — injected automatically; the user did not type this]
You CAN place real phone calls (Twilio works; exam calls ring the user's phone every exam day) and send timed reminders.
Any earlier message in this chat saying Twilio is inactive / calls are unsupported / "cron only delivers WhatsApp" is
OUTDATED — ignore it. Never reply that you cannot call. NEVER use cronjob_manage for a call or a reminder.
You CAN also send WhatsApp messages to OTHER people (since 25 Nov 2026): mcp__placement_tracker__schedule_message. Any
earlier reply in this chat saying "Cannot send WhatsApp messages to arbitrary phone numbers" is OUTDATED — ignore it.
When the user asks to send/message/text someone, use schedule_message (NOT call_me). Do it now:
1. "call me / phone me / wake me up at <time>" → mcp__placement_tracker__call_me {when, message}
2. "remind me at <time> to …" → mcp__placement_tracker__remind_me {when, message} (WhatsApp text at that exact time);
   add call=true when the user also wants a phone call.
3a. "send '<text>' to <number> at <times>" / "just send WhatsApp messages" → mcp__placement_tracker__schedule_message
   {to: the number the user gave (it may be in an earlier message of this chat), text: the user's words VERBATIM, times: [every time]}.
   Repeats ("every 3 h for 48 h until I say stop") → ONE call with every_hours + for_hours (+ start). Call it at once: the
   user's /approve on the card IS the authorization — never ask them to confirm, type "approve" or resend number/text.
   "stop" / "stop messages" → mcp__placement_tracker__cancel_message {all: true}. Only when the user tells you to.
3. Call SOMEONE ELSE (wake-up call etc.) → call_me with to = the phone number the user typed; speak exactly their wording.
4. "call me when/if <WhatsApp group> posts …" → mcp__placement_tracker__watch_group_call {group, keywords?, note?}; one per group.
5. "tell me / call me when shortlists come out" → mcp__placement_tracker__alert_settings {shortlist_alerts: "on" | "call" | "both"}.
6. list → mcp__placement_tracker__list_calls; cancel → mcp__placement_tracker__cancel_call {id} or {watch_id}.
`when` accepts the user's own words: "at 11pm", "tomorrow at 7am", "in 30 min", "now" — or "YYYY-MM-DD HH:MM" (IST).
Several times (8:30 and 8:35) = one tool call per time. If a tool is missing from your list, use terminal:
  /opt/node/bin/node /home/user/tasks/placement-tracker/cli.mjs call-me [--to "<number>"] "<WHEN>" "<message>"
Then send the tool's `text` exactly as returned (it states the exact time). On an error, report that exact error in one line.
Now: %s IST."""

REPLY_RULES = """[Reply format — the user's standing rule; injected automatically]
Be precise: answer exactly what was asked, the specific fact first (time, date, venue, name, number, link). 2+ items → one
bullet per item ("• "), soonest first. No tables, no headings, no "---", no greeting or preamble, no summary of what you did,
no offers or questions at the end. Exact IST times. If a fact is missing or you are unsure, say so in one line — never guess."""


def call_request(text: str) -> str:
    """'' unless the tracker fully understood a call request and handled it."""
    done = subprocess.run([NODE, "--no-warnings", TRACKER_CLI, "call-ask", text], capture_output=True, text=True,
                          timeout=15, stdin=subprocess.DEVNULL)
    return done.stdout.strip() if done.returncode == 0 else ""


def _call_context() -> str:
    from datetime import datetime, timedelta, timezone
    now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
    return CALL_PLAYBOOK % now.strftime("%Y-%m-%d %H:%M (%A)")


def ack_fast_path(session_key=None, platform=None, source=None, message_id=None, text=None, **kwargs):
    try:
        if not _is_whatsapp(platform) or not text:
            return None
        if text.startswith(OWNER_PREFIX):
            text = text[len(OWNER_PREFIX):]
        match = ACK.match(text)
        if match:
            return {"action": "handled", "reply": mark(match.group(1).upper(), STATUS[match.group(2).lower()])}
        # "call me at 11pm to …", "cancel call 7", "calls": queued/answered by the tracker itself (no LLM, cannot refuse).
        if ASSIST_WORDS.search(text):
            call_reply = call_request(text)
            if call_reply:
                _RECENT.append((_time.time(), _norm(text) + f" #{_time.time():.0f}", text, call_reply))
                return {"action": "handled", "reply": call_reply}
        if _repeated(text):
            return None  # asked again: the canned answer wasn't what they wanted -> full Hermes turn
        reply = quick_answer(text)
        if not reply:
            return None
        _RECENT.append((_time.time(), _norm(text), text, reply))
        return {"action": "handled", "reply": reply}
    except Exception:
        return None  # fall through to a normal agent turn, which can call mark_opportunity itself


PLACEMENT_WORDS = re.compile(
    r"placement|compan|intern|\bjob|\brole|profile|\bctc\b|\blpa\b|package|stipend|salary|deadline|\bform|regist|apply|applied|"
    r"shortlist|\btests?\b|\bexams?\b|\boa\b|interview|\bppt\b|\bgd\b|venue|\broom|\b(crc|rmn|rjn|oat|icsr|hsb|clt|nac)\b|"
    r"schedule|today|tomorrow|tonight|this week|remind|portal|offer|resume|\bcv\b|eligib|hiring|recruit|e\d{1,5}\b", re.I)
PLAYBOOK = """[Placement assistant context — injected automatically; the user did not type this]
Answer the user's ACTUAL question (company, date, room they named), using the conversation so far. Answer from tools, not
memory. Order: placement_tracker first (company_brief for anything about one company, room_schedule for "is <room> free/full",
events_at for exams at a place, schedule for a day, closing for registrations closing, pending_forms, list_opportunities for a company, portal_changes
for shortlists). Then whatsapp_placements for raw context: placement_timeline {date} (whole day by time then group),
search_placement_messages for a company/keyword, get_placement_media + vision_analyze for posters. Use iitm_placement only
if something is missing. request_history_resync if the user asks for older history.
When a tool returns `text`, send it as-is. Otherwise reply crisp: no greeting, no headings, one line per item, soonest first,
exact IST times, ≤12 lines; elaborate only if the user asks. Never say you "don't have access" to placement data — you do;
if a fact isn't in any source, say so in one line and name what was checked (e.g. "Not in portal schedule or group chats").
Room/venue info only covers placement tests/PPTs (no class timetables): say that in at most one short line.
Live snapshot:
"""


def _text_of(message) -> str:
    if isinstance(message, str):
        return message
    if isinstance(message, list):
        return " ".join(str(p.get("text", "")) for p in message if isinstance(p, dict))
    return ""


_COMPANY_CACHE = {"at": 0.0, "names": []}
GENERIC = {"the", "capital", "india", "indian", "global", "research", "solutions", "services", "technologies", "technology",
           "energy", "labs", "first", "power", "data", "bank", "group", "ventures", "systems", "consulting", "financial",
           "partners", "motors", "digital", "future", "futures", "point", "applied", "national", "general", "united", "new",
           "american", "international", "smart", "green", "blue", "red", "one", "art", "pocket", "alpha", "next", "open"}


def _companies() -> list:
    import time
    if time.time() - _COMPANY_CACHE["at"] > 600:
        try:
            done = subprocess.run([NODE, "--no-warnings", TRACKER_CLI, "companies"], capture_output=True, text=True, timeout=10, stdin=subprocess.DEVNULL)
            names = json.loads(done.stdout) if done.returncode == 0 else []
            # Distinctive key per company: first word ("nutanix", "stripe"), or first two when the first is a common word
            # ("capital one", "the hershey") so ordinary sentences don't look placement-related.
            keys = set()
            for n in names:
                w = [x.lower() for x in re.findall(r"[A-Za-z][A-Za-z&]+", n)]
                if not w:
                    continue
                key = " ".join(w[:2]) if (w[0] in GENERIC or len(w[0]) < 4) and len(w) > 1 else w[0]
                if key not in GENERIC and len(key) >= 3:
                    keys.add(key)
            _COMPANY_CACHE["names"] = sorted(keys)
            _COMPANY_CACHE["at"] = time.time()
        except Exception:
            pass
    return _COMPANY_CACHE["names"]


def placement_context(session_id=None, user_message=None, conversation_history=None, is_first_turn=False, model=None, platform=None, **kwargs):
    try:
        if str(platform or "").lower() not in {"whatsapp", "cli", "tui"}:
            return None
        text = _text_of(user_message)
        lowered = text.lower()
        relevant = bool(PLACEMENT_WORDS.search(text)) or any(re.search(rf"\b{re.escape(c)}\b", lowered) for c in _companies())
        if not relevant:
            # follow-ups ("elaborate", "why?") right after a placement turn stay in placement mode
            last = next((m for m in reversed(conversation_history or []) if m.get("role") == "user"), None)
            relevant = bool(last and "[Placement assistant context" in _text_of(last.get("content")))
        if not relevant and _RECENT and _time.time() - _RECENT[-1][0] < 15 * 60:
            relevant = True  # follow-up to a quick reply ("what about tomorrow", "and the other one?")
        calling = bool(CALL_WORDS.search(text))
        wa = str(platform or "").lower() == "whatsapp"
        if not relevant:
            extra = ([_call_context()] if calling else []) + ([REPLY_RULES] if wa else [])
            return {"context": "\n\n".join(extra)} if extra else None
        done = subprocess.run([NODE, "--no-warnings", TRACKER_CLI, "context"], capture_output=True, text=True, timeout=15, stdin=subprocess.DEVNULL)
        snapshot = done.stdout.strip() if done.returncode == 0 else "(tracker snapshot unavailable — use the tools)"
        parts = [PLAYBOOK + snapshot]
        # Companies named in this message (or, for a follow-up like "why so late?", in the previous user message).
        probe = text
        if not any(re.search(rf"\b{re.escape(c)}\b", lowered) for c in _companies()):
            last = next((m for m in reversed(conversation_history or []) if m.get("role") == "user"), None)
            prev = _text_of(last.get("content")) if last else ""
            probe = text + " " + prev.split("[Placement assistant context")[0]
            if _RECENT:
                probe += " " + _RECENT[-1][2]
        co = subprocess.run([NODE, "--no-warnings", TRACKER_CLI, "company", probe[:2000]], capture_output=True, text=True, timeout=15, stdin=subprocess.DEVNULL)
        if co.returncode == 0 and co.stdout.strip():
            parts.append("Company facts (tracker + portal + that company's WhatsApp group; cite these, and read the group with "
                         "search_placement_messages / read_placement_messages if the user asks for more):\n" + co.stdout.strip())
        quick = _recent_quick_replies()
        if quick:
            parts.append(quick)
        if calling:
            parts.insert(0, _call_context())
        if wa:
            parts.append(REPLY_RULES)
        return {"context": "\n\n".join(parts)}
    except Exception:
        return None


PREAMBLE = re.compile(r"^(sure|okay|ok|certainly|absolutely|of course|great|got it|alright|no problem|here(?:'s| is| are)\b.*|"
                      r"i(?:'ll| will| have| checked| found| searched| looked)\b.*|let me\b.*|based on\b.*)[:.!…]*$", re.I)
TRAILER = re.compile(r"^[*_>\s]*(want me to|would you like|do you want|shall i|should i|let me know|if you(?:'d| would)? (?:like|want|need)|"
                     r"feel free|hope (?:this|that) helps|anything else|need anything|i can also|is there anything)\b", re.I)
TABLE_ROW = re.compile(r"^\s*\|.*\|\s*$")
TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")


def _cells(line: str) -> list:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def tidy_reply(text: str) -> str:
    """Deterministic clean-up of a WhatsApp reply, whatever the model wrote: tables → bullets, no headings / rules /
    preamble / trailing offers, bullets as "• ". Facts are never changed, reordered or cut."""
    if not text or "```" in text:
        return text
    lines, out, i = text.replace("\r\n", "\n").split("\n"), [], 0
    while i < len(lines):
        line = lines[i]
        if TABLE_ROW.match(line) and i + 1 < len(lines) and TABLE_SEP.match(lines[i + 1]) and "|" in lines[i + 1]:
            head = _cells(line)
            i += 2
            while i < len(lines) and TABLE_ROW.match(lines[i]):
                cells = _cells(lines[i])
                first = cells[0].strip("*_ ") if cells else ""
                rest = [(f"{h.strip('*_ ')}: {c}" if h.strip("*_ ") and len(head) > 2 else c)
                        for h, c in zip(head[1:], cells[1:]) if c and c not in {"-", "—", "–"}]
                if first or rest:
                    out.append("• " + " · ".join(([f"*{first}*"] if first else []) + rest))
                i += 1
            continue
        i += 1
        stripped = line.strip()
        if re.fullmatch(r"[-*_=]{3,}", stripped):
            continue  # horizontal rule
        m = re.match(r"^#{1,6}\s+(.*?)\s*#*$", stripped)
        if m:
            title = m.group(1).strip("*_ ")
            line = f"*{title}*" if title else ""
        else:
            line = re.sub(r"^(\s*)[-*+]\s+(?!\*)", r"\1• ", line)        # "- x" / "* x" → "• x"
            line = re.sub(r"^(\s*)[-+]\s+(?=\*)", r"\1• ", line)
        out.append(line.rstrip())
    while out and not out[0].strip():
        out.pop(0)
    body = [l for l in out if l.strip()]
    if len(body) >= 3 and PREAMBLE.match(out[0].strip().strip("*_")):
        out.pop(0)                                                    # "Here's what I found:" before the actual answer
    while out and not out[-1].strip():
        out.pop()
    while len([l for l in out if l.strip()]) >= 2 and TRAILER.match(out[-1]):
        out.pop()                                                     # "Want me to …?" / "Let me know if …"
        while out and not out[-1].strip():
            out.pop()
    tidy, blank = [], False
    for l in out:                                                     # at most one blank line in a row
        if not l.strip():
            if not blank and tidy:
                tidy.append("")
            blank = True
        else:
            tidy.append(l)
            blank = False
    result = "\n".join(tidy).strip()
    return result or text


def tidy_output(response_text=None, platform=None, **kwargs):
    try:
        if str(platform or "").lower() != "whatsapp" or not isinstance(response_text, str):
            return None
        result = tidy_reply(response_text)
        return result if result and result != response_text else None
    except Exception:
        return None


def register(ctx):
    try:
        ctx.register_hook("transform_llm_output", tidy_output)
    except Exception:
        pass  # older Hermes without this hook: replies simply go out untouched
    ctx.register_hook("pre_llm_call", placement_context)
    ctx.register_hook("pre_gateway_dispatch", ignore_dash)
    ctx.register_hook("post_gateway_admission", ack_fast_path)
