"""Dependency-free, newline-delimited JSON-RPC MCP stdio transport.

Only read tools exist. No URL policy edits, credential arguments, arbitrary HTTP,
shell commands, UI actions, or configuration writes are exposed over MCP.
"""

from __future__ import annotations

import json
import sys

from .policy import PortalError

PROTOCOL = "2024-11-05"
SUPPORTED_PROTOCOLS = {PROTOCOL, "2025-03-26", "2025-06-18", "2025-11-25"}


def prop(kind: str, description: str, **options):
    return {"type": kind, "description": description, **options}


PAGING = {"limit": prop("integer", "Maximum results per call", minimum=1, maximum=100),
          "offset": prop("integer", "Result offset", minimum=0, maximum=10000000)}
URL = prop("string", "Exact reviewed portal URL/path, usually copied from pages or links")
OFFLINE = prop("boolean", "Use only the local cache (default true for links and table)")
TOOLS = {
    "status": ("Check read-only mode, reviewed routes, cache and session status; does not load credentials.", {}),
    "pages": ("List cached portal pages with URLs, titles, sizes and fetch times.", PAGING),
    "search": ("Search all cached placement content using literal AND words. Sync first for fresh content.",
               {"query": prop("string", "Literal search words", minLength=1, maxLength=1000), **PAGING}),
    "read": ("Read a reviewed portal page or PDF as paginated text. Cache TTL is 5 minutes. Authentication happens only when a network read needs it.",
             {"url": URL, "limit": prop("integer", "Character limit", minimum=1, maximum=50000),
              "offset": PAGING["offset"], "refresh": prop("boolean", "Refresh from portal"), "offline": OFFLINE}),
    "links": ("List paginated discovered portal links and whether each route is reviewed for reads.",
              {"url": URL, **PAGING, "offline": OFFLINE}),
    "table": ("Read a table from a portal page as structured rows, using zero-based table index.",
              {"url": URL, "index": prop("integer", "Zero-based table index", minimum=0), **PAGING, "offline": OFFLINE}),
    "sync": ("Refresh reviewed linked portal pages into the private local search index. Never submits portal forms or executes JavaScript. Returns coverage gaps.",
             {"max_pages": prop("integer", "Maximum pages to visit", minimum=1, maximum=1000)}),
    "coverage": ("Read the last sync report, including blocked links, failures and unvisited pages. Full authenticated portal coverage has not been verified.", {}),
}


def definitions():
    result = []
    for name, (description, properties) in TOOLS.items():
        required = [p for p in ("url", "query") if p in properties]
        result.append({"name": name, "description": description,
                       "inputSchema": {"type": "object", "properties": properties,
                                       "required": required, "additionalProperties": False},
                       "annotations": {"readOnlyHint": True, "destructiveHint": False,
                                       "idempotentHint": True, "openWorldHint": True}})
    return result


def validate_arguments(name, arguments):
    if name not in TOOLS or not isinstance(arguments, dict):
        raise PortalError("Unknown tool or invalid arguments.")
    properties = TOOLS[name][1]
    if arguments.keys() - properties.keys():
        raise PortalError("Unexpected tool arguments.")
    for key, spec in properties.items():
        if key not in arguments:
            if key in {"url", "query"}:
                raise PortalError("Required tool argument missing.")
            continue
        value = arguments[key]
        kind = spec["type"]
        if ((kind == "integer" and (not isinstance(value, int) or isinstance(value, bool)))
                or (kind == "boolean" and not isinstance(value, bool))
                or (kind == "string" and not isinstance(value, str))):
            raise PortalError("Invalid tool argument type.")
        if kind == "integer" and not spec.get("minimum", 0) <= value <= spec.get("maximum", 10000000):
            raise PortalError("Tool argument outside permitted bounds.")
        if kind == "string" and not spec.get("minLength", 0) <= len(value) <= spec.get("maxLength", 4096):
            raise PortalError("Tool argument outside permitted bounds.")


def dispatch(service, message):
    """Return one JSON-RPC result/error. Notifications deliberately produce no output."""
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}
    if "id" not in message:
        return None
    request_id, method, params = message["id"], message.get("method"), message.get("params", {})
    try:
        if not isinstance(params, dict):
            raise PortalError("Invalid request parameters.")
        if method == "initialize":
            requested = params.get("protocolVersion", PROTOCOL)
            result = {"protocolVersion": requested if requested in SUPPORTED_PROTOCOLS else PROTOCOL,
                      "capabilities": {"tools": {"listChanged": False}},
                      "serverInfo": {"name": "iitm-placement-reader", "version": "0.1.0"},
                      "instructions": "Read-only placement reader. Use status, sync, pages/search, then read/table. Check coverage gaps. Never claim complete portal coverage."}
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": definitions()}
        elif method == "tools/call":
            try:
                name, arguments = params.get("name"), params.get("arguments", {})
                validate_arguments(name, arguments)
                value = getattr(service, name)(**arguments)
                result = {"content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}], "isError": False}
            except PortalError as e:
                result = {"content": [{"type": "text", "text": str(e)}], "isError": True}
            except Exception:
                result = {"content": [{"type": "text", "text": "Tool failed; diagnostic details withheld to protect private data."}], "isError": True}
        else:
            return {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": "Method not found"}}
    except PortalError as e:
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32602, "message": str(e)}}
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def run(service, input_stream=None, output_stream=None):
    source, destination = input_stream or sys.stdin, output_stream or sys.stdout
    while True:
        line = source.readline(1024 * 1024 + 1)
        if not line:
            break
        if len(line) > 1024 * 1024:
            # Stop rather than interpreting the remainder as a second request.
            break
        try:
            reply = dispatch(service, json.loads(line))
        except (ValueError, TypeError):
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        if reply is not None:
            destination.write(json.dumps(reply, ensure_ascii=False) + "\n")
            destination.flush()
