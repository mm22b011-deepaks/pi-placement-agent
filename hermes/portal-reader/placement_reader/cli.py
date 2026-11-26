from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .client import Portal
from .policy import DEFAULT_POLICY, Policy, PortalError
from .service import Service
from .store import DEFAULT_STATE, Store


def parser():
    p = argparse.ArgumentParser(description="Read-only IITM placement portal CLI and MCP server")
    p.add_argument("--policy", type=Path, default=DEFAULT_POLICY)
    p.add_argument("--state-dir", type=Path, default=DEFAULT_STATE)
    sub = p.add_subparsers(dest="command", required=True)
    for name in ("status", "inspect", "login", "coverage", "mcp", "mcp-config", "snapshot"):
        sub.add_parser(name)
    sub.add_parser("verify-setup", help="Regenerate the setup report from actual recorded evidence")
    install = sub.add_parser("install-hermes", help="Register the MCP server in Hermes' config")
    install.add_argument("--config", type=Path)
    doctor = sub.add_parser("doctor", help="Check local prerequisites; optional public network check")
    doctor.add_argument("--network", action="store_true")
    for name in ("pages", "search", "read", "links", "table"):
        sp = sub.add_parser(name)
        if name == "search":
            sp.add_argument("query")
        if name in {"read", "links", "table"}:
            sp.add_argument("url")
            sp.add_argument("--offline", action="store_true", default=name in {"links", "table"})
            if name in {"links", "table"}:
                sp.add_argument("--online", dest="offline", action="store_false")
        if name == "table":
            sp.add_argument("--index", type=int, default=0)
        if name == "read":
            sp.add_argument("--refresh", action="store_true")
        sp.add_argument("--limit", type=int, default=12000 if name == "read" else 30)
        sp.add_argument("--offset", type=int, default=0)
    prof = sub.add_parser("profiles", help="Profile popups (CTC, location, eligibility) for profile ids")
    prof.add_argument("ids", help="Comma-separated profile ids (max 60)")
    sync = sub.add_parser("sync", help="Refresh reviewed linked reads and record coverage gaps")
    sync.add_argument("--max-pages", type=int, default=100)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    portal = None
    try:
        if args.command == "verify-setup":
            import runpy
            from .policy import ROOT
            import os
            namespace = runpy.run_path(str(ROOT / "scripts/verify_hermes_setup.py"))
            return namespace["main"](["--home", str(Path(os.environ.get("HERMES_HOME", Path.home() / ".hermes"))), "--write-report"])
        elif args.command in {"install-hermes", "mcp-config"}:
            from .install import config_snippet, install
            if args.command == "mcp-config":
                print(config_snippet())
                return 0
            result = install(args.config)
        else:
            portal = Portal(Policy(args.policy), Store(args.state_dir))
            service = Service(portal)
            if args.command == "mcp":
                from .mcp import run
                run(service)
                return 0
            elif args.command == "doctor":
                import importlib.util
                result = {**service.status(), "pdf_extraction_installed": bool(importlib.util.find_spec("pypdf")),
                          "python": sys.executable, "credential_values_read": False,
                          "network_checked": bool(args.network)}
                if args.network:
                    try:
                        result["public_login_inspection"] = portal.inspect()
                    except PortalError as e:
                        result["network_error"] = str(e)
                    result["network_ok"] = "network_error" not in result
            elif args.command in {"inspect", "login"}:
                result = getattr(portal, args.command)()
            else:
                kwargs = {k: v for k, v in vars(args).items() if k not in {"command", "policy", "state_dir"}}
                result = getattr(service, args.command)(**kwargs)
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 1 if args.command == "doctor" and result.get("network_ok") is False else 0
    except PortalError as e:
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    except Exception:
        print(json.dumps({"error": "Operation failed; details withheld to protect private data."}), file=sys.stderr)
        return 1
    finally:
        if portal:
            portal.close()


if __name__ == "__main__":
    raise SystemExit(main())
