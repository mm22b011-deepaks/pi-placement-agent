#!/usr/bin/env python3
"""Import one explicitly selected WhatsApp text export into an already allowed group."""
import argparse
from collections import Counter
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
import time
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
ROOTS = ("ROOT-M Placements 2026-27", "ROOT-I Placements 2026-27")
DATE = r"(?P<date>\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4})"
CLOCK = r"(?P<clock>\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?)"
HEADERS = [re.compile(rf"^{DATE},?\s+{CLOCK}\s+-\s+(?P<body>.*)$"),
           re.compile(rf"^\[{DATE},?\s+{CLOCK}\]\s*(?P<body>.*)$")]
INVITE = re.compile(r"(?:^|[^\w./@-])(?:https?://)?chat\.whatsapp\.com/([A-Za-z0-9]{20,24})(?![A-Za-z0-9_-])", re.IGNORECASE)
BIDI = str.maketrans("", "", "\u200e\u200f\ufeff")


def timestamp(date, clock, date_order, timezone):
    parts = re.split(r"[/.-]", date)
    if len(parts[0]) == 4:
        year, month, day = map(int, parts)
    else:
        first, second, year = map(int, parts)
        day, month = (first, second) if date_order == "dmy" else (second, first)
        if year < 100:
            year += 2000 if year < 70 else 1900
    clock = re.sub(r"\s+", " ", clock).strip().upper()
    if clock.endswith(("AM", "PM")):
        clock = re.sub(r"\s*(AM|PM)$", r" \1", clock)
        fmt = "%I:%M:%S %p" if clock.count(":") == 2 else "%I:%M %p"
    else:
        fmt = "%H:%M:%S" if clock.count(":") == 2 else "%H:%M"
    parsed = datetime.strptime(clock, fmt)
    return int(datetime(year, month, day, parsed.hour, parsed.minute, parsed.second, tzinfo=timezone).timestamp())


def parse_export(text, date_order="dmy", timezone="Asia/Kolkata"):
    zone = ZoneInfo(timezone)
    messages = []
    for line_number, line in enumerate(text.splitlines(), 1):
        line = line.lstrip("\u200e\u200f\ufeff")
        header_line = line.replace("\u202f", " ").replace("\u00a0", " ")
        match = next((m for pattern in HEADERS if (m := pattern.match(header_line))), None)
        if match:
            try:
                ts = timestamp(match["date"], match["clock"], date_order, zone)
            except ValueError as error:
                raise ValueError(f"Invalid date/time on line {line_number}; check --date-order dmy or mdy") from error
            body = match["body"]
            sender, sep, message = body.partition(": ")
            messages.append({"timestamp": ts, "sender": sender if sep else None, "text": message if sep else body})
        elif messages:
            messages[-1]["text"] += "\n" + line
        elif line.strip():
            raise ValueError(f"Unrecognized WhatsApp export header on line {line_number}; no messages imported")
    if not messages:
        raise ValueError("No dated WhatsApp messages found; expected an Android or iPhone text export")
    return messages


def import_export(jid, path, *, db_path=HERE / "data/placements.db", date_order="dmy", timezone="Asia/Kolkata"):
    path = Path(path).expanduser().resolve()
    db = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=rw", uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys=ON")
        # Validate scope BEFORE opening or inspecting the supplied export.
        group = db.execute("""SELECT g.* FROM groups g WHERE g.jid=? AND
            (g.root_name IN (?,?) OR (g.root_name IS NULL AND EXISTS
             (SELECT 1 FROM groups r WHERE r.jid=g.source_jid AND r.root_name IN (?,?))))""", (jid, *ROOTS, *ROOTS)).fetchone()
        if group is None:
            raise ValueError("Chat is outside the placement allowlist; import cannot add groups")
        capability = db.execute("SELECT value FROM status WHERE key='export_history_supported'").fetchone()
        if capability is None or json.loads(capability[0]) is not True:
            raise ValueError("Restart the updated collector first: sudo systemctl restart wa-bridge.service")
        named_paths = [path.name.translate(BIDI).casefold(), path.parent.name.translate(BIDI).casefold()]
        if path.suffix.lower() != ".txt" or not any(group["name"].translate(BIDI).casefold() in name for name in named_paths):
            raise ValueError(f"Use the text export for {group['name']!r}; the file or its parent folder must include that group name")
        if path.stat().st_size > 64 * 1024 * 1024:
            raise ValueError("Export exceeds 64 MiB")
        messages = parse_export(path.read_text(encoding="utf-8-sig"), date_order, timezone)
        duplicates = Counter()
        inserted = 0
        links = set()
        with db:
            for message in messages:
                digest = hashlib.sha256(json.dumps([jid, message["timestamp"], message["sender"], message["text"]], ensure_ascii=False).encode()).hexdigest()
                occurrence = duplicates[digest]
                duplicates[digest] += 1
                message_id = f"export:{digest}:{occurrence}"
                cursor = db.execute("""INSERT OR IGNORE INTO messages(jid,id,timestamp,sender,from_me,kind,text)
                    VALUES (?,?,?,?,0,'exported_text',?)""", (jid, message_id, message["timestamp"], message["sender"], message["text"]))
                inserted += cursor.rowcount
                # Root exports have the same authority as root history delivered by WhatsApp.
                if group["root_name"] in ROOTS:
                    for match in INVITE.finditer(message["text"]):
                        links.add(match[1])
                        db.execute("INSERT OR IGNORE INTO invites(code,source_jid,source_message_id) VALUES (?,?,?)", (match[1], jid, message_id))
            summary = {"jid": jid, "group": group["name"], "parsed": len(messages), "inserted": inserted,
                       "already_present": len(messages) - inserted, "root_invite_links": len(links),
                       "imported_at": int(time.time() * 1000), "date_order": date_order, "timezone": timezone}
            db.execute("INSERT OR REPLACE INTO status(key,value) VALUES ('last_export_import',?)", (json.dumps(summary),))
        return summary
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jid", help="An existing allowed group JID from the groups command")
    parser.add_argument("file", type=Path, help="That group's WhatsApp .txt export; unzip locally first if needed")
    parser.add_argument("--date-order", choices=["dmy", "mdy"], default="dmy")
    parser.add_argument("--timezone", default="Asia/Kolkata")
    args = parser.parse_args()
    try:
        result = import_export(args.jid, args.file, date_order=args.date_order, timezone=args.timezone)
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"Import failed: {error}\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
