// Portal facts beyond deadlines: every All Companies listing (credits, category, profile id), the profile popup details
// (CTC per program, location, eligibility, bond, test info) and the user's credit balance with a per-company breakdown.
import { canonicalCompanyKey, companyKey, roleKey, parseTime, sameCompany } from './store.mjs';

// ₹ amounts: "₹17.03 L", "₹1.25 Cr".
const trim = (n) => String(Number(n.toFixed(2)));
export const inr = (v) => v == null ? null : v >= 1e7 ? `₹${trim(v / 1e7)} Cr` : `₹${trim(v / 1e5)} L`;
const plausible = (v) => v != null && v >= 1e5 && v <= 5e8; // ₹1 L .. ₹50 Cr per year; anything else is a typo on the portal

// Salary rows per program -> "₹45.2 L CTC (gross ₹28 L, fixed ₹2.33 L/month) · INR 45.2 L (Base CTC: …)". The portal's
// numbers are typed by companies: "fixed" is monthly for some and annual for others, and some rows are garbage.
export function ctcText(details) {
  const sal = details?.salary || {};
  let rows = Object.entries(sal).filter(([, r]) => r && (r.ctc || r.stipend));
  const ug = rows.filter(([p]) => /b\.?\s?tech|dual|iddd|b\.?\s?s|b\.?\s?sc/i.test(p));
  if (ug.length) rows = ug; // prefer undergraduate / dual-degree rows when the portal lists several programs
  if (!rows.length) return { text: null, lpa: null };
  const cur = String(details?.fields?.['Currency Type'] || 'INR').trim().toUpperCase();
  if (cur !== 'INR') {
    // Foreign offers: show the numbers as entered, in their currency (no lakh/crore, no INR sanity ranges).
    const fx = (v) => v == null ? null : `${cur === 'OTHER' ? '' : cur + ' '}${Number(v).toLocaleString('en-US')}`.trim();
    const d = [...new Set(rows.map(([, r]) => `${fx(r.ctc) || fx(r.stipend)} CTC${r.gross && r.gross !== r.ctc ? ` (gross ${fx(r.gross)})` : ''}`))];
    const other = rows.map(([, r]) => r.other).find(Boolean);
    return { text: `${d.join(' / ')}${cur === 'OTHER' ? ' (currency not stated)' : ''}${other ? ` · ${String(other).replace(/\s+/g, ' ').slice(0, 140)}` : ''}`, lpa: null };
  }
  const one = (r) => {
    if (!plausible(r.ctc)) return r.stipend ? `${inr(r.stipend)} stipend` : 'portal value garbled — check the portal';
    const parts = [];
    if (plausible(r.gross) && r.gross !== r.ctc && r.gross >= r.ctc * 0.2 && r.gross <= r.ctc * 1.05) parts.push(`gross ${inr(r.gross)}`);
    if (r.fixed != null && r.fixed * 12 >= r.ctc * 0.1 && r.fixed * 12 <= r.ctc * 1.2 && r.fixed < (r.gross || r.ctc) / 3) parts.push(`fixed ${inr(r.fixed)}/month`);
    else if (plausible(r.fixed) && r.fixed <= r.ctc * 1.05 && r.fixed >= r.ctc * 0.1) parts.push(`fixed ${inr(r.fixed)}`);
    return `${inr(r.ctc)} CTC${parts.length ? ` (${parts.join(', ')})` : ''}`;
  };
  const label = (p) => p.replace(/DUAL DEGREE/i, 'DD').replace(/B\.TECH/i, 'B.Tech');
  const distinct = [...new Map(rows.map(([p, r]) => [one(r), p])).entries()];
  const main = distinct.length === 1 ? distinct[0][0] : distinct.map(([txt, p]) => `${label(p)}: ${txt}`).join(' / ');
  const other = rows.map(([, r]) => r.other || (r.esops && !/^\d+$/.test(r.esops) ? r.esops : null)).find(Boolean);
  const otherText = other ? String(other).replace(/\s+/g, ' ').trim() : '';
  const good = rows.map(([, r]) => r.ctc).filter(plausible);
  return { text: `${main}${otherText ? ` · ${otherText.length > 160 ? otherText.slice(0, 158) + '…' : otherText}` : ''}`, lpa: good.length ? Math.max(...good) / 1e5 : null };
}

