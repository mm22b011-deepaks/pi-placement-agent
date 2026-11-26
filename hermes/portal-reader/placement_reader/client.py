"""HTTP reader. There is deliberately no public request/POST/browser action API."""

from __future__ import annotations

import io
import json
import logging
import os
import re
import time
from collections import deque
from pathlib import Path
from urllib.parse import parse_qsl, urljoin, urlsplit

import requests

from .parse import login_form, page_document, soup
from .policy import FORBIDDEN_QUERY, Policy, PolicyError, PortalError, canonical_url
from .store import Store

MAX_BYTES = 20 * 1024 * 1024
REDIRECTS = {301, 302, 303, 307, 308}


def credentials() -> tuple[str, str]:
    """Runtime only. Never print, return to a tool, persist, or interpolate secrets."""
    from dotenv import dotenv_values

    try:
        values = dotenv_values(Path.home() / ".env", interpolate=False)
        user = os.environ.get("PLACEMENT_USER") or values.get("PLACEMENT_USER")
        password = os.environ.get("PLACEMENT_PASS") or values.get("PLACEMENT_PASS")
    except Exception:
        raise PortalError("Unable to load placement credentials at runtime.") from None
    if not user or not password:
        raise PortalError("PLACEMENT_USER and PLACEMENT_PASS must be configured in ~/.env or the environment.")
    return user, password


def safe_link(value: str, base: str) -> str | None:
    try:
        url = canonical_url(value, base)
        if any(FORBIDDEN_QUERY.search(k) for k, _ in parse_qsl(urlsplit(url).query)):
            return None
        return url
    except (PolicyError, ValueError):
        return None


