// Pure-ish state machine for the self-chat. No Baileys imports: `io` and `api` are injected, so tests drive it directly.
//   io:  sendText(text,{quoted}) -> {id,key} | sendPoll(name,values,count,{quoted}) -> {id,key,creation}
//        react(key,emoji) | edit(key,text) | transcribe(raw) -> {text,seconds}
//   api: taskd client (see api.mjs)
import { toJSON, fromJSON, compactCreation, compactMsg } from './db.mjs';

export const OPT = { TASK: '✅ Task', NOTE: '📝 Note', FIX: '✏️ Task, fix date' };
export const NONE_OPT = '📝 None, all notes';
export const DEFAULTS = {
  batchWindowMs: 3_000, settleMs: 45_000, timeoutMs: 2 * 3600_000, minDeadlineMs: 5 * 60_000,
  whenTtlMs: 10 * 60_000, autoConfidence: 0.75, maxMulti: 11, maxVoiceSeconds: 180, tzOffsetMs: 19_800_000,
};

const NONE_WORDS = /^(none|no|nil|skip|no date|nothing)$/i;
const YES = /^(y|yes|t|task)$/i;
const NO = /^(n|no|note)$/i;
const stripEmoji = (e) => e.replace(/[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, '');
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

export class Engine {
  constructor({ db, api, io, now = Date.now, log = () => {}, cfg = {} }) {
    this.db = db; this.api = api; this.io = io; this.now = now; this.log = log;
    this.cfg = { ...DEFAULTS, ...cfg };
    this.voiceQueue = Promise.resolve();
  }

  // ------------------------------------------------------------------ settings
  mode() { return this.db.get("SELECT v FROM settings WHERE k='mode'")?.v || 'ask'; }
  setMode(m) { this.db.run("INSERT INTO settings(k,v) VALUES('mode',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", m); }

  stats() {
    const dayStart = Math.floor((this.now() + this.cfg.tzOffsetMs) / 86400000) * 86400000 - this.cfg.tzOffsetMs;
    return {
      poll_failures_today: this.db.get('SELECT COUNT(*) n FROM poll_failures WHERE ts >= ?', dayStart).n,
      pending: this.db.get("SELECT COUNT(*) n FROM pending WHERE status IN ('queued','polled','awaiting_date')").n,
      mode: this.mode(),
    };
  }

  // ------------------------------------------------------------------ entry points
  async handle(ev) {
    try {
      if (ev.type === 'text') return await this.onText(ev);
      if (ev.type === 'voice') return this.onVoice(ev);
      if (ev.type === 'reaction') return await this.onReaction(ev);
      if (ev.type === 'vote') return await this.onVote(ev);
    } catch (e) {
      this.log('ERROR', `handle ${ev.type} failed: ${e.message}`);
      await this.say(`⚠️ ${e.message}`).catch(() => {});
    }
  }

  async say(text, quoted) {
    try { return await this.io.sendText(text, { quoted }); }
    catch (e) { this.log('ERROR', `could not send reply: ${e.message}`); return null; }
  }

  async react(key, emoji) {
    try { await this.io.react(key, emoji); } catch (e) { this.log('ERROR', `react failed: ${e.message}`); }
  }

  // ------------------------------------------------------------------ text
  async onText(ev) {
    const t = ev.text.trim();
    if (!t || t.startsWith('//')) return;
    const when = this.openWhen();
    const cmd = this.parseCommand(t);
    if (cmd && !(when && cmd.name === 'today')) return this.runCommand(cmd);
    if (when && (await this.answerWhen(ev, when))) return;
    if (ev.quotedId && (await this.answerPollByReply(ev, t))) return;
    const ov = t.match(/^([tn]):\s*(.+)$/is);
    if (ov) return this.direct(ev, ov[1].toLowerCase() === 't' ? 'task' : 'note', ov[2].trim());
    return this.queueText(ev, t);
  }

  parseCommand(t) {
    const l = t.toLowerCase();
    if (['list', 'today', 'week', 'undo', 'help', 'open'].includes(l)) return { name: l === 'open' ? 'list' : l };
    const mode = l.match(/^mode\s+(ask|auto)$/);
    if (mode) return { name: 'mode', value: mode[1] };
    if (l === 'mode') return { name: 'mode' };
    const m = l.match(/^(done|del|delete|rm|task|note)\s+#?(\d+)$/);
    if (m) return { name: m[1] === 'delete' || m[1] === 'rm' ? 'del' : m[1], id: Number(m[2]) };
    return null;
  }

  fmtItem(v) {
    return `#${v.id} ${v.title}${v.due ? ` · ${v.due_human}` : ''}${v.list && v.list !== 'Inbox' ? ` · ${v.list}` : ''}`;
  }

  fmtList(title, items) {
    if (!items.length) return `${title}: nothing 🙂`;
    const lines = items.slice(0, 40).map((v) => this.fmtItem(v));
    if (items.length > 40) lines.push(`…and ${items.length - 40} more`);
    return `${title} (${items.length})\n${lines.join('\n')}`;
  }

  async runCommand(c) {
    switch (c.name) {
      case 'list': return void (await this.say(this.fmtList('Open', await this.api.list('open'))));
      case 'week': return void (await this.say(this.fmtList('This week', await this.api.list('week'))));
      case 'today': {
        const [od, td] = await Promise.all([this.api.list('overdue'), this.api.list('today')]);
        const parts = [];
        if (od.length) parts.push(this.fmtList('⚠️ Overdue', od));
        parts.push(this.fmtList('Today', td.filter((x) => !od.some((o) => o.id === x.id))));
        return void (await this.say(parts.join('\n')));
      }
      case 'done': {
        const r = await this.api.done(c.id);
        return void (await this.say(`✅ #${r.id} done: ${r.title}${r.recurring_next ? ` · next ${r.recurring_next}` : ''}`));
      }
      case 'del': {
        const r = await this.api.del(c.id);
        return void (await this.say(`🗑 #${r.id} deleted: ${r.title} (send "undo" to restore)`));
      }
      case 'undo': {
        const r = await this.api.undo();
        return void (await this.say(`↩️ undid ${r.undone}: ${this.fmtItem(r.item)}`));
      }
      case 'task':
      case 'note': {
        const r = await this.api.setKind(c.id, c.name);
        return void (await this.say(`#${r.id} is now a ${r.kind}: ${r.title}${r.due ? ` · ${r.due_human}` : ''}`));
      }
      case 'mode': {
        if (c.value) this.setMode(c.value);
        const m = this.mode();
        return void (await this.say(m === 'ask'
          ? 'mode: ask (I confirm every message with a poll)'
          : `mode: auto (I only ask when unsure, confidence < ${this.cfg.autoConfidence})`));
      }
      case 'help':
        return void (await this.say([
          'Commands', 'list · today · week', 'done N · del N · undo', 'task N · note N (fix how something was filed)',
          'mode ask | mode auto', 't: <text> file a task now · n: <text> file a note now · // <text> ignore',
          'Anything else: I ask with a poll (✅ Task / 📝 Note / ✏️ Task, fix date). Voice notes are always tasks.',
        ].join('\n')));
    }
  }

  // ------------------------------------------------------------------ direct (t:/n:) + queueing
  async direct(ev, kind, text) {
    const res = kind === 'task' ? await this.api.createTask(text, { origin: 'override' })
      : await this.api.createNote(text, { origin: 'override' });
    await this.react(ev.key, kind === 'task' ? '✅' : '📝');
    this.log('INFO', `direct ${kind} #${res.id}`);
  }

  async queueText(ev, text) {
    let guess;
    try { guess = await this.api.classify(text); }
    catch (e) {
      this.log('ERROR', `classify failed (${e.message}); defaulting to task guess`);
      guess = { is_task: true, confidence: 0, due: null, due_human: 'no date' };
    }
    const n = this.now();
    if (this.mode() === 'auto' && guess.confidence >= this.cfg.autoConfidence) {
      const kind = guess.is_task ? 'task' : 'note';
      const res = kind === 'task' ? await this.api.createTask(text, { origin: 'auto' }) : await this.api.createNote(text, { origin: 'auto' });
      await this.react(ev.key, kind === 'task' ? '✅' : '📝');
      this.log('INFO', `auto-filed ${kind} #${res.id} (conf ${guess.confidence})`);
      return;
    }
    let deadline = n + this.cfg.timeoutMs;
    if (guess.is_task && guess.due) {
      deadline = Math.min(deadline, Math.max(Date.parse(guess.due) - 3600_000, n + this.cfg.minDeadlineMs));
    }
    let batch = this.db.get("SELECT * FROM batches WHERE state='collecting' AND close_ts > ? ORDER BY first_ts DESC LIMIT 1", n);
    if (!batch) {
      batch = { batch_id: `b${n}`, state: 'collecting', first_ts: n, close_ts: n + this.cfg.batchWindowMs };
      this.db.run('INSERT INTO batches(batch_id,state,first_ts,close_ts) VALUES(?,?,?,?)', batch.batch_id, 'collecting', batch.first_ts, batch.close_ts);
    }
    this.db.run(`INSERT OR IGNORE INTO pending(orig_id,orig_key,orig_msg,text,guess,batch_id,status,created_ts,deadline_ts)
                 VALUES(?,?,?,?,?,?,'queued',?,?)`, ev.id, toJSON(compactMsg(ev.key, text).key), toJSON(compactMsg(ev.key, text)), text, toJSON(guess), batch.batch_id, n, deadline);
  }

  // ------------------------------------------------------------------ polls
  guessLabel(g) {
    return g.is_task ? (g.due ? `Task, due ${g.due_human}` : 'Task, no date') : 'Note';
  }

  async tick() {
    const n = this.now();
    for (const b of this.db.all("SELECT * FROM batches WHERE state='collecting' AND close_ts <= ?", n)) {
      try { await this.createPolls(b); } catch (e) { this.log('ERROR', `poll creation failed, will retry: ${e.message}`); }
    }
    for (const p of this.db.all("SELECT * FROM polls WHERE kind='multi' AND resolved_ts IS NULL AND last_vote_ts IS NOT NULL AND last_vote_ts <= ?", n - this.cfg.settleMs)) {
      try { await this.resolveMulti(p); } catch (e) { this.log('ERROR', `multi resolve failed: ${e.message}`); }
    }
    for (const it of this.db.all("SELECT * FROM pending WHERE status IN ('queued','polled') AND deadline_ts <= ?", n)) {
      try { await this.autoApply(it); } catch (e) { this.log('ERROR', `auto-apply failed for ${it.orig_id}: ${e.message}`); }
    }
    for (const w of this.db.all("SELECT * FROM whens WHERE state='open' AND created_ts <= ?", n - this.cfg.whenTtlMs)) {
      try { await this.expireWhen(w); } catch (e) { this.log('ERROR', `when expiry failed: ${e.message}`); }
    }
  }

  async createPolls(batch) {
    const items = this.db.all("SELECT * FROM pending WHERE batch_id=? AND status='queued' ORDER BY created_ts", batch.batch_id);
    if (items.length === 0) {
      this.db.run("UPDATE batches SET state='done' WHERE batch_id=?", batch.batch_id);
      return;
    }
    if (items.length === 1) {
      await this.sendSingle(batch, items[0]);
    } else {
      for (let i = 0; i < items.length; i += this.cfg.maxMulti) await this.sendMulti(batch, items.slice(i, i + this.cfg.maxMulti));
    }
    this.db.run("UPDATE batches SET state='polled' WHERE batch_id=?", batch.batch_id);
  }

  async sendSingle(batch, it) {
    const g = fromJSON(it.guess);
    const q = `🤖 ${trunc(oneLine(it.text), 60)} → guess: ${this.guessLabel(g)}`;
    const sent = await this.io.sendPoll(q, [OPT.TASK, OPT.NOTE, OPT.FIX], 1, { quoted: fromJSON(it.orig_msg) });
    this.db.run('INSERT INTO polls(poll_id,batch_id,kind,creation,options,created_ts) VALUES(?,?,?,?,?,?)',
      sent.id, batch.batch_id, 'single', toJSON(compactCreation(sent.creation)), toJSON([{ orig_id: it.orig_id }]), this.now());
    this.db.run("UPDATE pending SET status='polled' WHERE orig_id=?", it.orig_id);
    this.log('INFO', `poll ${sent.id} sent (single)`);
  }

  async sendMulti(batch, items) {
    const opts = items.map((it, i) => ({ name: trunc(`${i + 1}. ${oneLine(it.text)}`, 80), orig_id: it.orig_id }));
    const values = [...opts.map((o) => o.name), NONE_OPT];
    const sent = await this.io.sendPoll('🤖 Tick the ones that are tasks (untick = note)', values, 0);
    this.db.run('INSERT INTO polls(poll_id,batch_id,kind,creation,options,created_ts) VALUES(?,?,?,?,?,?)',
      sent.id, batch.batch_id, 'multi', toJSON(compactCreation(sent.creation)), toJSON(opts), this.now());
    for (const it of items) this.db.run("UPDATE pending SET status='polled' WHERE orig_id=?", it.orig_id);
    this.log('INFO', `poll ${sent.id} sent (multi, ${items.length} items)`);
  }

  // ------------------------------------------------------------------ answers: first answer wins
  async resolveItem(origId, decision, via) {
    const it = this.db.get('SELECT * FROM pending WHERE orig_id=?', origId);
    if (!it) return false;
    if (it.status === 'resolved' || it.status === 'awaiting_date') {
      this.log('INFO', `ignored later answer (${via}) for ${origId}; already ${it.decision || it.status}`);
      return false;
    }
    const prev = it.status;
    const key = fromJSON(it.orig_key);
    if (decision === 'fix') {
      this.db.run("UPDATE pending SET status='awaiting_date', decision='fix', via=? WHERE orig_id=?", via, origId);
      await this.startWhen({ origId, origKey: key, quoted: fromJSON(it.orig_msg) });
      this.finishPollsFor(it.batch_id);
      return true;
    }
    this.db.run("UPDATE pending SET status='resolved', decision=?, via=? WHERE orig_id=? AND status=?", decision, via, origId, prev);
    try {
      const origin = via === 'auto' ? 'auto' : 'typed';
      const res = decision === 'task' ? await this.api.createTask(it.text, { origin }) : await this.api.createNote(it.text, { origin });
      this.db.run('UPDATE pending SET short_id=? WHERE orig_id=?', res.id, origId);
      await this.react(key, via === 'auto' ? '🕒' : decision === 'task' ? '✅' : '📝');
      this.log('INFO', `${via}: ${decision} #${res.id}`);
    } catch (e) {
      this.db.run('UPDATE pending SET status=?, decision=NULL, via=NULL WHERE orig_id=?', prev, origId);   // retry later
      throw e;
    }
    this.finishPollsFor(it.batch_id);
    return true;
  }

  finishPollsFor(batchId) {
    for (const p of this.db.all('SELECT * FROM polls WHERE batch_id=? AND resolved_ts IS NULL', batchId)) {
      const ids = fromJSON(p.options).filter((o) => o.orig_id).map((o) => o.orig_id);
      const open = ids.filter((id) => ['queued', 'polled'].includes(this.db.get('SELECT status FROM pending WHERE orig_id=?', id)?.status));
      if (open.length === 0) this.db.run('UPDATE polls SET resolved_ts=? WHERE poll_id=?', this.now(), p.poll_id);
    }
  }

  async autoApply(it) {
    const g = fromJSON(it.guess);
    await this.resolveItem(it.orig_id, g.is_task ? 'task' : 'note', 'auto');
  }

  async onVote({ pollId, selected }) {
    const poll = this.db.get('SELECT * FROM polls WHERE poll_id=?', pollId);
    if (!poll) return this.log('WARN', `vote for unknown poll ${pollId}`);
    if (poll.resolved_ts) return this.log('INFO', `ignored later vote on resolved poll ${pollId}`);
    if (poll.kind === 'multi') {
      this.db.run('UPDATE polls SET last_selection=?, last_vote_ts=? WHERE poll_id=?', toJSON(selected), this.now(), pollId);
      return;
    }
    if (!selected.length) return;                                    // vote retracted
    const decision = { [OPT.TASK]: 'task', [OPT.NOTE]: 'note', [OPT.FIX]: 'fix' }[selected[0]];
    if (!decision) return this.log('WARN', `unknown option ${JSON.stringify(selected[0])}`);
    await this.resolveItem(fromJSON(poll.options)[0].orig_id, decision, 'poll');
  }

  pollFailure(pollId, reason) {
    this.db.run('INSERT INTO poll_failures(ts, poll_id, reason) VALUES(?,?,?)', this.now(), pollId, reason);
    this.log('ERROR', `POLL_DECRYPT_FAILED poll=${pollId} reason=${reason}`);
  }

  async resolveMulti(poll) {
    const opts = fromJSON(poll.options);
    const sel = new Set(fromJSON(poll.last_selection) || []);
    const none = sel.has(NONE_OPT);
    this.db.run('UPDATE polls SET resolved_ts=? WHERE poll_id=?', this.now(), poll.poll_id);
    for (const o of opts) await this.resolveItem(o.orig_id, !none && sel.has(o.name) ? 'task' : 'note', 'poll');
  }

  async answerPollByReply(ev, t) {
    const poll = this.db.get('SELECT * FROM polls WHERE poll_id=? AND resolved_ts IS NULL', ev.quotedId);
    if (!poll) return false;
    const decision = YES.test(t) ? 'task' : NO.test(t) ? 'note' : null;
    if (!decision) return false;
    if (poll.kind === 'multi') this.db.run('UPDATE polls SET resolved_ts=? WHERE poll_id=?', this.now(), poll.poll_id);
    for (const o of fromJSON(poll.options).filter((x) => x.orig_id)) await this.resolveItem(o.orig_id, decision, 'reply');
    if (poll.kind === 'single') this.db.run('UPDATE polls SET resolved_ts=? WHERE poll_id=?', this.now(), poll.poll_id);
    return true;
  }

  // ------------------------------------------------------------------ reactions
  async onReaction({ targetId, emoji }) {
    const e = stripEmoji(emoji || '');
    if (!e) return;                                                  // reaction removed
    const decision = ['👍', '✅'].includes(e) ? 'task' : e === '📝' ? 'note' : e === '\u270F' ? 'fix' : null;
    if (!decision) return;
    const it = this.db.get('SELECT * FROM pending WHERE orig_id=?', targetId);
    if (it) {
      await this.resolveItem(targetId, decision, 'reaction');
      return;
    }
    const vr = this.db.get('SELECT * FROM voice_replies WHERE reply_id=?', targetId);
    if (vr && decision === 'note') {
      const r = await this.api.setKind(vr.short_id, 'note');
      await this.edit(fromJSON(vr.reply_key), `#${r.id} saved as a note: ${r.title}`);
      await this.react(fromJSON(vr.voice_key), '📝');
    } else if (vr && decision === 'fix') {
      const line = this.voiceLine(await this.api.get(vr.short_id));
      await this.startWhen({ shortId: vr.short_id, replyId: vr.reply_id, quoted: { key: fromJSON(vr.reply_key), message: { conversation: line } } });
    }
  }

  // ------------------------------------------------------------------ "when?" flow
  openWhen() { return this.db.get("SELECT * FROM whens WHERE state='open' ORDER BY created_ts DESC LIMIT 1"); }

  async startWhen({ origId, origKey, shortId, replyId, quoted }) {
    const sent = await this.io.sendText('when?', { quoted });
    this.db.run('INSERT INTO whens(msg_id,msg_key,orig_id,orig_key,short_id,reply_id,state,created_ts) VALUES(?,?,?,?,?,?,?,?)',
      sent.id, toJSON(sent.key), origId ?? null, origKey ? toJSON(origKey) : null, shortId ?? null, replyId ?? null, 'open', this.now());
  }

  voiceLine(v) { return `🤖 #${v.id} ${v.title} · ${v.due ? v.due_human : 'no date'} · ${v.list}`; }

  async answerWhen(ev, when) {
    const t = ev.text.trim();
    const none = NONE_WORDS.test(t);
    const short = t.split(/\s+/).length <= 4;
    let res;
    try {
      if (when.short_id != null) {
        res = await this.api.patchDue(when.short_id, t);
      } else {
        if (!none && !(await this.api.classify(t)).due) throw Object.assign(new Error('could not read a date'), { status: 422 });
        const it = this.db.get('SELECT * FROM pending WHERE orig_id=?', when.orig_id);
        res = await this.api.createTask(it.text, { origin: 'typed', due: none ? 'none' : t });
        this.db.run("UPDATE pending SET status='resolved', decision='task', short_id=? WHERE orig_id=?", res.id, when.orig_id);
        await this.react(fromJSON(when.orig_key), '✅');
      }
    } catch (e) {
      if (e.status === 422 || e.status === 404) {
        if (!short) return false;                                    // looks like a brand-new message, not a date
        await this.say("couldn't read a date, try again or 'none'");
        return true;
      }
      throw e;
    }
    this.db.run("UPDATE whens SET state='done' WHERE msg_id=?", when.msg_id);
    await this.edit(fromJSON(when.msg_key), `when? → #${res.id} ${res.due ? res.due_human : 'no date'}`);
    const vr = this.db.get('SELECT * FROM voice_replies WHERE short_id=?', res.id);
    if (vr) await this.edit(fromJSON(vr.reply_key), this.voiceLine(res));
    return true;
  }

  async expireWhen(w) {
    this.db.run("UPDATE whens SET state='expired' WHERE msg_id=?", w.msg_id);
    if (w.short_id != null) return this.edit(fromJSON(w.msg_key), 'when? → no answer, date left as is');
    const it = this.db.get('SELECT * FROM pending WHERE orig_id=?', w.orig_id);
    if (!it || it.status !== 'awaiting_date') return;
    const res = await this.api.createTask(it.text, { origin: 'auto' });
    this.db.run("UPDATE pending SET status='resolved', decision='task', via='auto', short_id=? WHERE orig_id=?", res.id, w.orig_id);
    await this.react(fromJSON(w.orig_key), '🕒');
    await this.edit(fromJSON(w.msg_key), `when? → no answer, saved #${res.id} ${res.due ? res.due_human : 'no date'}`);
  }

  async edit(key, text) {
    try { await this.io.edit(key, text); } catch (e) { this.log('ERROR', `edit failed: ${e.message}`); }
  }

  // ------------------------------------------------------------------ voice notes: always tasks, no poll
  onVoice(ev) {
    this.voiceQueue = this.voiceQueue.then(() => this.processVoice(ev)).catch((e) => this.log('ERROR', `voice failed: ${e.message}`));
    return this.voiceQueue;
  }

  async processVoice(ev) {
    if (ev.seconds > this.cfg.maxVoiceSeconds) {
      await this.say(`voice note too long (${ev.seconds}s > ${this.cfg.maxVoiceSeconds}s), skipped`, ev.raw);
      return;
    }
    let tr;
    try { tr = await this.io.transcribe(ev.raw); }
    catch (e) { this.log('ERROR', `transcription failed: ${e.message}`); await this.say("couldn't transcribe that voice note", ev.raw); return; }
    const text = (tr.text || '').trim();
    if (!text) { await this.say("couldn't hear anything in that voice note", ev.raw); return; }
    const res = await this.api.createTask(text, { origin: 'voice' });
    const line = this.voiceLine(res);
    const sent = await this.io.sendText(line, { quoted: ev.raw });
    this.db.run('INSERT OR REPLACE INTO voice_replies(reply_id,reply_key,short_id,voice_key,ts) VALUES(?,?,?,?,?)',
      sent.id, toJSON(sent.key), res.id, toJSON(ev.key), this.now());
    this.log('INFO', `voice -> #${res.id} (${tr.seconds ?? '?'}s audio)`);
  }
}
