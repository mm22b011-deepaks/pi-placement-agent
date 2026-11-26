import test from 'node:test';
import assert from 'node:assert/strict';
import { env, textEv, sendAndPoll, OPT, NONE_OPT, MIN, HOUR } from './helpers.mjs';

const vote = (e, pollId, ...selected) => e.engine.handle({ type: 'vote', pollId, selected });
const react = (e, targetId, emoji) => e.engine.handle({ type: 'reaction', targetId, emoji });

test('plain text -> poll quoting the message, nothing filed yet, no extra text', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'submit alpha fri 6pm #p');
  const [p] = e.io.of('poll');
  assert.equal(p.name, '🤖 submit alpha fri 6pm #p → guess: Task, due Fri 18:00');
  assert.deepEqual(p.values, [OPT.TASK, OPT.NOTE, OPT.FIX]);
  assert.equal(p.count, 1);
  assert.equal(p.quoted.key.id, ev.id);
  assert.equal(e.api.calls.filter((c) => c.op.startsWith('create')).length, 0);
  assert.equal(e.io.of('text').length, 0);
});

test('question uses first 60 chars and the Note guess', async () => {
  const e = env();
  await sendAndPoll(e, 'idea: ' + 'x'.repeat(100));
  const q = e.io.of('poll')[0].name;
  assert.match(q, /^🤖 idea: x+… → guess: Note$/);
  assert.ok(q.indexOf('→') <= 3 + 60 + 2);
});

test('✅ vote files task, reacts ✅ on the original, first answer wins, no text sent', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'submit alpha fri 6pm');
  const pid = e.io.of('poll')[0].id;
  await vote(e, pid, OPT.TASK);
  await vote(e, pid, OPT.NOTE);                         // later vote ignored
  await react(e, ev.id, '📝');                          // later reaction ignored
  assert.equal(e.api.of('createTask').length, 1);
  assert.equal(e.api.of('createNote').length, 0);
  assert.deepEqual(e.io.of('react').map((r) => [r.id, r.emoji]), [[ev.id, '✅']]);
  assert.equal(e.io.of('text').length, 0);
});

test('📝 vote files a note and reacts 📝', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'thoughts on thermo');
  await vote(e, e.io.of('poll')[0].id, OPT.NOTE);
  assert.equal(e.api.of('createNote').length, 1);
  assert.equal(e.io.of('react')[0].emoji, '📝');
  assert.equal(e.io.of('react')[0].id, ev.id);
});

test('retracted (empty) vote is ignored, next real vote counts', async () => {
  const e = env();
  await sendAndPoll(e, 'buy milk');
  const pid = e.io.of('poll')[0].id;
  await vote(e, pid);
  assert.equal(e.api.calls.filter((c) => c.op.startsWith('create')).length, 0);
  await vote(e, pid, OPT.TASK);
  assert.equal(e.api.of('createTask').length, 1);
});

test('✏️ fix date: "when?" quoted -> next message is the date -> task created, line edited, ✅', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'finish report');
  await vote(e, e.io.of('poll')[0].id, OPT.FIX);
  const when = e.io.of('text')[0];
  assert.equal(when.text, '🤖 when?');
  assert.equal(when.quoted.key.id, ev.id);
  assert.equal(e.api.of('createTask').length, 0);
  await e.engine.handle(textEv('blah'));                // short + unreadable -> asks again, still open
  assert.match(e.io.texts().at(-1), /couldn't read a date/);
  assert.ok(e.engine.openWhen());
  await e.engine.handle(textEv('sat 10am'));
  assert.deepEqual(e.api.of('createTask')[0].a, ['finish report', { origin: 'typed', due: 'sat 10am' }]);
  assert.equal(e.io.of('edit')[0].id, when.id);
  assert.match(e.io.of('edit')[0].text, /^🤖 when\? → #1 Sat 10:00$/);
  assert.equal(e.io.of('react').at(-1).emoji, '✅');
  assert.equal(e.engine.openWhen(), undefined);
});

test('"none" answers the when? with no date; a long message is treated as a new item, not a date', async () => {
  const e = env();
  await sendAndPoll(e, 'finish report');
  await vote(e, e.io.of('poll')[0].id, OPT.FIX);
  await e.engine.handle(textEv('please remember to book the lab slot for the project demo'));
  assert.ok(e.engine.openWhen());                       // untouched
  assert.equal(e.api.of('createTask').length, 0);
  await e.engine.handle(textEv('none'));
  assert.equal(e.api.of('createTask')[0].a[1].due, 'none');
});

