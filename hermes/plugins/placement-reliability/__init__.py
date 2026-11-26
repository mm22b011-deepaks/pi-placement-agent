"""Local reliability tools. Does not override or patch any Hermes core tool."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess

PROJECT = Path('/home/user/.hermes/placement')
ROOT_TASK = 't_ef7e3c68'


def read_memory(target='both', *, store=None):
    if target not in {'memory', 'user', 'both'}:
        return json.dumps({'success': False, 'error': 'target must be memory, user, or both'})
    if store is None:
        from tools.memory_tool import load_on_disk_store
        store = load_on_disk_store()
    result = {'success': True, 'operation': 'read', 'read_only': True, 'saved': False, 'stores': {}}
    for name in ['memory', 'user']:
        if target not in {name, 'both'}:
            continue
        if not store.target_enabled(name):
            result['stores'][name] = {'enabled': False, 'entries': []}
            continue
        entries = store.memory_entries if name == 'memory' else store.user_entries
        result['stores'][name] = {'enabled': True, 'entries': list(entries), 'entry_count': len(entries)}
    return json.dumps(result, ensure_ascii=False)


def setup_snapshot(write_report=False):
    from hermes_constants import get_hermes_home
    environment = {k: v for k, v in os.environ.items() if k in {'HOME', 'PATH', 'USER', 'LANG', 'TMPDIR'}}
    command = [str(PROJECT / '.venv/bin/python'), str(PROJECT / 'scripts/verify_hermes_setup.py'),
               '--home', str(get_hermes_home())]
    if write_report:
        command.append('--write-report')
    result = subprocess.run(command, text=True, capture_output=True, timeout=30, env=environment)
    if result.returncode:
        raise RuntimeError('Setup verifier failed; no completion evidence is available.')
    return json.loads(result.stdout)


def guard(tool_name, args, task_id=None, *, snapshot=None, **kwargs):
    if tool_name == 'memory' and not args.get('operations') and not args.get('action'):
        return {'action': 'block', 'message': 'No memory write was performed. For a live read call memory_read(target="user" or "memory"). For a write provide target and a nonempty operations array; do not retry an empty batch.'}
    if tool_name != 'kanban_complete':
        return None
    target = args.get('task_id') or (task_id if isinstance(task_id, str) and task_id.startswith('t_') else None)
    if not target:
        from agent.delegation_context import is_dispatcher_owned_worker_context
        if is_dispatcher_owned_worker_context():
            target = os.environ.get('HERMES_KANBAN_TASK')
    if not target:
        return None
    try:
        evidence = snapshot if snapshot is not None else setup_snapshot()
    except Exception:
        if target == ROOT_TASK:
            return {'action': 'block', 'message': 'Setup verification is unavailable; this setup task cannot be marked complete. Run setup_verify and resolve the verifier error.'}
        return None
    scope = evidence.get('task_check_map', {}).get(target)
    if scope is None:
        return None
    passed = evidence.get('overall') == 'complete' if scope == 'overall' else evidence.get('checks', {}).get(scope, {}).get('status') == 'pass'
    if not passed:
        return {'action': 'block', 'message': 'Verification evidence is still missing for ' + scope + '. This task was not completed. Run setup_verify, perform the actual test, or record a blocker with kanban_block.'}
    return None


def register(ctx):
    ctx.register_tool(name='memory_read', toolset='placement_reliability',
                      schema={'name': 'memory_read', 'description': 'Read live persistent memory without changing it. Do not use an empty memory write batch for reads.',
                              'parameters': {'type': 'object', 'properties': {'target': {'type': 'string', 'enum': ['memory', 'user', 'both']}}, 'additionalProperties': False}},
                      handler=lambda args, **kw: read_memory(args.get('target', 'both')))
    ctx.register_tool(name='setup_verify', toolset='placement_reliability',
                      schema={'name': 'setup_verify', 'description': 'Check persistent setup using real saved evidence. Returns missing checks; optionally regenerates the canonical report. Never infer completion from an old done task.',
                              'parameters': {'type': 'object', 'properties': {'write_report': {'type': 'boolean'}}, 'additionalProperties': False}},
                      handler=lambda args, **kw: json.dumps(setup_snapshot(args.get('write_report', False))))
    ctx.register_hook('pre_tool_call', guard)
