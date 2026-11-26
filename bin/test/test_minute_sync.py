import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import json
import subprocess
import io
import contextlib

ROOT = Path(__file__).resolve().parents[2]

def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'bin' / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

worker = module('minute_worker', 'placement-minute-sync.py')
installer = module('minute_installer', 'activate-placement-minute-sync.py')


class MinuteSyncTest(unittest.TestCase):
    def test_profiles_cover_all_ids_without_truncating_to_sixty(self):
        snapshot = {'companies': [{'profile_id': str(i)} for i in range(125)] +
                                 [{'profile_id': '1'}, {'profile_id': 'unsafe'}]}
        batches = worker.profile_batches(snapshot)
        self.assertEqual([len(x) for x in batches], [60, 60, 5])
        self.assertEqual(len(set(sum(batches, []))), 125)

    def test_sync_saves_snapshot_and_every_profile_and_reports_partial_failure(self):
        calls = []
        class PrivatePortal:
            def _redact(self, value):
                if isinstance(value, str):
                    return value.replace('synthetic-password', '[redacted]')
                if isinstance(value, dict):
                    return {k: self._redact(v) for k, v in value.items()}
                if isinstance(value, list):
                    return [self._redact(v) for v in value]
                return value
        class Service:
            portal = PrivatePortal()
            def snapshot(self, max_company_pages):
                self.max_pages = max_company_pages
                return {'companies': [{'profile_id': str(i)} for i in range(65)],
                        'note': 'synthetic-password'}
            def profiles(self, ids):
                return {'profiles': {i: ({'error': 'synthetic-password'} if i == '0' else
                                        {'fields': {'name': 'synthetic-password'}}) for i in ids.split(',')}}
        def save(command, payload):
            calls.append((command, payload))
            return 'Changes' if command == 'portal-sync' else ''
        notices, count, failed = worker.run(Service(), save)
        self.assertEqual((notices, count, failed), ('Changes', 65, 1))
        self.assertEqual([x[0] for x in calls], ['portal-sync', 'profiles-record', 'profiles-record'])
        self.assertNotIn('synthetic-password', repr(calls))

    def test_atomic_update_preserves_private_mode_and_policy_is_idempotent(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'skill.md'
            installer.atomic_text(path, 'Existing rules\n', 0o600)
            for _ in range(2):
                text = path.read_text().split(installer.MARK)[0].rstrip() + '\n' + installer.POLICY
                installer.atomic_text(path, text)
            self.assertEqual(path.read_text().count(installer.MARK), 1)
            self.assertTrue(path.read_text().startswith('Existing rules'))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_activation_updates_existing_jobs_redaction_skill_and_services(self):
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            (home / 'cron').mkdir()
            (home / 'cron/jobs.json').write_text(json.dumps({'jobs': [
                {'id': 'portal-id', 'name': 'placement-portal-watch', 'schedule': {'expr': '*/3 * * * *'}},
                {'id': 'extract-id', 'name': 'placement-extract', 'schedule': {'expr': '* * * * *'}}]}))
            (home / 'config.yaml').write_text('security: {redact_secrets: false}\nother_setting: preserved\n')
            (home / '.env').write_text('HERMES_REDACT_SECRETS=false\nSYNTHETIC_KEY=synthetic-test-value\n')
            skill = home / 'skills/productivity/placement-assistant/SKILL.md'
            skill.parent.mkdir(parents=True)
            skill.write_text('Existing instructions\n')
            calls = []
            def run(cmd, **kwargs):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 1 if cmd[:2] == ['systemctl', 'is-active'] else 0)
            with patch.object(installer, 'HOME', home), patch('sys.argv', ['activate', '--apply']), \
                 patch.object(installer.shutil, 'which', return_value='/synthetic/hermes'), \
                 patch.object(installer.subprocess, 'run', side_effect=run), contextlib.redirect_stdout(io.StringIO()) as output:
                installer.main()
            self.assertEqual(sum('--schedule' in cmd and '* * * * *' in cmd for cmd in calls), 1)
            self.assertEqual(sum('--schedule' in cmd and '*/3 * * * *' in cmd for cmd in calls), 1)
            self.assertIn('redact_secrets: true', (home / 'config.yaml').read_text())
            self.assertIn('other_setting: preserved', (home / 'config.yaml').read_text())
            self.assertIn('HERMES_REDACT_SECRETS=true', (home / '.env').read_text())
            self.assertIn('SYNTHETIC_KEY=synthetic-test-value', (home / '.env').read_text())
            self.assertNotIn('synthetic-test-value', output.getvalue())
            self.assertIn(installer.MARK, skill.read_text())
            self.assertIn(['systemctl', '--user', 'restart', 'wa-collector.service'], calls)

if __name__ == '__main__':
    unittest.main()