test('"today" is a command normally but a date answer while when? is open', async () => {
  const e = env();
  await e.engine.handle(textEv('today'));
  assert.equal(e.api.of('list')[0].a[0], 'overdue');
  const e2 = env();
  await sendAndPoll(e2, 'finish report');
  await vote(e2, e2.io.of('poll')[0].id, OPT.FIX);
  await e2.engine.handle(textEv('today'));
  assert.equal(e2.api.of('createTask')[0].a[1].due, 'today');
});

test('when? with no answer expires after 10 min -> saved with the guess, labelled auto', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'finish report');
  await vote(e, e.io.of('poll')[0].id, OPT.FIX);
  e.c.adv(11 * MIN);
  await e.engine.tick();
  assert.equal(e.api.of('createTask')[0].a[1].origin, 'auto');
  assert.equal(e.io.of('react').at(-1).emoji, '🕒');
});

test('reactions on the original: 👍 (any skin tone) = task, 📝 = note, first wins; poll then closed', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'call mom');
  await react(e, ev.id, '👍🏽');
  await react(e, ev.id, '📝');
  assert.equal(e.api.of('createTask').length, 1);
  assert.equal(e.api.of('createNote').length, 0);
  await vote(e, e.io.of('poll')[0].id, OPT.NOTE);        // poll is closed -> ignored
  assert.equal(e.api.of('createNote').length, 0);

  const e2 = env();
  const ev2 = textEv('random thought');
  await e2.engine.handle(ev2);                          // reaction BEFORE the poll goes out
  await react(e2, ev2.id, '📝');
  e2.c.adv(61_000); await e2.engine.tick();
  assert.equal(e2.api.of('createNote').length, 1);
  assert.equal(e2.io.of('poll').length, 0);             // nothing left to ask
});

test('reply y / n / note to the poll', async () => {
  for (const [ans, kind] of [['y', 'createTask'], ['t', 'createTask'], ['n', 'createNote'], ['note', 'createNote']]) {
    const e = env();
    await sendAndPoll(e, 'something');
    await e.engine.handle(textEv(ans, { quotedId: e.io.of('poll')[0].id }));
    assert.equal(e.api.of(kind).length, 1, ans);
    assert.equal(e.api.calls.filter((c) => c.op.startsWith('create')).length, 1);
  }
  const e = env();                                      // un-quoted "y" is just a new message
  await sendAndPoll(e, 'something');
  await e.engine.handle(textEv('y'));
  assert.equal(e.api.calls.filter((c) => c.op.startsWith('create')).length, 0);
});

test('unanswered after 2 h: guess applied, origin auto, 🕒 reaction', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'buy milk');
  e.c.adv(2 * HOUR - 61_000 - 1000);
  await e.engine.tick();
  assert.equal(e.api.of('createTask').length, 0);
  e.c.adv(2000);
  await e.engine.tick();
  assert.deepEqual(e.api.of('createTask')[0].a, ['buy milk', { origin: 'auto' }]);
  assert.deepEqual(e.io.of('react').at(-1), { op: 'react', id: ev.id, emoji: '🕒' });
  await vote(e, e.io.of('poll')[0].id, OPT.NOTE);        // too late
  assert.equal(e.api.of('createNote').length, 0);
  e.c.adv(HOUR); await e.engine.tick();
  assert.equal(e.api.of('createTask').length, 1);        // never applied twice
});

test('note guess applied as a note on timeout', async () => {
  const e = env();
  await sendAndPoll(e, 'idea: mess app');
  e.c.adv(2 * HOUR); await e.engine.tick();
  assert.equal(e.api.of('createNote')[0].a[1].origin, 'auto');
});

