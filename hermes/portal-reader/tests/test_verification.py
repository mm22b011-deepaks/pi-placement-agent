import importlib.util
import json
from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parent.parent


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


verify = module('verification', ROOT / 'scripts/verify_hermes_setup.py')
plugin = module('reliability', ROOT / 'hermes_plugin/placement-reliability/__init__.py')


class VerificationTests(unittest.TestCase):
    def database(self, source='whatsapp', chat_type='dm'):
        db = sqlite3.connect(':memory:')
        db.row_factory = sqlite3.Row
        db.executescript('CREATE TABLE sessions(id TEXT,source TEXT,chat_type TEXT); CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,tool_name TEXT,timestamp REAL);')
        db.execute('INSERT INTO sessions VALUES (?,?,?)', ('test', source, chat_type))
        self.addCleanup(db.close)
        return db

    def insert(self, db, number, role, content, tool=None, time=100):
        db.execute('INSERT INTO messages VALUES (?,?,?,?,?,?)', (number, 'test', role, json.dumps(content) if isinstance(content, dict) else content, tool, time))

    def continuity(self, db):
        self.insert(db, 1, 'user', 'continuity check: show task ' + verify.ROOT_TASK + ' and placement source health')
        self.insert(db, 2, 'tool', {'id': verify.ROOT_TASK}, 'kanban_show')
        self.insert(db, 3, 'tool', {'read_only': True}, 'mcp__iitm_placement__status')
        self.insert(db, 4, 'tool', {'healthy': True}, 'mcp__whatsapp_placements__placement_status')

    def test_real_whatsapp_turn_needs_all_three_calls(self):
        db = self.database()
        self.continuity(db)
        self.assertEqual(len(verify.session_evidence(db, 0)['whatsapp_continuity']), 1)
        db.execute('DELETE FROM messages WHERE id=4')
        self.assertFalse(verify.session_evidence(db, 0)['whatsapp_continuity'])

    def test_cli_or_group_or_old_calls_do_not_prove_personal_whatsapp(self):
        for source, kind in [('cli', 'dm'), ('whatsapp', 'group')]:
            db = self.database(source, kind)
            self.continuity(db)
            self.assertFalse(verify.session_evidence(db, 0)['whatsapp_continuity'])
        db = self.database()
        self.continuity(db)
        self.assertFalse(verify.session_evidence(db, 101)['whatsapp_continuity'])

    def test_status_flags_cached_and_public_pages_do_not_prove_auth(self):
        db = self.database('cli')
        self.insert(db, 1, 'tool', {'login_action_reviewed': True}, 'mcp__iitm_placement__status')
        self.insert(db, 2, 'tool', {'url': 'https://placement.example.edu/students', 'cached': False, 'text': 'login'}, 'mcp__iitm_placement__read')
        self.insert(db, 3, 'tool', {'url': 'https://placement.example.edu/dashboard', 'cached': True, 'text': 'cached'}, 'mcp__iitm_placement__read')
        self.assertFalse(verify.session_evidence(db, 0)['portal_authenticated_read'])
        self.insert(db, 4, 'tool', {'url': 'https://placement.example.edu/dashboard', 'cached': False, 'text': 'live'}, 'mcp__iitm_placement__read')
        self.assertEqual(len(verify.session_evidence(db, 0)['portal_authenticated_read']), 1)

    def test_failed_vision_analysis_and_image_envelopes_are_not_success(self):
        db = self.database('cli')
        self.insert(db, 1, 'tool', {'success': False, 'analysis': 'failed'}, 'vision_analyze')
        self.insert(db, 2, 'tool', {'_multimodal': True}, 'vision_analyze')
        self.assertFalse(verify.session_evidence(db, 0)['vision_live'])
        self.insert(db, 3, 'tool', {'success': True, 'analysis': 'A blue test square'}, 'vision_analyze')
        self.assertEqual(len(verify.session_evidence(db, 0)['vision_live']), 1)

    def test_memory_read_never_writes_or_claims_a_save(self):
        class Store:
            memory_entries = ['stable note']
            user_entries = ['user preference']

            def target_enabled(self, target):
                return True
        store = Store()
        before = list(store.memory_entries)
        result = json.loads(plugin.read_memory('memory', store=store))
        self.assertTrue(result['read_only'])
        self.assertFalse(result['saved'])
        self.assertEqual(result['stores']['memory']['entries'], before)
        self.assertEqual(store.memory_entries, before)
        self.assertFalse(json.loads(plugin.read_memory('file', store=store))['success'])

    def test_guard_blocks_empty_memory_but_preserves_valid_writes(self):
        self.assertEqual(plugin.guard('memory', {'target': 'user', 'operations': []})['action'], 'block')
        self.assertIsNone(plugin.guard('memory', {'target': 'user', 'operations': [{'action': 'add', 'content': 'fact'}]}))
        self.assertIsNone(plugin.guard('memory', {'target': 'user', 'action': 'add', 'content': 'legacy fact'}))

    def test_guard_blocks_only_scoped_completion_without_evidence(self):
        snapshot = {'overall': 'incomplete', 'task_check_map': {'t_test': 'vision_live'},
                    'checks': {'vision_live': {'status': 'pending'}}}
        self.assertEqual(plugin.guard('kanban_complete', {'task_id': 't_test'}, snapshot=snapshot)['action'], 'block')
        self.assertIsNone(plugin.guard('kanban_complete', {'task_id': 't_other'}, snapshot=snapshot))
        snapshot['checks']['vision_live']['status'] = 'pass'
        self.assertIsNone(plugin.guard('kanban_complete', {'task_id': 't_test'}, snapshot=snapshot))

    def test_report_does_not_promote_old_done_card(self):
        snapshot = {'generated_at': 'now', 'overall': 'incomplete', 'checks': {'vision_live': {'status': 'pending', 'detail': 'Live proof needed'}},
                    'tasks': [{'id': verify.ROOT_TASK, 'status': 'done'}]}
        report = verify.render(snapshot)
        self.assertIn('**INCOMPLETE**', report)
        self.assertIn('PENDING', report)
        self.assertIn('historical done', report)


if __name__ == '__main__':
    unittest.main()