// All Companies rows from a snapshot -> listings (+ profile_id link on matching opportunities).
export function recordListings(tracker, snap, t = tracker.now()) {
  for (const c of snap.companies || []) {
    if (!c?.profile_id || !c.company) continue;
    tracker.run(`INSERT INTO listings(profile_id,company,company_key,role,credits,category,deadline,action,registered_count,external_link,seen_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET company=excluded.company, company_key=excluded.company_key,
      role=excluded.role, credits=excluded.credits, category=excluded.category, deadline=excluded.deadline, action=excluded.action,
      registered_count=excluded.registered_count, external_link=excluded.external_link, seen_at=excluded.seen_at`,
    String(c.profile_id), c.company, canonicalCompanyKey(c.company), c.role || null, c.credits ?? null, c.category || null,
    c.deadline ? parseTime(c.deadline).ts : null, c.action || null, c.registered_count ?? null, c.external_link || null, t);
    const o = tracker.findOpportunity(c.company, c.role, { portal: true });
    if (o && o.profile_id !== String(c.profile_id) && (!o.profile_id || o.role_key === roleKey(c.role))) tracker.run('UPDATE opportunities SET profile_id=? WHERE id=?', String(c.profile_id), o.id);
  }
  for (const a of snap.applied || []) {
    if (a?.credits == null) continue;
    tracker.run('UPDATE portal_applications SET credits=? WHERE key=?', a.credits, `${canonicalKeyForApplied(a.company)}|${roleKey(a.role)}`);
  }
  if (snap.credits && Object.keys(snap.credits).length) tracker.kvSet('portal_credits', { ...snap.credits, at: t });
}
// portal_applications keys use companyKey (not canonical); keep identical to recordPortalApplications.
const canonicalKeyForApplied = (name) => companyKey(name);

// Profile ids whose details are missing or older than maxAge: listings you can still act on first.
export function missingProfiles(tracker, { limit = 25, maxAge = 24 * 3600, t = tracker.now() } = {}) {
  return tracker.all(`SELECT profile_id FROM listings WHERE details_at IS NULL OR details_at < ?
    ORDER BY CASE WHEN action IN ('Register','Update Remove','Applied','Yet To Open') THEN 0 ELSE 1 END, details_at IS NOT NULL, deadline DESC LIMIT ?`, t - maxAge, limit)
    .map(r => r.profile_id);
}

// `placement profiles` output -> listings.details + CTC/location on the linked opportunities (portal is authoritative).
export function recordProfiles(tracker, payload, t = tracker.now()) {
  let n = 0;
  for (const [pid, d] of Object.entries(payload?.profiles || {})) {
    if (!d || d.error) continue;
    const { text, lpa } = ctcText(d);
    const location = d.fields?.['Job Location'] || null;
    tracker.run('UPDATE listings SET details=?, ctc_lpa=?, ctc_text=?, location=?, details_at=? WHERE profile_id=?', JSON.stringify(d), lpa, text, location, t, String(pid));
    const l = tracker.one('SELECT * FROM listings WHERE profile_id=?', String(pid));
    const o = tracker.one('SELECT * FROM opportunities WHERE profile_id=?', String(pid)) || (l && tracker.findOpportunity(l.company, l.role));
    if (o && (text || location)) {
      const note = o.ctc && text && o.ctc !== text && !String(o.notes || '').includes(`chat CTC: ${o.ctc}`) ? `chat CTC: ${o.ctc}` : null;
      tracker.run(`UPDATE opportunities SET ctc=COALESCE(?,ctc), location=COALESCE(?,location), profile_id=?, updated_at=?,
        notes=CASE WHEN ? IS NULL THEN notes WHEN notes IS NULL THEN ? ELSE notes || char(10) || ? END WHERE id=?`,
      text, location, String(pid), t, note, note, note, o.id);
    }
    n++;
  }
  return { recorded: n };
}

// Details of one listing for an opportunity (by profile id, else by company+role).
export function listingFor(tracker, o) {
  if (o.profile_id) { const l = tracker.one('SELECT * FROM listings WHERE profile_id=?', o.profile_id); if (l) return l; }
  const rk = o.role_key ?? roleKey(o.role);
  return tracker.all('SELECT * FROM listings').find(l => sameCompany(l.company_key, o.company_key) && roleKey(l.role) === rk) || null;
}

