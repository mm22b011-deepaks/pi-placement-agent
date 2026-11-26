import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("placement_export", HERE / "import_export.py")
exports = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exports)
ROOT = exports.ROOTS[0]
CODE = 'AbCdEfGhIjKlMnOpQrStUv'


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.db = self.directory / 'test.db'
        js = '''const m=await import(process.argv[1]);const s=m.openStore(process.argv[2]);
        s.pinRoot('100@g.us',m.ROOT_NAMES[0]);s.addLinked('200@g.us','Company','100@g.us','source');
        s.statusSet('export_history_supported',true);s.close();'''
        subprocess.run(['/opt/node/bin/node', '--no-warnings', '--input-type=module', '-e', js, (HERE/'src/store.mjs').as_uri(), str(self.db)], check=True)

    def write(self, name, text):
        path = self.directory / name
        path.write_text(text)
        return path

    def test_android_export_is_searchable_deduplicated_and_cannot_be_used_as_a_history_anchor(self):
        file = self.write(f'WhatsApp Chat with {ROOT}.txt', f'04/11/26, 10:30 - Placement Rep: Apply before Friday\nDetails on the second line\n04/11/26, 10:31 - Placement Rep: Join https://chat.whatsapp.com/{CODE}\n')
        first = exports.import_export('100@g.us', file, db_path=self.db)
        second = exports.import_export('100@g.us', file, db_path=self.db)
        self.assertEqual(first['inserted'], 2)
        self.assertEqual(second['already_present'], 2)
        c = sqlite3.connect(self.db)
        self.addCleanup(c.close)
        self.assertEqual(c.execute('SELECT source_jid FROM invites').fetchone()[0], '100@g.us')
        # Verify the real MCP read path, including exported provenance and unknown from_me.
        js = '''const t=await import(process.argv[1]);const s=await import(process.argv[2]);
        const r=t.callTool('search_placement_messages',{query:'Friday'},process.argv[3]);
        const d=s.openStore(process.argv[3],{readOnly:true});
        console.log(JSON.stringify({messages:r.messages,oldest:d.oldest('100@g.us')??null}));d.close();'''
        output = subprocess.check_output(['/opt/node/bin/node', '--no-warnings', '--input-type=module', '-e', js, (HERE/'src/tools.mjs').as_uri(), (HERE/'src/store.mjs').as_uri(), str(self.db)], text=True)
        result = json.loads(output)
        self.assertEqual(result['messages'][0]['source'], 'export')
        self.assertIsNone(result['messages'][0]['from_me'])
        self.assertIn('second line', result['messages'][0]['text'])
        self.assertIsNone(result['oldest'])

    def test_iphone_am_pm_unicode_and_explicit_date_order(self):
        text = '\u200e[11/4/26, 9:05:03\u202fPM] Rep: Offer update\n'
        parsed = exports.parse_export(text, date_order='mdy')
        self.assertEqual(parsed[0]['timestamp'], exports.timestamp('2026-11-04', '21:05:03', 'dmy', exports.ZoneInfo('Asia/Kolkata')))
        self.assertEqual(parsed[0]['text'], 'Offer update')

    def test_scope_and_export_name_are_checked_before_file_contents(self):
        missing = self.directory / 'does-not-exist.txt'
        with self.assertRaisesRegex(ValueError, 'outside'):
            exports.import_export('999@g.us', missing, db_path=self.db)
        with self.assertRaisesRegex(ValueError, 'must include'):
            exports.import_export('100@g.us', missing, db_path=self.db)

    def test_linked_group_export_cannot_authorize_nested_links(self):
        file = self.write('WhatsApp Chat with Company.txt', f'04/11/26, 10:30 - Rep: https://chat.whatsapp.com/{CODE}\n')
        summary = exports.import_export('200@g.us', file, db_path=self.db)
        self.assertEqual(summary['inserted'], 1)
        self.assertEqual(summary['root_invite_links'], 0)

    def test_bad_dates_abort_without_partial_import(self):
        file = self.write(f'{ROOT}.txt', '04/11/26, 10:30 - Rep: valid\n31/31/26, 10:31 - Rep: invalid\n')
        with self.assertRaisesRegex(ValueError, 'Invalid date'):
            exports.import_export('100@g.us', file, db_path=self.db)
        c = sqlite3.connect(self.db)
        self.addCleanup(c.close)
        self.assertEqual(c.execute('SELECT COUNT(*) FROM messages').fetchone()[0], 0)

    def test_old_collector_requires_restart_before_import(self):
        with sqlite3.connect(self.db) as c:
            c.execute("DELETE FROM status WHERE key='export_history_supported'")
        with self.assertRaisesRegex(ValueError, 'Restart the updated collector'):
            exports.import_export('100@g.us', self.directory / f'{ROOT}.txt', db_path=self.db)


if __name__ == '__main__':
    unittest.main()
