"""Local, explicit Hermes configuration installer, never an MCP tool."""

from __future__ import annotations

import json
import errno
import os
import sys
import tempfile
from pathlib import Path

from .policy import ROOT, PortalError

SERVER_NAME = "iitm_placement"


def server_entry():
    return {"command": sys.executable, "args": [str(ROOT / "placement"), "mcp"],
            "timeout": 600, "connect_timeout": 30,
            "tools": {"include": ["status", "pages", "search", "read", "links", "table", "sync", "coverage"]}}


def config_snippet() -> str:
    # JSON is valid YAML; avoid an extra dependency for previewing configuration.
    return json.dumps({"mcp_servers": {SERVER_NAME: server_entry()}}, indent=2)


def _replace_section(original: str, name: str, value, yaml) -> str:
    """Replace one top-level YAML section; preserve all other source text."""
    replacement = yaml.safe_dump({name: value}, sort_keys=False)
    node = yaml.compose(original)
    existing = next(((key, child) for key, child in node.value if key.value == name), None) if node else None
    if existing:
        key, child = existing
        return original[:key.start_mark.index] + replacement + original[child.end_mark.index:].lstrip("\n")
    return original.rstrip() + ("\n\n" if original.strip() else "") + replacement


def _proposed_config(original: str, yaml) -> tuple[str, bool]:
    data = yaml.safe_load(original) or {}
    if not isinstance(data, dict):
        raise PortalError("Hermes config must be a mapping; no changes made.")
    servers = data.get("mcp_servers") or {}
    if not isinstance(servers, dict):
        raise PortalError("Hermes mcp_servers must be a mapping; no changes made.")
    entry = server_entry()
    if SERVER_NAME in servers and servers[SERVER_NAME] != entry:
        raise PortalError("An iitm_placement server already exists with different settings; no changes made.")
    new, expected = original, dict(data)
    if SERVER_NAME not in servers:
        servers = {**servers, SERVER_NAME: entry}
        expected["mcp_servers"] = servers
        new = _replace_section(new, "mcp_servers", servers, yaml)

    # Registering an MCP server and allowing it in a platform are separate in Hermes.
    # Default platform bundles discover MCP tools automatically. Explicit CLI lists
    # need this server's alias added, without narrowing or changing other platforms.
    platforms = data.get("platform_toolsets")
    enabled_cli = False
    if platforms is not None:
        if not isinstance(platforms, dict):
            raise PortalError("Hermes platform_toolsets must be a mapping; no changes made.")
        cli = platforms.get("cli")
        if cli is not None:
            if not isinstance(cli, list) or not all(isinstance(t, str) for t in cli):
                raise PortalError("Hermes CLI toolsets must be a list of names; no changes made.")
            if SERVER_NAME not in cli and f"mcp-{SERVER_NAME}" not in cli:
                platforms = {**platforms, "cli": [*cli, SERVER_NAME]}
                expected["platform_toolsets"] = platforms
                new = _replace_section(new, "platform_toolsets", platforms, yaml)
                enabled_cli = True
    if yaml.safe_load(new) != expected:
        raise PortalError("Could not preserve Hermes settings; no changes made.")
    return new, enabled_cli


def install(config: Path | None = None) -> dict:
    try:
        import yaml
    except ImportError:
        raise PortalError("PyYAML is required by install-hermes (optional setup extra).") from None
    config = config or Path(os.environ.get("HERMES_HOME", Path.home() / ".hermes")) / "config.yaml"
    try:
        original = config.read_text() if config.exists() else ""
        new, enabled_cli = _proposed_config(original, yaml)
        if new == original:
            return {"installed": True, "changed": False, "config": str(config)}
        config.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=".placement-config-", dir=config.parent)
        try:
            with os.fdopen(fd, "w") as stream:
                stream.write(new)
                stream.flush()
                os.fsync(stream.fileno())
            # A concurrent edit must not be silently replaced.
            if (config.read_text() if config.exists() else "") != original:
                raise PortalError("Hermes config changed during installation; no changes made.")
            os.replace(temporary, config)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    except PortalError:
        raise
    except OSError as error:
        if error.errno in {errno.EACCES, errno.EPERM, errno.EROFS}:
            raise PortalError("Hermes global config is outside this session's writable area. Run ./placement install-hermes in your regular terminal.") from None
        raise PortalError("Hermes config could not be written; no changes made.") from None
    except yaml.YAMLError:
        raise PortalError("Hermes config is not valid YAML; no changes made.") from None
    return {"installed": True, "changed": True, "config": str(config),
            "enabled_for_cli": enabled_cli,
            "next": "Restart Hermes to discover the eight read-only tools."}
