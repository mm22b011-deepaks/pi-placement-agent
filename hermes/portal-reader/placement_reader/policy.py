"""A single, fail-closed boundary for every portal request, including redirects."""

from __future__ import annotations

import json
import re
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urljoin, urlsplit, urlunsplit

ORIGIN = "https://placement.example.edu"
ROOT = Path(__file__).resolve().parent.parent
DEFAULT_POLICY = ROOT / "portal-policy.json"


class PortalError(Exception):
    """Safe, credential-free user-facing error."""


class PolicyError(PortalError):
    pass


# Defense in depth: even a locally added route cannot expose common mutations.
MUTATION = re.compile(
    r"logout|logoff|signout|apply|application_submit|submit|withdraw|delete|remove|"
    r"update|upload|save|create|register|deregister|unregister|accept|reject|"
    r"confirm|cancel|reset|change|edit|setpassword|mark.?read|acknowledge|"
    r"toggle|subscribe|unsubscribe|payment|checkout", re.I
)
FORBIDDEN_QUERY = re.compile(
    r"action|operation|method|command|callback|redirect|return|next|url|"
    r"password|passwd|pass|token|secret|auth|csrf|session|cookie|key", re.I
)


def canonical_url(value: str, base: str = ORIGIN + "/students") -> str:
    if not isinstance(value, str) or len(value) > 4096 or any(ord(c) < 32 for c in value):
        raise PolicyError("Invalid portal URL.")
    u = urlsplit(urljoin(base, value))
    if u.scheme != "https" or u.netloc.lower() != "placement.example.edu" or u.username or u.password:
        raise PolicyError("Only the exact HTTPS placement portal origin is permitted.")
    path = u.path or "/"
    decoded = unquote(path)
    # No encoded separators, double encoding, traversal, or alternate URL interpretations.
    if decoded != path or "\\" in path or "//" in path or any(p in {".", ".."} for p in path.split("/")):
        raise PolicyError("Ambiguous portal path blocked.")
    try:
        pairs = parse_qsl(u.query, keep_blank_values=True, strict_parsing=True, max_num_fields=30)
    except ValueError:
        raise PolicyError("Invalid portal query.") from None
    if any(any(ord(c) < 32 for c in k + v) for k, v in pairs):
        raise PolicyError("Invalid portal query.")
    return urlunsplit(("https", "placement.example.edu", path, u.query, ""))


class Policy:
    def __init__(self, path: Path = DEFAULT_POLICY):
        try:
            self.data = json.loads(path.read_text())
            assert self.data["version"] == 1 and isinstance(self.data["reads"], list)
            self.login_page = canonical_url(self.data["login_page"])
            action = self.data.get("login_action")
            self.login_action = canonical_url(action) if action else None
            self.login_fields = self.data.get("login_fields")
            if self.login_fields is not None:
                fields = self.login_fields
                assert isinstance(fields, dict) and set(fields) == {"username", "password", "csrf", "ignored_inputs"}
                assert all(isinstance(fields[k], str) for k in ["username", "password"])
                assert all(isinstance(fields[k], list) for k in ["csrf", "ignored_inputs"])
                names = [fields["username"], fields["password"], *fields["csrf"], *fields["ignored_inputs"]]
                assert all(isinstance(n, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", n) for n in names)
                assert len(names) == len(set(names))
            self.rules = {}
            for rule in self.data["reads"]:
                url = canonical_url(rule["path"])
                assert not urlsplit(url).query
                assert isinstance(rule["query"], list) and all(isinstance(k, str) for k in rule["query"])
                self.rules[urlsplit(url).path] = set(rule["query"])
            assert urlsplit(self.login_page).path in self.rules
            if self.login_action:
                assert not urlsplit(self.login_action).query
        except (OSError, ValueError, TypeError, KeyError, AssertionError):
            raise PolicyError("Invalid or unavailable portal policy.") from None

    def read_url(self, value: str, base: str = ORIGIN + "/students") -> str:
        url = canonical_url(value, base)
        u = urlsplit(url)
        if MUTATION.search(u.path):
            raise PolicyError("State-changing route blocked.")
        keys = self.rules.get(u.path)
        if keys is None:
            raise PolicyError("Unreviewed portal route blocked. Review portal-policy.json locally.")
        pairs = parse_qsl(u.query, keep_blank_values=True)
        if len({k for k, _ in pairs}) != len(pairs):
            raise PolicyError("Duplicate query keys blocked.")
        if any(k not in keys or FORBIDDEN_QUERY.search(k) or MUTATION.search(v) for k, v in pairs):
            raise PolicyError("Unreviewed or unsafe query blocked.")
        return url

    def permits(self, value: str, base: str) -> bool:
        try:
            self.read_url(value, base)
            return True
        except PolicyError:
            return False

    def request(self, method: str, url: str, *, login: bool = False) -> str:
        if method == "POST" and login and self.login_action and canonical_url(url) == self.login_action:
            return self.login_action
        if method != "GET" or login:
            raise PolicyError("Only reviewed GET reads and the dedicated authentication POST are permitted.")
        return self.read_url(url)
