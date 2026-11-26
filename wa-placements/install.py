#!/usr/bin/env python3
"""Register the local MCP server without modifying Hermes source or credentials."""
import argparse
import datetime
import json
import os
from pathlib import Path
import tempfile

import yaml

HERE = Path(__file__).resolve().parent
SERVER_NAME = "whatsapp_placements"
TOOLS = ["placement_status", "list_placement_groups", "read_placement_messages", "search_placement_messages", "list_placement_invites", "placement_timeline", "get_placement_media", "request_history_resync"]


def entry():
    return {
        "command": "/opt/node/bin/node",
        "args": ["--no-warnings", str(HERE / "server.mjs")],
        "enabled": True,
        "protocol": "legacy",
        "timeout": 30,
        "connect_timeout": 15,
        "supports_parallel_tool_calls": True,
        "trust": "untrusted",
        "tools": {"include": TOOLS, "resources": False, "prompts": False},
        "sampling": {"enabled": False},
        "elicitation": {"enabled": False},
    }


def merge_config(text):
    config = yaml.safe_load(text) or {}
    if not isinstance(config, dict):
        raise ValueError("Hermes config must be a mapping")
    servers = config.setdefault("mcp_servers", {})
    if not isinstance(servers, dict):
        raise ValueError("mcp_servers must be a mapping")
    servers[SERVER_NAME] = entry()
    platforms = config.setdefault("platform_toolsets", {})
    if not isinstance(platforms, dict):
        raise ValueError("platform_toolsets must be a mapping")
    for platform, default in [("cli", "hermes-cli"), ("whatsapp", "hermes-whatsapp")]:
        values = platforms.setdefault(platform, [default])
        if not isinstance(values, list):
            raise ValueError(f"platform_toolsets.{platform} must be a list")
        if SERVER_NAME not in values:
            values.append(SERVER_NAME)
    if (yaml.safe_load(text) or {}) == config:
        return text
    # Replace just the affected YAML values using parser spans; preserve other settings/comments.
    document = yaml.compose(text)
    spans = {}
    if document is not None:
        for key, value in document.value:
            if key.value in ("mcp_servers", "platform_toolsets"):
                spans[key.value] = (value.start_mark.index, value.end_mark.index)
    edits = []
    additions = []
    for key in ("mcp_servers", "platform_toolsets"):
        if key in spans:
            start, end = spans[key]
            edits.append((start, end, json.dumps(config[key], ensure_ascii=False) + "\n"))
        else:
            additions.append(yaml.safe_dump({key: config[key]}, sort_keys=False, allow_unicode=True))
    result = text
    for start, end, replacement in sorted(edits, reverse=True):
        result = result[:start] + replacement + result[end:]
    if additions:
        result = result.rstrip() + "\n\n# Local placement-only WhatsApp MCP\n" + "\n".join(additions)
    if yaml.safe_load(result) != config:
        raise ValueError("Config round-trip failed; refusing to write")
    return result


def install(home, check=False):
    path = home / "config.yaml"
    original = path.read_text() if path.exists() else ""
    result = merge_config(original)
    if check:
        print(f"Config validated for {path}; MCP={SERVER_NAME}; no files changed.")
        return
    if original == result:
        print(f"MCP already registered in {path}")
        return
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.exists():
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        backup = home / f"config.yaml.before-placements-{stamp}"
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(original)
        print(f"Backup: {backup}")
    fd, temporary = tempfile.mkstemp(prefix=".placements-config-", dir=home)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(result)
            f.flush()
            os.fsync(f.fileno())
        # Don't replace edits made by another process since we read the config.
        if (path.read_text() if path.exists() else "") != original:
            raise RuntimeError("Hermes config changed during install; rerun the installer")
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print(f"Registered {SERVER_NAME} in {path}; restart Hermes or run /reload-mcp.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes-home", type=Path, default=Path(os.environ.get("HERMES_HOME", "~/.hermes")).expanduser())
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    install(args.hermes_home.expanduser().resolve(), args.check)