// Credits: balance + where they went. The portal charges once per company, at its highest-credit role (verified:
// sum over companies of max(role credits) == "Used Credits").
export function creditsText(tracker, t = tracker.now()) {
  const c = tracker.kvGet('portal_credits');
  const apps = tracker.all('SELECT company, role, credits FROM portal_applications WHERE credits IS NOT NULL');
  if (!c && !apps.length) return '💳 No credit data from the portal yet.';
  const byCompany = new Map();
  for (const a of apps) {
    const k = canonicalCompanyKey(a.company);
    const cur = byCompany.get(k) || { name: a.company, credits: 0, roles: 0, category: null };
    cur.roles++;
    if (a.credits >= cur.credits) {
      cur.credits = a.credits;
      const ls = tracker.all('SELECT role, category FROM listings WHERE company_key=?', k);
      const l = ls.find(x => roleKey(x.role) === roleKey(a.role)) || ls[0];
      cur.category = l?.category || cur.category;
    }
    byCompany.set(k, cur);
  }
  const list = [...byCompany.values()].sort((a, b) => b.credits - a.credits || a.name.localeCompare(b.name));
  const sum = list.reduce((s, x) => s + x.credits, 0);
  const cats = new Map();
  for (const x of list) cats.set(x.category || 'Other', (cats.get(x.category || 'Other') || 0) + x.credits);
  const short = (n) => n.replace(/\([^)]*\)/g, '').replace(/\b(private|pvt\.?|limited|ltd\.?|llp|inc\.?|india|technologies|solutions)\b/gi, '').replace(/\s+/g, ' ').replace(/[\s.,]+$/, '').trim();
  const lines = [c ? `💳 Credits: ${c.balance} left of ${c.total} (${c.used} used)${c.incentive_points != null ? ` · incentive points ${c.incentive_points}` : ''}` : '💳 Credits'];
  lines.push(`By category: ${[...cats.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  lines.push(`By company (${list.length}; charged once per company, at its highest role):`);
  lines.push(list.map(x => `${short(x.name)} ${x.credits}${x.roles > 1 ? ` (${x.roles} roles)` : ''}`).join(' · '));
  if (c && c.used !== sum) lines.push(`(Breakdown sums to ${sum}, portal says ${c.used} used — the portal's rule may have changed; trust the portal total.)`);
  if (c?.at && t - c.at > 3 * 3600) lines.push(`(portal checked ${Math.round((t - c.at) / 3600)} h ago)`);
  return lines.join('\n');
}

// Extra credits registering for this role would cost now (0 if the company is already charged at least that much).
export function extraCredits(tracker, o, listing) {
  if (!listing?.credits) return null;
  const charged = Math.max(0, ...tracker.all('SELECT company, credits FROM portal_applications WHERE credits IS NOT NULL')
    .filter(a => sameCompany(canonicalCompanyKey(a.company), o.company_key)).map(a => a.credits));
  return Math.max(0, listing.credits - charged);
}

// Applied list summary: counts, shortlists per stage, rejections, offers (portal Applied Companies is the source).
export function applicationsText(tracker, t = tracker.now()) {
  const rows = tracker.all('SELECT company, role, status, fields FROM portal_applications ORDER BY company, role');
  if (!rows.length) return '📋 No applications recorded from the portal yet.';
  const short = (n) => n.replace(/\([^)]*\)/g, '').replace(/\b(private|pvt\.?|limited|ltd\.?|llp|inc\.?|india|technologies|solutions)\b/gi, '').replace(/\s+/g, ' ').replace(/[\s.,]+$/, '').trim();
  const companies = new Set(rows.map(r => canonicalCompanyKey(r.company)));
  const stage = { yes: [], no: [], gd: [], gdNo: [], iv: [], ivNo: [], offer: [] };
  for (const r of rows) {
    const f = JSON.parse(r.fields || '{}');
    const name = `${short(r.company)} · ${r.role}`;
    const yes = (v) => /^(yes|y)$/i.test(String(v || '').trim()), no = (v) => /^(no|n)$/i.test(String(v || '').trim());
    if (yes(f['Test SL'])) stage.yes.push(name); else if (no(f['Test SL'])) stage.no.push(name);
    if (yes(f['GD SL'])) stage.gd.push(name); else if (no(f['GD SL'])) stage.gdNo.push(name);
    if (yes(f['Interview SL'])) stage.iv.push(name); else if (no(f['Interview SL'])) stage.ivNo.push(name);
    if (r.status && !['-', ''].includes(r.status.trim())) stage.offer.push(`${name}: ${r.status}`);
  }
  const decided = new Set([...stage.yes, ...stage.no, ...stage.gd, ...stage.gdNo, ...stage.iv, ...stage.ivNo]);
  const lines = [`📋 Applied: ${rows.length} roles at ${companies.size} companies`,
    `Shortlisted — test ${stage.yes.length} · GD ${stage.gd.length} · interview ${stage.iv.length} · offers ${stage.offer.length}`];
  const sec = (label, list) => { if (list.length) lines.push(`${label}:`, ...list.map(x => `• ${x}`)); };
  sec('Test shortlist ✓', stage.yes); sec('GD shortlist ✓', stage.gd); sec('Interview shortlist ✓', stage.iv); sec('Offer status', stage.offer);
  const notSl = [...stage.no.map(x => `${x} (test)`), ...stage.gdNo.map(x => `${x} (GD)`), ...stage.ivNo.map(x => `${x} (interview)`)];
  if (notSl.length) lines.push(`Not shortlisted: ${notSl.join('; ')}`);
  lines.push(`No result yet: ${rows.length - decided.size} roles`);
  const snap = tracker.kvGet('portal_sync_at');
  if (snap && t - snap > 50 * 60) lines.push(`(portal checked ${Math.round((t - snap) / 60)} min ago)`);
  return lines.join('\n');
}
