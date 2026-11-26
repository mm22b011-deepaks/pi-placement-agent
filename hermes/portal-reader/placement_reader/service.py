"""Shared bounded read operations exposed by the CLI and MCP."""

from __future__ import annotations

import time

from .client import Portal
from .policy import PortalError


def bounds(limit: int, offset: int, maximum: int):
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= maximum:
        raise PortalError(f"limit must be an integer between 1 and {maximum}.")
    if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= 10_000_000:
        raise PortalError("offset must be a nonnegative integer, at most 10000000.")


class Service:
    def __init__(self, portal: Portal):
        self.portal = portal

    def status(self) -> dict:
        report = self.portal.store.meta("last_sync")
        return {"read_only": True, "authenticated_in_this_process": self.portal.authenticated,
                "login_action_reviewed": bool(self.portal.policy.login_action),
                "reviewed_read_paths": sorted(self.portal.policy.rules),
                "cached_pages": self.portal.store.pages(1)["total"],
                "last_sync_at": report.get("fetched_at") if report else None,
                "credentials": "Loaded only inside runtime login; never returned or persisted.",
                "coverage_verified": False,
                "note": "Strict policy blocks unknown routes. Authenticated IITM portal coverage is not yet verified."}

    def pages(self, limit: int = 30, offset: int = 0) -> dict:
        bounds(limit, offset, 100)
        return self.portal.store.pages(limit, offset)

    def search(self, query: str, limit: int = 20, offset: int = 0) -> dict:
        bounds(limit, offset, 100)
        return self.portal.store.search(query, limit, offset)

    def read(self, url: str, limit: int = 12000, offset: int = 0,
             refresh: bool = False, offline: bool = False) -> dict:
        bounds(limit, offset, 50000)
        doc = self.portal.document(url, refresh=refresh, offline=offline)
        text = doc["text"]
        return {"url": doc["url"], "title": doc["title"], "kind": doc["kind"],
                "text": text[offset:offset + limit], "characters": len(text), "offset": offset,
                "next_offset": offset + limit if offset + limit < len(text) else None,
                "links": doc["links"][:100], "total_links": len(doc["links"]),
                "table_count": len(doc["tables"]), "fetched_at": doc["fetched_at"],
                "age_seconds": round(time.time() - doc["fetched_at"]), "cached": doc["cached"]}

    def links(self, url: str, limit: int = 50, offset: int = 0, offline: bool = True) -> dict:
        bounds(limit, offset, 100)
        doc = self.portal.document(url, offline=offline)
        return {"url": doc["url"], "items": doc["links"][offset:offset + limit],
                "total": len(doc["links"]), "offset": offset}

    def table(self, url: str, index: int = 0, limit: int = 30, offset: int = 0,
              offline: bool = True) -> dict:
        bounds(limit, offset, 100)
        if isinstance(index, bool) or not isinstance(index, int) or index < 0:
            raise PortalError("Table index must be a nonnegative integer.")
        doc = self.portal.document(url, offline=offline)
        if index >= len(doc["tables"]):
            raise PortalError("Table index is outside the available tables.")
        rows = doc["tables"][index]
        return {"url": doc["url"], "index": index, "rows": rows[offset:offset + limit],
                "total_rows": len(rows), "offset": offset}

    def coverage(self) -> dict:
        return self.portal.store.meta("last_sync") or {"coverage": "No sync has completed.", "verified": False}

    def sync(self, max_pages: int = 100) -> dict:
        if isinstance(max_pages, bool) or not isinstance(max_pages, int):
            raise PortalError("max_pages must be an integer.")
        return self.portal.sync(max_pages=max_pages)

    def profiles(self, ids: str = "") -> dict:
        """Profile popups (CTC per program, location, eligibility, bond, test info) for comma-separated profile ids."""
        from . import extract
        out = {}
        for pid in [x.strip() for x in ids.split(",") if x.strip()][:60]:
            if not pid.isdigit():
                continue
            try:
                out[pid] = extract.profile(self.portal.json_html(f"/getprofileinfopopup?profileid={pid}"))
            except Exception as e:  # one bad profile must not lose the others
                out[pid] = {"error": str(e)[:200]}
        return {"fetched_at": time.time(), "profiles": out}

    def snapshot(self, max_company_pages: int = 15) -> dict:
        """Fresh structured rows from the applied list, all companies (all pages) and my tests/PPTs."""
        from urllib.parse import parse_qsl, urlsplit
        from . import extract
        get = lambda path: self.portal.document(path, refresh=True)
        applied_doc, tests_doc = get("/students-applied-companies"), get("/students-my-test-ppt")
        all_tests_doc = get("/students-all-test-ppt")
        rows, seen, queue, credits = [], set(), ["/students-all-companies"], {}
        while queue and len(seen) < max_company_pages:
            doc = get(queue.pop(0))
            if doc["url"] in seen:
                continue
            seen.add(doc["url"])
            credits = credits or extract.credit_summary(doc)
            rows += extract.companies(doc)
            for link in doc["links"]:
                u = urlsplit(link["url"])
                q = dict(parse_qsl(u.query))
                if u.path == "/students-all-companies" and set(q) == {"page"} and link["url"] not in seen and link["url"] not in queue:
                    queue.append(link["url"])
        unique = {(r["company"].lower(), r["role"].lower()): r for r in rows}
        return {"fetched_at": time.time(), "applied": extract.applied(applied_doc), "companies": list(unique.values()),
                "tests": extract.tests(tests_doc), "all_tests": extract.tests(all_tests_doc), "company_pages": len(seen),
                "credits": credits}
