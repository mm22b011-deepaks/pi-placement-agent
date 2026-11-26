// Local API for taskd's scheduled messages. 127.0.0.1 only. There is deliberately NO recipient field:
// whatever is posted can only ever go to the self-chat (self.sendText -> SELF_PN).
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { RateLimited } from './self.mjs';

const ok = (token, header) => {
  const a = Buffer.from(header || ''), b = Buffer.from(`Bearer ${token}`);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function createHttp({ token, getSelf, engine, log }) {
  return http.createServer(async (req, res) => {
    const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      if (req.url === '/health') return reply(200, { ok: true, connected: !!getSelf() });
      if (!token || !ok(token, req.headers.authorization)) return reply(401, { detail: 'bad token' });
      if (req.method === 'GET' && req.url === '/stats') return reply(200, engine.stats());
      if (req.method === 'POST' && req.url === '/send') {
        let body = '';
        for await (const c of req) { body += c; if (body.length > 20_000) return reply(413, { detail: 'too large' }); }
        const { text, kind } = JSON.parse(body || '{}');
        if (!text || !['digest', 'evening', 'reminder'].includes(kind)) return reply(422, { detail: 'need text and kind=digest|evening|reminder' });
        const self = getSelf();
        if (!self) return reply(503, { detail: 'whatsapp not connected' });
        try { await self.sendText(text, { kind }); } catch (e) {
          if (e instanceof RateLimited) { log('WARN', `scheduled send refused: ${e.message}`); return reply(429, { detail: e.message }); }
          throw e;
        }
        return reply(200, { sent: true });
      }
      reply(404, { detail: 'not found' });
    } catch (e) { log('ERROR', `http: ${e.message}`); reply(500, { detail: 'internal error' }); }
  });
}