test('timeout is shortened to due-60min so the reminder is not lost', async () => {
  const e = env();
  e.api.guess = () => ({ is_task: true, confidence: 0.6, due: new Date(e.c.t + 90 * MIN).toISOString(), due_human: 'today 14:30', date_only: false });
  await e.engine.handle(textEv('dentist at 2:30'));      // due in 90 min -> deadline in 30 min
  e.c.adv(61_000); await e.engine.tick();
  e.c.adv(28 * MIN); await e.engine.tick();
  assert.equal(e.api.of('createTask').length, 0);
  e.c.adv(2 * MIN); await e.engine.tick();
  assert.equal(e.api.of('createTask').length, 1);

  const e2 = env();                                     // due in 20 min: the user still gets >= 5 min to answer
  e2.api.guess = () => ({ is_task: true, confidence: 0.6, due: new Date(e2.c.t + 20 * MIN).toISOString(), due_human: 'x', date_only: false });
  await e2.engine.handle(textEv('call now'));
  e2.c.adv(61_000); await e2.engine.tick();
  assert.equal(e2.api.of('createTask').length, 0);
  e2.c.adv(5 * MIN); await e2.engine.tick();
  assert.equal(e2.api.of('createTask').length, 1);
});

test('with a 60 s window: messages within 60 s -> ONE multi-select poll; the 61st second starts a new batch', async () => {
  const e = env({ cfg: { batchWindowMs: 60_000 } });
  await e.engine.handle(textEv('buy milk'));
  e.c.adv(20_000);
  await e.engine.handle(textEv('idea: mess app'));
  e.c.adv(30_000);
  await e.engine.handle(textEv('submit alpha fri 6pm'));
  e.c.adv(11_000); await e.engine.tick();                // 61 s after the first
  const polls = e.io.of('poll');
  assert.equal(polls.length, 1);
  assert.equal(polls[0].count, 0);                       // 0 = multi-select
  assert.match(polls[0].name, /Tick the ones that are tasks/);
  assert.equal(polls[0].values.length, 4);
  assert.equal(polls[0].values.at(-1), NONE_OPT);
  assert.match(polls[0].values[0], /^1\. buy milk$/);
  await e.engine.handle(textEv('late one'));             // arrives after the window closed
  e.c.adv(61_000); await e.engine.tick();
  assert.equal(e.io.of('poll').length, 2);
  assert.equal(e.io.of('poll')[1].count, 1);
});

test('multi poll: selection applied only after 45 s without change; tick = task, untick = note', async () => {
  const e = env();
  const evs = [textEv('buy milk'), textEv('idea: mess app'), textEv('submit alpha fri 6pm')];
  for (const ev of evs) await e.engine.handle(ev);
  e.c.adv(61_000); await e.engine.tick();
  const p = e.io.of('poll')[0];
  await vote(e, p.id, p.values[0]);
  e.c.adv(40_000); await e.engine.tick();
  assert.equal(e.api.calls.filter((c) => c.op.startsWith('create')).length, 0);
  await vote(e, p.id, p.values[0], p.values[2]);          // changed her mind: timer restarts
  e.c.adv(44_000); await e.engine.tick();
  assert.equal(e.api.calls.filter((c) => c.op.startsWith('create')).length, 0);
  e.c.adv(2_000); await e.engine.tick();
  assert.deepEqual(e.api.of('createTask').map((c) => c.a[0]), ['buy milk', 'submit alpha fri 6pm']);
  assert.deepEqual(e.api.of('createNote').map((c) => c.a[0]), ['idea: mess app']);
  assert.deepEqual(e.io.of('react').map((r) => r.emoji), ['✅', '📝', '✅']);
  assert.equal(e.io.of('text').length, 0);
});

test('multi poll: "None, all notes"; reply y applies to all; a 👍 on one item resolves just that one', async () => {
  let e = env();
  for (const t of ['a one', 'b two']) await e.engine.handle(textEv(t));
  e.c.adv(61_000); await e.engine.tick();
  let p = e.io.of('poll')[0];
  await vote(e, p.id, NONE_OPT, p.values[0]);
  e.c.adv(46_000); await e.engine.tick();
  assert.equal(e.api.of('createNote').length, 2);

  e = env();
  for (const t of ['a one', 'b two']) await e.engine.handle(textEv(t));
  e.c.adv(61_000); await e.engine.tick();
  await e.engine.handle(textEv('y', { quotedId: e.io.of('poll')[0].id }));
  assert.equal(e.api.of('createTask').length, 2);

  e = env();
  const a = textEv('a one'), b = textEv('b two');
  await e.engine.handle(a); await e.engine.handle(b);
  e.c.adv(61_000); await e.engine.tick();
  p = e.io.of('poll')[0];
  await react(e, a.id, '👍');
  await vote(e, p.id, p.values[0], p.values[1]);          // 'a' already answered by the reaction
  e.c.adv(46_000); await e.engine.tick();
  assert.deepEqual(e.api.of('createTask').map((c) => c.a[0]), ['a one', 'b two']);
  assert.equal(e.api.of('createTask').length, 2);
});

