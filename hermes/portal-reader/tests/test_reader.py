from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import requests

from placement_reader.client import Portal
from placement_reader.install import install, server_entry
from placement_reader.mcp import definitions, dispatch, run
from placement_reader.policy import ORIGIN, Policy, PolicyError, PortalError, canonical_url
from placement_reader.service import Service
from placement_reader.store import Store

LOGIN = '''<html><form method="post" action="/students/login">
<input name="roll"><input name="passwd" type="password">
<input name="csrf_token" type="hidden" value="not-for-output"></form></html>'''
DASHBOARD = '''<html><title>Placement dashboard</title><a href="/students/logout">Logout</a>
<a href="/students/jobs?page=2">Jobs</a><a href="/students/apply?id=1">Apply</a>
<a href="https://evil.test/collect">External</a>
<a href="/students/jobs?token=secret-session">Sensitive link</a>
<table><tr><th>Company</th><th>Role</th></tr><tr><td>Example</td><td>Engineer</td></tr></table>
<input name="csrf" type="hidden" value="hidden-secret"><script>const token='js-secret'</script>
<div hidden>hidden value</div><p>Deadline tomorrow</p></html>'''


class Response:
    def __init__(self, body="", status=200, headers=None):
        self.status_code = status
        self.headers = headers or {"Content-Type": "text/html; charset=utf-8"}
        self.encoding = "utf-8"
        self.body = body.encode() if isinstance(body, str) else body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def iter_content(self, _):
        yield self.body


class Session:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []
        self.headers = {}
        self.trust_env = True

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, {**kwargs, "data": dict(kwargs["data"]) if kwargs.get("data") else None}))
        result = next(self.responses)
        if isinstance(result, Exception):
            raise result
        return result

    def close(self):
        pass


class ReaderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.path = self.root / "policy.json"
        self.data = {"version": 1, "login_page": "/students", "login_action": "/students/login",
                     "reads": [{"path": "/students", "query": []},
                               {"path": "/students/dashboard", "query": []},
                               {"path": "/students/jobs", "query": ["page", "id"]},
                               {"path": "/students/detail", "query": ["id"]}]}
        self.path.write_text(json.dumps(self.data))
        self.policy = Policy(self.path)
        self.store = Store(self.root / "state")
        self.clock = patch("placement_reader.client.time.sleep")
        self.clock.start()

    def tearDown(self):
        self.store.close()
        self.clock.stop()
        self.temp.cleanup()

    def portal(self, responses):
        return Portal(self.policy, self.store, session=Session(responses))

    def cache_dashboard(self, portal=None):
        portal = portal or self.portal([])
        document = portal._document(DASHBOARD, ORIGIN + "/students/dashboard")
        self.store.put(document)
        return document

    def test_origin_and_encoding_boundary(self):
        for url in ["http://placement.example.edu/students", "https://evil.test/students",
                    "//evil.test/x", "https://placement.example.edu.evil.test/students",
                    "https://user:pass@placement.example.edu/students", "/students/%2e%2e/delete",
                    "/students/%252e%252e/delete", "/students\\delete", "/students/jobs\n"]:
            with self.subTest(url=url), self.assertRaises(PolicyError):
                canonical_url(url)

    def test_known_reads_and_unknown_routes(self):
        self.assertEqual(self.policy.read_url("/students/jobs?page=2"), ORIGIN + "/students/jobs?page=2")
        for url in ["/students/unknown", "/students/jobs?action=delete", "/students/jobs?page=2&page=3",
                    "/students/jobs?redirect=https://evil.test", "/students/jobs?page=withdraw"]:
            with self.subTest(url=url), self.assertRaises(PolicyError):
                self.policy.read_url(url)

    def test_mutating_routes_stay_blocked_even_in_policy(self):
        for route in ["/students/apply", "/students/logout", "/students/mark_read", "/students/upload", "/students/accept"]:
            self.policy.rules[route] = set()
            with self.assertRaises(PolicyError):
                self.policy.read_url(route)

    def test_only_dedicated_auth_post_permitted(self):
        self.policy.request("POST", ORIGIN + "/students/login", login=True)
        for method, url, login in [("POST", "/students/jobs", False), ("DELETE", "/students/jobs", False),
                                   ("POST", "/students/jobs", True), ("PUT", "/students/login", True)]:
            with self.assertRaises(PolicyError):
                self.policy.request(method, ORIGIN + url, login=login)

    def test_public_inspection_never_loads_credentials(self):
        p = self.portal([Response(LOGIN)])
        with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
            result = p.inspect()
        self.assertEqual(result["candidate_login_action"], ORIGIN + "/students/login")
        self.assertNotIn("not-for-output", json.dumps(result))
        self.assertTrue(result["html_login_supported"])

    def test_login_credentials_only_in_exact_post(self):
        p = self.portal([Response(LOGIN), Response(status=302, headers={"Location": "/students/dashboard"}), Response(DASHBOARD)])
        with patch("placement_reader.client.credentials", return_value=("fixture-user", "fixture-pass")):
            result = p.login()
        self.assertTrue(result["authenticated"])
        self.assertEqual([r[0] for r in p.session.calls], ["GET", "POST", "GET"])
        self.assertEqual(p.session.calls[1][1], ORIGIN + "/students/login")
        self.assertEqual(p.session.calls[1][2]["data"], {"roll": "fixture-user", "passwd": "fixture-pass", "csrf_token": "not-for-output"})
        self.assertIsNone(p.session.calls[2][2]["data"])
        self.assertNotIn("fixture-pass", json.dumps(result))
        self.assertFalse(p.session.trust_env)

    def test_unverified_login_does_not_load_credentials(self):
        self.policy.login_action = None
        p = self.portal([])
        with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
            with self.assertRaises(PortalError):
                p.login()
        self.assertEqual(p.session.calls, [])

    def test_changed_login_action_does_not_load_credentials(self):
        p = self.portal([Response(LOGIN.replace("/students/login", "https://evil.test/steal"))])
        with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
            with self.assertRaises(PolicyError):
                p.login()
        self.assertEqual(len(p.session.calls), 1)

    def test_credential_body_not_redirected(self):
        p = self.portal([Response(LOGIN), Response(status=307, headers={"Location": "/students/login"})])
        with patch("placement_reader.client.credentials", return_value=("fixture-user", "fixture-pass")):
            with self.assertRaisesRegex(PortalError, "body redirect"):
                p.login()
        self.assertEqual(len(p.session.calls), 2)

    def test_cross_origin_redirect_not_followed(self):
        p = self.portal([Response(status=302, headers={"Location": "https://evil.test/steal"})])
        with self.assertRaises(PolicyError):
            p._fetch("GET", ORIGIN + "/students")
        self.assertEqual(len(p.session.calls), 1)

    def test_mutating_redirect_not_followed(self):
        p = self.portal([Response(status=302, headers={"Location": "/students/withdraw"})])
        with self.assertRaises(PolicyError):
            p._fetch("GET", ORIGIN + "/students")
        self.assertEqual(len(p.session.calls), 1)

    def test_post_auth_unknown_redirect_not_followed(self):
        p = self.portal([Response(LOGIN), Response(status=303, headers={"Location": "/students/unknown"})])
        with patch("placement_reader.client.credentials", return_value=("u", "p")):
            with self.assertRaises(PolicyError):
                p.login()
        self.assertEqual(len(p.session.calls), 2)

    def test_get_login_form_never_submits(self):
        p = self.portal([Response(LOGIN.replace('method="post"', 'method="get"'))])
        with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
            with self.assertRaises(PortalError):
                p.login()

    def test_ambiguous_or_javascript_login_fails_closed(self):
        for html in ["<html><div id='app'></div><script src='login.js'></script></html>", LOGIN + LOGIN]:
            p = self.portal([Response(html)])
            with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
                with self.assertRaises(PortalError):
                    p.login()

    def reviewed_login_policy(self):
        self.data["login_fields"] = {"username": "rollNumber", "password": "studentPassword",
                                     "csrf": ["_token"], "ignored_inputs": ["rollNumberSignup"]}
        self.path.write_text(json.dumps(self.data))
        self.policy = Policy(self.path)

    def test_explicit_login_fields_exclude_signup_and_preserve_csrf(self):
        self.reviewed_login_policy()
        html = '''<form action="/students/login" method="post"><input name="rollNumber">
        <input type="password" name="studentPassword"><input name="rollNumberSignup" value="do-not-submit">
        <input type="hidden" name="_token" value="fixture-csrf"></form>'''
        p = self.portal([Response(html), Response(DASHBOARD)])
        with patch("placement_reader.client.credentials", return_value=("fixture-user", "fixture-pass")):
            self.assertTrue(p.login()["authenticated"])
        submitted = p.session.calls[1][2]["data"]
        self.assertEqual(submitted, {"_token": "fixture-csrf", "rollNumber": "fixture-user", "studentPassword": "fixture-pass"})

    def test_mapped_login_refuses_changed_hidden_fields_before_loading_secrets(self):
        self.reviewed_login_policy()
        for hidden in ['', '<input type="hidden" name="_token" value="">',
                       '<input type="hidden" name="_token" value="a"><input type="hidden" name="action" value="update">']:
            html = '<form action="/students/login" method="post"><input name="rollNumber"><input type="password" name="studentPassword">' + hidden + '</form>'
            p = self.portal([Response(html)])
            with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
                with self.assertRaises(PortalError):
                    p.login()
            self.assertEqual(len(p.session.calls), 1)

    def test_mapped_login_refuses_unknown_username_field(self):
        self.reviewed_login_policy()
        html = '''<form action="/students/login" method="post"><input name="rollNumber"><input name="unreviewed">
        <input type="password" name="studentPassword"><input type="hidden" name="_token" value="fixture"></form>'''
        p = self.portal([Response(html)])
        with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
            with self.assertRaises(PortalError):
                p.login()

    def test_invalid_login_field_mapping_refused(self):
        self.reviewed_login_policy()
        self.data["login_fields"]["ignored_inputs"].append("rollNumber")
        self.path.write_text(json.dumps(self.data))
        with self.assertRaises(PolicyError):
            Policy(self.path)

    def test_failed_login_does_not_retry_or_cache(self):
        p = self.portal([Response(LOGIN), Response(LOGIN)])
        with patch("placement_reader.client.credentials", return_value=("fixture-user", "fixture-pass")):
            with self.assertRaises(PortalError):
                p.login()
        self.assertEqual(len(p.session.calls), 2)
        self.assertEqual(self.store.pages()["total"], 0)

    def test_errors_do_not_expose_request_credentials(self):
        p = self.portal([Response(LOGIN), requests.ConnectionError("password=fixture-pass cookie=secret")])
        with patch("placement_reader.client.credentials", return_value=("fixture-user", "fixture-pass")):
            with self.assertRaises(PortalError) as caught:
                p.login()
        self.assertNotIn("fixture-pass", str(caught.exception))
        self.assertNotIn("cookie", str(caught.exception))

    def test_readable_extraction_filters_secrets_and_executables(self):
        p = self.portal([])
        p._secrets = ("fixture-user", "fixture-pass")
        doc = p._document(DASHBOARD + "<p>fixture-user fixture-pass</p>", ORIGIN + "/students/dashboard")
        rendered = json.dumps(doc)
        for value in ["hidden-secret", "js-secret", "hidden value", "secret-session", "fixture-user", "fixture-pass", "evil.test"]:
            self.assertNotIn(value, rendered)
        self.assertEqual(doc["tables"][0][1], ["Example", "Engineer"])
        self.assertTrue(any(e["readable"] for e in doc["links"]))
        self.assertTrue(any(not e["readable"] for e in doc["links"]))

    def test_cache_search_and_pagination_need_no_network_or_credentials(self):
        p = self.portal([])
        self.cache_dashboard(p)
        service = Service(p)
        with patch("placement_reader.client.credentials", side_effect=AssertionError("No secrets")):
            found = service.search("Deadline tomorrow")
            doc = service.read(ORIGIN + "/students/dashboard", offline=True, limit=8)
            table = service.table(ORIGIN + "/students/dashboard", limit=1, offset=1)
            status = service.status()
        self.assertEqual(len(found["items"]), 1)
        self.assertEqual(len(doc["text"]), 8)
        self.assertEqual(doc["next_offset"], 8)
        self.assertEqual(table["rows"], [["Example", "Engineer"]])
        self.assertEqual(status["cached_pages"], 1)
        self.assertEqual(p.session.calls, [])

    def test_policy_is_rechecked_for_offline_reads(self):
        p = self.portal([])
        self.cache_dashboard(p)
        del self.policy.rules["/students/dashboard"]
        with self.assertRaises(PolicyError):
            p.document("/students/dashboard", offline=True)

    def test_sql_and_fts_injection_remain_literal(self):
        self.cache_dashboard()
        for query in ["' OR 1=1 --", '" OR deadline', "*", "NEAR(foo)"]:
            result = self.store.search(query)
            self.assertIsInstance(result["items"], list)
        self.assertEqual(self.store.pages()["total"], 1)

    def test_private_cache_modes(self):
        self.assertEqual(os.stat(self.root / "state").st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(self.root / "state/portal.sqlite3").st_mode & 0o777, 0o600)

    def test_mcp_tool_catalog_only_read_operations(self):
        tools = definitions()
        self.assertEqual(len(tools), 8)
        self.assertTrue(all(t["annotations"]["readOnlyHint"] for t in tools))
        self.assertFalse(any(t["name"] in {"post", "apply", "request", "install", "login", "execute"} for t in tools))

    def test_mcp_protocol_and_no_stdout_noise(self):
        p = self.portal([])
        incoming = io.StringIO('\n'.join(json.dumps(v) for v in [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "status"}},
        ]) + '\n')
        output = io.StringIO()
        run(Service(p), incoming, output)
        replies = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(len(replies), 3)
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-11-25")
        self.assertEqual(len(replies[1]["result"]["tools"]), 8)
        self.assertFalse(replies[2]["result"]["isError"])

    def test_mcp_rejects_write_tools_unknown_arguments_and_wrong_types(self):
        service = Service(self.portal([]))
        for name, arguments in [("request", {"method": "POST"}), ("read", {"url": "/students", "method": "POST"}),
                                ("read", {"url": "/students", "offline": "false"}),
                                ("sync", {"max_pages": True}), ("pages", {"limit": -1}), ("read", {})]:
            message = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
            self.assertTrue(dispatch(service, message)["result"]["isError"])

    def test_sync_never_follows_apply_or_submits_forms(self):
        p = self.portal([Response(DASHBOARD), Response("<html><p>Other jobs</p></html>")])
        p.authenticated = True
        report = p.sync(max_pages=5)
        self.assertEqual(len(p.session.calls), 2)
        self.assertTrue(all(c[0] == "GET" for c in p.session.calls))
        self.assertTrue(any("apply" in u for u in report["unreviewed_or_mutating_links"]))
        self.assertEqual(self.store.pages()["total"], 2)
        self.assertIn("not been verified", report["coverage"])

    def test_response_limit_and_http_errors(self):
        p = self.portal([Response(b"a" * 100)])
        with patch("placement_reader.client.MAX_BYTES", 20), self.assertRaises(PortalError):
            p._fetch("GET", ORIGIN + "/students")
        for status in [401, 403, 429, 500]:
            p = self.portal([Response("secret body", status=status)])
            with self.assertRaises(PortalError) as caught:
                p._fetch("GET", ORIGIN + "/students")
            self.assertNotIn("secret body", str(caught.exception))

    def test_installer_preserves_unrelated_config_and_is_idempotent(self):
        import yaml
        config = self.root / "config.yaml"
        original = "# existing settings\nmodel: keep-me\nmcp_servers:\n  other:\n    command: example\n\nterminal:\n  backend: local\n"
        config.write_text(original)
        self.assertTrue(install(config)["changed"])
        result = yaml.safe_load(config.read_text())
        self.assertEqual(result["model"], "keep-me")
        self.assertEqual(result["terminal"], {"backend": "local"})
        self.assertEqual(result["mcp_servers"]["other"], {"command": "example"})
        self.assertEqual(result["mcp_servers"]["iitm_placement"], server_entry())
        self.assertFalse(install(config)["changed"])
        self.assertTrue(config.read_text().startswith("# existing settings"))

    def test_installer_handles_empty_absent_and_flow_mappings(self):
        import yaml
        for original in ["", "model: test\n", "mcp_servers: {}\nmodel: test\n", "mcp_servers: null\nmodel: test\n"]:
            config = self.root / "config.yaml"
            config.write_text(original)
            install(config)
            self.assertIn("iitm_placement", yaml.safe_load(config.read_text())["mcp_servers"])

    def test_installer_repairs_explicit_cli_list_for_already_registered_server(self):
        import yaml
        config = self.root / "config.yaml"
        data = {"model": "keep-me", "mcp_servers": {"iitm_placement": server_entry()},
                "platform_toolsets": {"cli": ["terminal", "whatsapp_placements"],
                                      "whatsapp": ["hermes-whatsapp", "whatsapp_placements"]}}
        config.write_text(yaml.safe_dump(data, sort_keys=False))
        result = install(config)
        self.assertTrue(result["changed"])
        self.assertTrue(result["enabled_for_cli"])
        actual = yaml.safe_load(config.read_text())
        self.assertEqual(actual["platform_toolsets"]["cli"], ["terminal", "whatsapp_placements", "iitm_placement"])
        self.assertEqual(actual["platform_toolsets"]["whatsapp"], data["platform_toolsets"]["whatsapp"])
        self.assertEqual(actual["mcp_servers"], data["mcp_servers"])
        self.assertEqual(actual["model"], data["model"])
        after = config.read_text()
        self.assertFalse(install(config)["changed"])
        self.assertEqual(config.read_text(), after)

    def test_installer_enables_cli_during_first_registration(self):
        import yaml
        config = self.root / "config.yaml"
        config.write_text("platform_toolsets: {cli: [terminal], telegram: [hermes-telegram]}\nmodel: keep-me\n")
        install(config)
        data = yaml.safe_load(config.read_text())
        self.assertEqual(data["platform_toolsets"]["cli"], ["terminal", "iitm_placement"])
        self.assertEqual(data["platform_toolsets"]["telegram"], ["hermes-telegram"])

    def test_installer_preserves_default_platforms_and_existing_aliases(self):
        import yaml
        for platforms in [None, {"telegram": ["hermes-telegram"]},
                          {"cli": ["terminal", "iitm_placement"]},
                          {"cli": ["terminal", "mcp-iitm_placement"]}]:
            with self.subTest(platforms=platforms):
                config = self.root / "config.yaml"
                data = {"mcp_servers": {"iitm_placement": server_entry()}}
                if platforms is not None:
                    data["platform_toolsets"] = platforms
                original = yaml.safe_dump(data, sort_keys=False)
                config.write_text(original)
                self.assertFalse(install(config)["changed"])
                self.assertEqual(config.read_text(), original)

    def test_installer_refuses_invalid_cli_list_without_modifying_file(self):
        import yaml
        for platforms in [[], "terminal", {"cli": "terminal"}, {"cli": [17]}]:
            config = self.root / "config.yaml"
            original = yaml.safe_dump({"platform_toolsets": platforms})
            config.write_text(original)
            with self.assertRaises(PortalError):
                install(config)
            self.assertEqual(config.read_text(), original)

    def test_installer_does_not_overwrite_different_server(self):
        config = self.root / "config.yaml"
        original = "mcp_servers:\n  iitm_placement:\n    command: different\n"
        config.write_text(original)
        with self.assertRaises(PortalError):
            install(config)
        self.assertEqual(config.read_text(), original)

    def test_installer_refuses_invalid_yaml(self):
        config = self.root / "config.yaml"
        original = "model: [invalid\n"
        config.write_text(original)
        with self.assertRaises(PortalError):
            install(config)
        self.assertEqual(config.read_text(), original)

    def test_cli_stdio_subprocess(self):
        command = [sys.executable, "placement", "--policy", str(self.path), "--state-dir", str(self.root / "substate"), "mcp"]
        request = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        process = subprocess.run(command, input=json.dumps(request) + "\n", text=True, capture_output=True, timeout=10)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(len(json.loads(process.stdout)["result"]["tools"]), 8)
        self.assertEqual(process.stderr, "")


if __name__ == "__main__":
    unittest.main()
