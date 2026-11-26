import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

PROJECT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("hermes_hardening", PROJECT / "scripts/harden_hermes.py")
hardening = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hardening)


class HardeningTests(unittest.TestCase):
    def config(self):
        return {"model": {"default": "preserve-model", "provider": "preserve-provider"},
                "platform_toolsets": {"cli": ["terminal", "iitm_placement"],
                                      "whatsapp": ["hermes-whatsapp", "whatsapp_placements"],
                                      "telegram": ["hermes-telegram"]},
                "mcp_servers": {"iitm_placement": {"command": "project-python"},
                                "whatsapp_placements": {"command": "node"}},
                "memory": {"memory_char_limit": 2200, "write_approval": True}}

    def test_repairs_both_platforms_preserves_existing_settings(self):
        original = self.config()
        proposed, sections = hardening.build_config(yaml.safe_dump(original, sort_keys=False))
        actual = yaml.safe_load(proposed)
        for platform in ["cli", "whatsapp"]:
            for tool in hardening.REQUIRED + ["iitm_placement", "whatsapp_placements"]:
                self.assertIn(tool, actual["platform_toolsets"][platform])
            self.assertEqual(len(actual["platform_toolsets"][platform]), len(set(actual["platform_toolsets"][platform])))
        for key in ["model", "mcp_servers"]:
            self.assertEqual(actual[key], original[key])
        self.assertEqual(actual["platform_toolsets"]["telegram"], original["platform_toolsets"]["telegram"])
        self.assertTrue(actual["memory"]["write_approval"])
        self.assertEqual(actual["memory"]["nudge_interval"], 3)
        self.assertEqual(actual["tools"]["tool_search"]["enabled"], "off")
        self.assertEqual(hardening.build_config(proposed), (proposed, []))

    def test_global_rules_preserve_identity_and_are_idempotent(self):
        original = "# Existing identity\nPreserve my existing instructions.\n"
        proposed = hardening.build_soul(original, "new rules")
        self.assertTrue(proposed.startswith(original))
        self.assertEqual(hardening.build_soul(proposed, "new rules"), proposed)
        updated = hardening.build_soul(proposed, "updated rules")
        self.assertIn("updated rules", updated)
        self.assertNotIn("\nnew rules\n", updated)

    def test_dry_run_no_changes_then_apply_backs_up_and_preserves(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            config = yaml.safe_dump(self.config(), sort_keys=False)
            (home / "config.yaml").write_text(config)
            (home / "SOUL.md").write_text("Keep this identity\n")
            result = hardening.apply(home, dry_run=True)
            self.assertTrue(result["instruction_update_needed"])
            self.assertEqual((home / "config.yaml").read_text(), config)
            self.assertEqual(len(list(home.iterdir())), 2)
            self.assertTrue(hardening.apply(home)["applied"])
            self.assertEqual((home / "config.yaml.before-tooling-hardening").read_text(), config)
            self.assertEqual(hardening.apply(home)["changed_files"], [])

    def test_global_disable_is_not_silently_removed(self):
        config = self.config()
        config["agent"] = {"disabled_toolsets": ["file"]}
        with self.assertRaisesRegex(ValueError, "exclusions"):
            hardening.build_config(yaml.safe_dump(config))

    def test_invalid_markers_or_missing_server_refuse(self):
        with self.assertRaises(ValueError):
            hardening.build_soul(hardening.START, "rules")
        config = self.config()
        del config["mcp_servers"]["iitm_placement"]
        with self.assertRaisesRegex(ValueError, "missing"):
            hardening.build_config(yaml.safe_dump(config))

    def test_launcher_selects_project_python_from_managed_interpreter(self):
        facts = Path("/home/user/.hermes/installs/6b44d65ac9d9d19f/facts.json")
        if not facts.exists() or not (PROJECT / ".venv/bin/python").exists():
            self.skipTest("Host interpreter fixture unavailable")
        selected = Path(json.loads(facts.read_text())["packages"]["venv"]["environment"]) / "bin/python"
        process = subprocess.run([str(selected), str(PROJECT / "placement"), "mcp-config"], text=True,
                                 capture_output=True, timeout=15)
        self.assertEqual(process.returncode, 0, process.stderr)
        entry = json.loads(process.stdout)["mcp_servers"]["iitm_placement"]
        self.assertEqual(entry["command"], str(PROJECT / ".venv/bin/python"))


if __name__ == "__main__":
    unittest.main()