test('more than 11 messages in a batch -> several multi polls', async () => {
  const e = env();
  for (let i = 0; i < 13; i++) await e.engine.handle(textEv(`item ${i}`));
  e.c.adv(61_000); await e.engine.tick();
  assert.deepEqual(e.io.of('poll').map((p) => p.values.length), [12, 3]);
});

test('mode: ask (default) always polls; auto asks only below 0.75; persists across restarts', async () => {
  const e = env();
  e.api.guess = () => ({ is_task: true, confidence: 0.99, due: null, due_human: 'no date' });
  await sendAndPoll(e, 'buy milk');
  assert.equal(e.io.of('poll').length, 1);               // even at 0.99 in ask mode
  await e.engine.handle(textEv('mode auto'));
  assert.match(e.io.texts().at(-1), /^🤖 mode: auto/);
  const e2 = { ...e, engine: e.restart() };              // new process, same database
  assert.equal(e2.engine.mode(), 'auto');
  const ev = textEv('call dad');
  await e2.engine.handle(ev);
  e.c.adv(61_000); await e2.engine.tick();
  assert.equal(e.io.of('poll').length, 1);               // no new poll
  assert.deepEqual(e.api.of('createTask')[0].a, ['call dad', { origin: 'auto' }]);
  assert.deepEqual(e.io.of('react').at(-1), { op: 'react', id: ev.id, emoji: '✅' });
  e.api.guess = () => ({ is_task: true, confidence: 0.6, due: null, due_human: 'no date' });
  await sendAndPoll(e2, 'unsure thing');
  assert.equal(e.io.of('poll').length, 2);               // below 0.75 -> asks
  await e2.engine.handle(textEv('mode ask'));
  assert.equal(e.restart().mode(), 'ask');
});

test('t: / n: skip the poll; // is ignored', async () => {
  const e = env();
  const a = textEv('t: pay fees fri'), b = textEv('n: idea for sop');
  await e.engine.handle(a); await e.engine.handle(b); await e.engine.handle(textEv('// personal note'));
  e.c.adv(61_000); await e.engine.tick();
  assert.equal(e.io.of('poll').length, 0);
  assert.deepEqual(e.api.of('createTask')[0].a, ['pay fees fri', { origin: 'override' }]);
  assert.deepEqual(e.api.of('createNote')[0].a, ['idea for sop', { origin: 'override' }]);
  assert.deepEqual(e.io.of('react').map((r) => r.emoji), ['✅', '📝']);
  assert.equal(e.api.calls.filter((c) => c.op === 'classify').length, 0);
});