class Portal:
    def __init__(self, policy: Policy, store: Store, *, session=None, ttl: int = 300):
        self.policy, self.store = policy, store
        self.session = session or requests.Session()
        self.session.trust_env = False  # No implicit proxies, .netrc credentials, or HTTP tracing.
        self.session.headers.update({"User-Agent": "IITM-Placement-Reader/0.1 (read-only)",
                                     "Accept": "text/html,application/json,application/pdf;q=0.9,*/*;q=0.5"})
        self.ttl = ttl
        self.authenticated = False
        self._secrets = ()
        self._last_request = 0.0
        for name in ("requests", "urllib3"):
            logging.getLogger(name).setLevel(logging.CRITICAL)

    def close(self):
        self.session.close()
        self.store.close()

    def _redact(self, value):
        if isinstance(value, str):
            for secret in self._secrets:
                value = value.replace(secret, "[redacted]")
            return value
        if isinstance(value, list):
            return [self._redact(v) for v in value]
        if isinstance(value, dict):
            return {k: self._redact(v) for k, v in value.items()}
        return value

    def _fetch(self, method: str, value: str, *, login: bool = False, data=None):
        url = self.policy.request(method, value, login=login)
        for _ in range(6):
            # Redirect targets are checked before sending either cookies or a request.
            self.policy.request(method, url, login=login)
            delay = 0.3 - (time.monotonic() - self._last_request)
            if delay > 0:
                time.sleep(delay)
            try:
                with self.session.request(method, url, data=data, timeout=(10, 40),
                                          allow_redirects=False, stream=True) as response:
                    self._last_request = time.monotonic()
                    if response.status_code in REDIRECTS:
                        target = canonical_url(urljoin(url, response.headers.get("Location", "")))
                        if method == "POST":
                            # Never forward a credential-bearing body across a 307/308.
                            if response.status_code not in {301, 302, 303}:
                                raise PortalError("Authentication body redirect blocked.")
                            method, data, login = "GET", None, False
                        url = self.policy.read_url(target)
                        continue
                    if response.status_code in {401, 403}:
                        self.authenticated = False
                        raise PortalError("Portal authentication is required or access was denied.")
                    if response.status_code >= 400:
                        raise PortalError(f"Portal returned HTTP {response.status_code}.")
                    payload = bytearray()
                    for block in response.iter_content(65536):
                        payload.extend(block)
                        if len(payload) > MAX_BYTES:
                            raise PortalError("Portal response exceeds the 20 MiB read limit.")
                    content_type = response.headers.get("Content-Type", "").lower()
                    encoding = response.encoding or "utf-8"
                    return url, content_type, bytes(payload), encoding
            except requests.RequestException:
                raise PortalError("Portal connection failed. Check network/DNS and retry; details withheld to protect credentials.") from None
        raise PortalError("Too many portal redirects.")

    def inspect(self) -> dict:
        """Read public login metadata without opening ~/.env or authenticating."""
        url, _, body, encoding = self._fetch("GET", self.policy.login_page)
        html = body.decode(encoding, errors="replace")
        document = self._document(html, url)
        form = login_form(html)
        candidate = safe_link(form.get("action") or url, url) if form else None
        # Script sources are metadata only; they are never executed or fetched automatically.
        return {"url": url, "forms": document["forms"], "scripts": document["scripts"],
                "candidate_login_action": candidate,
                "configured_login_action": self.policy.login_action,
                "html_login_supported": bool(form and form.get("method", "get").lower() == "post"),
                "note": "AJAX/JavaScript login requires a site-specific reviewed adapter. No credentials loaded."}

    def login(self) -> dict:
        if self.authenticated:
            return {"authenticated": True, "session": "memory only"}
        if not self.policy.login_action:
            raise PortalError("Login action is unverified. Run inspect and review portal-policy.json before authenticating.")
        url, _, body, encoding = self._fetch("GET", self.policy.login_page)
        html = body.decode(encoding, errors="replace")
        form = login_form(html)
        if form is None or form.get("method", "get").lower() != "post":
            raise PortalError("A single HTML POST login form was not found. A reviewed site-specific login adapter is required.")
        action = canonical_url(form.get("action") or url, url)
        if action != self.policy.login_action:
            raise PortalError("Login action changed or is unreviewed; authentication blocked.")
        password_fields = form.select('input[type="password"][name]')
        user_fields = [e for e in form.select("input[name]")
                       if e.get("type", "text").lower() in {"text", "email"}]
        reviewed_fields = self.policy.login_fields
        if reviewed_fields:
            allowed_names = {reviewed_fields["username"], *reviewed_fields["ignored_inputs"]}
            if (any(e["name"] not in allowed_names for e in user_fields)
                    or len(password_fields) != 1
                    or password_fields[0]["name"] != reviewed_fields["password"]):
                raise PortalError("Reviewed login fields changed; authentication blocked.")
            user_fields = [e for e in user_fields if e["name"] == reviewed_fields["username"]]
        if len(password_fields) != 1 or len(user_fields) != 1:
            raise PortalError("Ambiguous login fields; a reviewed site-specific login adapter is required.")
        if form.select('input[type="file"],input[name="_method"]'):
            raise PortalError("Unexpected login form controls blocked.")
        hidden_fields = form.select('input[type="hidden"][name]')
        data = {e["name"]: e.get("value", "") for e in hidden_fields}
        if len(data) != len(hidden_fields):
            raise PortalError("Duplicate hidden login fields blocked.")
        # Hidden form controls may only provide CSRF/nonces, not arbitrary operations/URLs.
        if reviewed_fields:
            if set(data) != set(reviewed_fields["csrf"]) or any(not value for value in data.values()):
                raise PortalError("Reviewed login CSRF fields changed or are missing; authentication blocked.")
        elif any(not re.fullmatch(r".*(?:csrf|nonce|xsrf|authenticity).*", k, re.I) for k in data):
            raise PortalError("Unreviewed hidden login field blocked; a site-specific adapter is required.")
        user, password = credentials()
        self._secrets = (user, password)
        data[user_fields[0]["name"]] = user
        data[password_fields[0]["name"]] = password
        try:
            result_url, _, result, result_encoding = self._fetch("POST", action, login=True, data=data)
        finally:
            data.clear()
            user = password = None
        result_html = result.decode(result_encoding, errors="replace")
        parsed = soup(result_html)
        marker = parsed.select_one("a[href*='logout'],a[href*='signout'],form[action*='logout']")
        if login_form(result_html) is not None or marker is None:
            raise PortalError("Login was not confirmed. No automatic credential retry was attempted.")
        self.authenticated = True
        self.store.put(self._document(result_html, result_url))
        return {"authenticated": True, "landing_url": result_url, "session": "memory only"}

    def _document(self, html: str, url: str) -> dict:
        doc = page_document(html, url, self.policy)
        # Filter sensitive URL parameters even on blocked links and unexecuted form/script metadata.
        doc["links"] = [e for e in doc["links"] if safe_link(e["url"], url)]
        for form in doc["forms"]:
            form["action"] = safe_link(form["action"] or url, url) or "[blocked]"
        doc["scripts"] = [v for source in doc["scripts"] if (v := safe_link(source, url))]
        return self._redact(doc)

    def json_html(self, value: str) -> str:
        """Reviewed GET endpoint that returns JSON-wrapped HTML (e.g. the All Companies profile popup)."""
        self.login()
        _url, content_type, payload, encoding = self._fetch("GET", value)
        if "json" not in content_type:
            raise PortalError("Expected a JSON response from this endpoint.")
        try:
            value = json.loads(payload.decode(encoding, errors="replace"))
        except ValueError:
            raise PortalError("Malformed JSON response.") from None
        if not isinstance(value, str):
            raise PortalError("Unexpected JSON shape.")
        return value

    def document(self, value: str, *, refresh: bool = False, offline: bool = False, public: bool = False) -> dict:
        url = self.policy.read_url(value)
        cached = self.store.get(url)
        if cached and (offline or (not refresh and time.time() - cached["fetched_at"] < self.ttl)):
            return {**cached, "cached": True}
        if offline:
            raise PortalError("Page is not present in the local cache.")
        if not public:
            self.login()
        result_url, content_type, payload, encoding = self._fetch("GET", url)
        if "application/pdf" in content_type or payload.startswith(b"%PDF-"):
            try:
                from pypdf import PdfReader
            except ImportError:
                raise PortalError("Install the optional pdf extra to extract this attachment.") from None
            try:
                pdf = PdfReader(io.BytesIO(payload))
                if len(pdf.pages) > 500:
                    raise PortalError("PDF exceeds the 500 page extraction limit.")
                text = "\n\n".join((p.extract_text() or "") for p in pdf.pages)
            except PortalError:
                raise
            except Exception:
                raise PortalError("Unable to extract this PDF attachment.") from None
            doc = {"url": result_url, "title": urlsplit(result_url).path.rsplit("/", 1)[-1],
                   "text": text, "kind": "pdf", "links": [], "forms": [], "scripts": [], "tables": []}
        elif "html" in content_type or payload.lstrip().startswith((b"<!", b"<html", b"<HTML")):
            html = payload.decode(encoding, errors="replace")
            if login_form(html) is not None and not public:
                self.authenticated = False
                raise PortalError("Session expired or login page returned. Start a new session; no automatic retry was attempted.")
            doc = self._document(html, result_url)
        elif "text/plain" in content_type:
            doc = {"url": result_url, "title": urlsplit(result_url).path,
                   "text": payload.decode(encoding, errors="replace"), "kind": "text",
                   "links": [], "forms": [], "scripts": [], "tables": []}
        else:
            raise PortalError("Unsupported response type. No executable or arbitrary binary content is returned.")
        doc = self._redact(doc)
        self.store.put(doc)
        return {**doc, "fetched_at": self.store.get(result_url)["fetched_at"], "cached": False}

    def sync(self, *, seeds: list[str] | None = None, max_pages: int = 100) -> dict:
        if not 1 <= max_pages <= 1000:
            raise PortalError("max_pages must be between 1 and 1000.")
        self.login()
        # Include cached landing pages so a redirect from /students does not hide navigation.
        starts = seeds or [self.policy.login_page] + [r["url"] for r in self.store.pages(1000)["items"]]
        queue, seen, fetched, failures, blocked, form_pages = deque(starts), set(), [], [], set(), set()
        while queue and len(seen) < max_pages:
            url = queue.popleft()
            if url in seen:
                continue
            seen.add(url)
            try:
                doc = self.document(url, refresh=True)
            except PortalError as e:
                failures.append({"url": url, "error": str(e)})
                continue
            fetched.append({"url": doc["url"], "characters": len(doc["text"])})
            if doc["forms"] or doc["scripts"]:
                form_pages.add(doc["url"])
            for link in doc["links"]:
                if link["readable"]:
                    if link["url"] not in seen:
                        queue.append(link["url"])
                else:
                    blocked.add(link["url"])
        report = {"fetched_at": time.time(), "fetched": fetched, "failures": failures,
                  "unreviewed_or_mutating_links": sorted(blocked), "remaining": len(set(queue) - seen),
                  "pages_with_forms_or_scripts": sorted(form_pages),
                  "coverage": "Reviewed linked HTML/text/PDF reads only; forms and JavaScript are never executed. Full portal coverage has not been verified."}
        self.store.meta("last_sync", report)
        return report
