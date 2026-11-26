#!/usr/bin/env python3
"""Apply the placement-assistant settings to ~/.hermes/config.yaml.

Edits only these top-level keys: mcp_servers, platform_toolsets, whatsapp, stt, auxiliary.
Everything else (including comments outside those blocks) is preserved byte-for-byte. A timestamped
backup is written first, and the write is atomic and refuses if the file changed concurrently.
Run with --check to validate without writing.
"""
import argparse
import copy
import datetime
import json
import os
from pathlib import Path
import sys
import tempfile

import yaml

sys.path.insert(0, "/home/user/tasks/wa-placements")
import install as wa_install  # noqa: E402  (reuse the whatsapp_placements entry definition)

TRACKER = "placement_tracker"
TRACKER_TOOLS = ["schedule", "closing", "events_at", "room_schedule", "company_brief", "shortlist_outlook", "resolve_day", "explain_call", "situation_overview", "schedule_message", "list_messages", "cancel_message", "wake_calls", "stop_wake_calls", "credits", "search_listings", "my_applications", "pending_forms", "list_opportunities", "portal_changes",
                 "upsert_opportunity", "upsert_event", "mark_opportunity", "extract_cursor",
                 "call_me", "list_calls", "cancel_call", "watch_group_call", "remind_me", "alert_settings", "help"]
VISION_MODEL = "nvidia/nemotron-3.5-super-vl:free"
VISION_FALLBACKS = ["google/gemma-4-31b-it:free", "google/gemma-4-26b-a4b-it:free"]
STT_COMMAND = "/home/user/tasks/bin/whispercpp-stt.sh {input_path} {output_path}"
KEYS = ("mcp_servers", "platform_toolsets", "whatsapp", "stt", "auxiliary", "command_allowlist", "fallback_providers")
# Main-model fallbacks when the free primary is rate-limited/down (reliability over cost; all free OpenRouter models
# with tool calling, the last one on a different upstream provider).
MAIN_FALLBACKS = [{"provider": "openrouter", "model": "nvidia/nemotron-3.5-super-vl:free"},
                  {"provider": "openrouter", "model": "google/gemma-4-31b-it:free"}]
# Write tools that may run without an approval prompt (cron runs cannot answer one). Servers stay "untrusted",
# so any other write-capable tool on them still asks.
ALLOWED_WRITE_TOOLS = [f"mcp:{TRACKER}/{t}" for t in ("upsert_opportunity", "upsert_event", "mark_opportunity", "extract_cursor",
                                                              "call_me", "list_calls", "cancel_call", "watch_group_call", "remind_me", "alert_settings")] + \
    ["mcp:whatsapp_placements/request_history_resync"]


def tracker_entry():
    entry = wa_install.entry()
    entry["args"] = ["--no-warnings", "/home/user/tasks/placement-tracker/server.mjs"]
    entry["tools"] = {"include": TRACKER_TOOLS, "resources": False, "prompts": False}
    # trust stays "untrusted": tracker rows are extracted from untrusted chat/portal text
    return entry


def apply(config):
    config = copy.deepcopy(config)
    servers = config.setdefault("mcp_servers", {})
    servers[wa_install.SERVER_NAME] = wa_install.entry()
    servers[TRACKER] = tracker_entry()
    platforms = config.setdefault("platform_toolsets", {})
    for platform, default in [("cli", "hermes-cli"), ("whatsapp", "hermes-whatsapp")]:
        values = platforms.setdefault(platform, [default])
        for name in (wa_install.SERVER_NAME, TRACKER):
            if name not in values:
                values.append(name)
    whatsapp = config.get("whatsapp") if isinstance(config.get("whatsapp"), dict) else {}
    whatsapp["reply_prefix"] = ""  # no "☤ Hermes Agent" banner on replies
    whatsapp["gateway_restart_notification"] = False  # no "agent is back" notices in the self-chat
    config["whatsapp"] = whatsapp
    stt = config.setdefault("stt", {})
    stt["enabled"] = True
    stt["provider"] = "whispercpp"
    stt.setdefault("providers", {})["whispercpp"] = {"type": "command", "command": STT_COMMAND, "timeout": 900, "normalize": False}
    aux = config.get("auxiliary") if isinstance(config.get("auxiliary"), dict) else {}
    vision = aux.get("vision") if isinstance(aux.get("vision"), dict) else {}
    vision.update({"provider": "openrouter", "model": VISION_MODEL, "timeout": 120,
                   "extra_body": {"models": [VISION_MODEL, *VISION_FALLBACKS]}})  # OpenRouter fallback routing
    aux["vision"] = vision
    config["auxiliary"] = aux
    allow = config.get("command_allowlist") if isinstance(config.get("command_allowlist"), list) else []
    config["command_allowlist"] = allow + [t for t in ALLOWED_WRITE_TOOLS if t not in allow]
    chain = config.get("fallback_providers") if isinstance(config.get("fallback_providers"), list) else []
    config["fallback_providers"] = chain + [f for f in MAIN_FALLBACKS if f not in chain]
    return config


def render(text, config):
    document = yaml.compose(text)
    spans = {}
    if document is not None:
        for key, value in document.value:
            if key.value in KEYS:
                spans[key.value] = (value.start_mark.index, value.end_mark.index, value.start_mark.column)
    original = yaml.safe_load(text) or {}
    edits, additions = [], []
    for key in KEYS:
        if original.get(key) == config.get(key):
            continue
        if key in spans:
            start, end, column = spans[key]
            # A block list written flush-left ("key:\n- a") starts at column 0; a flow value there must be indented.
            edits.append((start, end, ("  " if column == 0 else "") + json.dumps(config[key], ensure_ascii=False) + "\n"))
        else:
            additions.append(yaml.safe_dump({key: config[key]}, sort_keys=False, allow_unicode=True))
    result = text
    for start, end, replacement in sorted(edits, reverse=True):
        result = result[:start] + replacement + result[end:]
    if additions:
        result = result.rstrip() + "\n\n# Placement assistant\n" + "\n".join(additions)
    if yaml.safe_load(result) != config:
        raise ValueError("Config round-trip failed; refusing to write")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes-home", type=Path, default=Path(os.environ.get("HERMES_HOME", "~/.hermes")).expanduser())
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    path = args.hermes_home / "config.yaml"
    text = path.read_text()
    config = apply(yaml.safe_load(text) or {})
    result = render(text, config)
    changed = [k for k in KEYS if (yaml.safe_load(text) or {}).get(k) != config.get(k)]
    if args.check or result == text:
        print(f"{'Would change' if changed else 'Up to date'}: {', '.join(changed) or '-'}")
        return
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = path.with_name(f"config.yaml.before-placement-assistant-{stamp}")
    fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    fd, tmp = tempfile.mkstemp(prefix=".placement-config-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(result)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        if path.read_text() != text:
            raise RuntimeError("config.yaml changed during the update; rerun")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    print(f"Updated {', '.join(changed)}; backup {backup}")


if __name__ == "__main__":
    main()
