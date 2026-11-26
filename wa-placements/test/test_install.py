import importlib.util
from pathlib import Path
import tempfile
import unittest

import yaml

spec = importlib.util.spec_from_file_location("placement_install", Path(__file__).resolve().parents[1] / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallerTests(unittest.TestCase):
    def test_merge_preserves_unrelated_config_and_other_servers(self):
        text = '# retain this comment\nmodel: {default: test}\nmcp_servers:\n  other: {command: example}\nplatform_toolsets:\n  cli: [terminal]\n  telegram: [web]\nother_setting: true\n'
        merged = installer.merge_config(text)
        config = yaml.safe_load(merged)
        self.assertEqual(config['mcp_servers']['other'], {'command': 'example'})
        self.assertEqual(config['model'], {'default': 'test'})
        self.assertEqual(config['platform_toolsets']['telegram'], ['web'])
        self.assertEqual(config['platform_toolsets']['cli'], ['terminal', 'whatsapp_placements'])
        self.assertIn('# retain this comment', merged)
        self.assertEqual(installer.merge_config(merged), merged)

    def test_empty_and_block_lists(self):
        for text in ['', 'platform_toolsets:\n  cli:\n    - terminal\nmodel: test\n', 'mcp_servers: {}\nplatform_toolsets: {}\n']:
            config = yaml.safe_load(installer.merge_config(text))
            self.assertIn('whatsapp_placements', config['mcp_servers'])

    def test_atomic_install_with_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config = home / 'config.yaml'
            config.write_text('model: original\n')
            installer.install(home)
            self.assertEqual(next(home.glob('config.yaml.before-*')).read_text(), 'model: original\n')
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)
            self.assertEqual(yaml.safe_load(config.read_text())['model'], 'original')

    def test_invalid_config_fails_without_overwriting(self):
        with self.assertRaises(ValueError):
            installer.merge_config('mcp_servers: invalid\n')


if __name__ == '__main__':
    unittest.main()