test('commands', async () => {
  const e = env();
  await e.engine.handle(textEv('t: buy milk'));
  await e.engine.handle(textEv('list'));
  assert.match(e.io.texts().at(-1), /^🤖 Open \(1\)\n#1 Buy milk/);
  await e.engine.handle(textEv('done 1'));
  assert.match(e.io.texts().at(-1), /^🤖 ✅ #1 done: Buy milk$/);
  await e.engine.handle(textEv('del #1'));
  assert.match(e.io.texts().at(-1), /deleted: Buy milk/);
  await e.engine.handle(textEv('undo'));
  assert.match(e.io.texts().at(-1), /^🤖 ↩️ undid done/);
  await e.engine.handle(textEv('note 1'));
  assert.match(e.io.texts().at(-1), /^🤖 #1 is now a note/);
  await e.engine.handle(textEv('done 77'));
  assert.match(e.io.texts().at(-1), /^🤖 ⚠️ no open item #77/);
  await e.engine.handle(textEv('help'));
  assert.match(e.io.texts().at(-1), /^🤖 Commands/);
  assert.equal(e.io.of('poll').length, 0);
});

test('voice note: always a task, no poll, one reply line; 📝 on the reply converts; ✏️ fixes the date', async () => {
  const e = env();
  const voice = { type: 'voice', id: 'V1', key: { remoteJid: 'x', fromMe: true, id: 'V1' }, seconds: 8, raw: { key: { id: 'V1' }, message: { audioMessage: {} } } };
  await e.engine.handle(voice);
  assert.equal(e.io.of('poll').length, 0);
  assert.equal(e.api.of('createTask')[0].a[1].origin, 'voice');
  assert.equal(e.io.of('text').length, 1);
  const line = e.io.of('text')[0];
  assert.match(line.text, /^🤖 #1 .+ · .+ · Inbox$/);
  assert.equal(line.quoted.key.id, 'V1');

  await react(e, line.id, '✏️');                         // fix the date
  const when = e.io.of('text')[1];
  assert.equal(when.text, '🤖 when?');
  await e.engine.handle(textEv('sat 10am'));
  assert.deepEqual(e.api.of('patchDue')[0].a, [1, 'sat 10am']);
  const edits = e.io.of('edit');
  assert.equal(edits.length, 2);
  assert.match(edits.find((x) => x.id === when.id).text, /when\? → #1 Sat 10:00/);
  assert.match(edits.find((x) => x.id === line.id).text, /^🤖 #1 .+ · Sat 10:00 · Inbox$/);

  await react(e, line.id, '📝');                         // convert to a note
  assert.deepEqual(e.api.of('setKind')[0].a, [1, 'note']);
  assert.deepEqual(e.io.of('react').at(-1), { op: 'react', id: 'V1', emoji: '📝' });
});

test('voice: too long, silence and transcription failure are reported, never silently dropped', async () => {
  const e = env();
  const mk = (id, seconds) => ({ type: 'voice', id, key: { id }, seconds, raw: { key: { id } } });
  await e.engine.handle(mk('V1', 400));
  assert.match(e.io.texts().at(-1), /too long/);
  e.io.transcript = '   ';
  await e.engine.handle(mk('V2', 5));
  assert.match(e.io.texts().at(-1), /couldn't hear anything/);
  e.io.transcribe = async () => { throw new Error('whisper exploded'); };
  await e.engine.handle(mk('V3', 5));
  assert.match(e.io.texts().at(-1), /couldn't transcribe/);
  assert.equal(e.api.of('createTask').length, 0);
});

test('state survives a restart: poll mapping lives in SQLite', async () => {
  const e = env();
  const ev = await sendAndPoll(e, 'buy milk');
  const pid = e.io.of('poll')[0].id;
  const fresh = e.restart();
  await fresh.handle({ type: 'vote', pollId: pid, selected: [OPT.TASK] });
  assert.equal(e.api.of('createTask').length, 1);
  assert.equal(e.io.of('react')[0].id, ev.id);
});

test('taskd down: the item stays unanswered and is retried (not lost)', async () => {
  const e = env();
  await sendAndPoll(e, 'buy milk');
  const real = e.api.createTask;
  e.api.createTask = async () => { throw Object.assign(new Error('taskd unreachable'), { status: 0 }); };
  await vote(e, e.io.of('poll')[0].id, OPT.TASK);
  assert.match(e.io.texts().at(-1), /taskd unreachable/);
  e.api.createTask = real;
  e.c.adv(2 * HOUR); await e.engine.tick();
  assert.equal(e.api.of('createTask').length, 1);
});

test('stats counts poll decrypt failures for the 22:00 review', async () => {
  const e = env();
  e.engine.pollFailure('P9', 'bad tag');
  assert.equal(e.engine.stats().poll_failures_today, 1);
  assert.ok(e.logs.some((l) => l.includes('POLL_DECRYPT_FAILED poll=P9')));
});

test('default: a single message gets its poll within seconds; a quick burst is still merged into one poll', async () => {
  const e = env();
  await e.engine.handle(textEv('buy milk'));
  e.c.adv(2_000); await e.engine.tick();
  assert.equal(e.io.of('poll').length, 0);                // still inside the 3 s grouping window
  e.c.adv(1_100); await e.engine.tick();
  assert.equal(e.io.of('poll').length, 1);                // poll out ~3 s after the message
  assert.equal(e.io.of('poll')[0].count, 1);
  e.c.adv(10_000);
  await e.engine.handle(textEv('a one')); e.c.adv(1_000);
  await e.engine.handle(textEv('b two')); e.c.adv(3_100); await e.engine.tick();
  assert.equal(e.io.of('poll').length, 2);
  assert.equal(e.io.of('poll')[1].count, 0);              // burst -> one multi-select poll
});
