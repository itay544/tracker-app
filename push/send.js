'use strict';
/*
 * Push sender (runs from GitHub Actions every ~5 minutes).
 * 1. Countdown alerts for to-dos / tasks (week, 5 days, 2 days, day, 2 hours, hour before)
 * 2. NEW: alerts for every new / updated comment (per account: acc[].cm)
 * 3. NEW: one daily reminder at a chosen hour about open items (per account: acc[].dl, acc[].dlT)
 * Rules per account come from settings/main -> notify.acc (all / topics / sqs / sids).
 */
const crypto = require('crypto');
const TZ = 'Asia/Jerusalem';
const VERSION = 60;
const OFFS = [['w7', 7 * 864e5, 'בעוד שבוע'], ['d5', 5 * 864e5, 'בעוד 5 ימים'], ['d2', 2 * 864e5, 'בעוד יומיים'], ['d1', 864e5, 'בעוד יום'], ['h2', 2 * 36e5, 'בעוד שעתיים'], ['h1', 36e5, 'בעוד שעה']];
const OPEN_ST = ['פתוח', 'בטיפול', 'לטיפול'];
const DEFAULT_ALL = ['itayas2006@gmail.com'];
// GitHub מריץ cron לפעמים רק כל כמה שעות, לכן החלונות רחבים: התראה שהוחמצה תישלח בהרצה הבאה (הדה-דופליקציה מונעת כפילויות)
const LADDER_WINDOW = 12 * 36e5, QUIET_WINDOW = 12 * 36e5, COMMENT_WINDOW = 12 * 36e5, DAILY_WINDOW = 8 * 36e5;

/* ---------- time helpers (Israel time) ---------- */
function parts(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const o = {}; f.formatToParts(new Date(ms)).forEach(p => { o[p.type] = p.value; }); return o;
}
function zoned(dateStr, timeStr) { // wall-clock time in Israel -> epoch ms
  const [y, m, d] = String(dateStr).split('-').map(Number), [hh, mm] = String(timeStr || '00:00').split(':').map(Number);
  const target = Date.UTC(y, m - 1, d, hh || 0, mm || 0);
  let g = target;
  for (let i = 0; i < 3; i++) { const p = parts(g); g += target - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute); }
  return g;
}
const dayOf = ms => { const p = parts(ms); return p.year + '-' + p.month + '-' + p.day; };
const minOf = ms => { const p = parts(ms); return +p.hour * 60 + +p.minute; };
const hm = s => { const [h, m] = String(s || '').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
function inQuiet(ms, q) {
  if (!q || !q.on) return false;
  const c = minOf(ms), f = hm(q.from || '22:00'), t = hm(q.to || '06:00');
  return f <= t ? (c >= f && c < t) : (c >= f || c < t);
}
const whenText = ms => new Intl.DateTimeFormat('he-IL', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

/* ---------- rules ---------- */
function ruleOf(settings, email) {
  const em = String(email || '').toLowerCase();
  const a = ((settings.notify || {}).acc || []).find(x => String(x.email).toLowerCase() === em);
  if (a) return a;
  return { email: em, all: DEFAULT_ALL.includes(em), topics: [], sqs: [], sids: [] };
}
function relevant(it, a) { // it: {cat, sq, sqs, sids}
  if (a.all) return true;
  if (it.cat && (a.topics || []).includes(it.cat)) return true;
  if (it.sq && (a.sqs || []).includes(it.sq)) return true;
  if ((it.sqs || []).some(q => (a.sqs || []).includes(q))) return true;
  return (it.sids || []).some(i => (a.sids || []).includes(i));
}
const sqsOf = (sids, soldiers) => [...new Set((sids || []).map(i => (soldiers[i] || {}).squadId).filter(Boolean))];
const sidsOfComment = c => (c.sids && c.sids.length ? c.sids : [c.sid]).filter(Boolean);
const nameOf = (sids, soldiers) => { const n = sids.map(i => (soldiers[i] || {}).fullName).filter(Boolean); return n.length ? n.slice(0, 2).join(', ') + (n.length > 2 ? ' +' + (n.length - 2) : '') : ''; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

/* ---------- 1. countdown ladder ---------- */
function ladderItems(d, now) {
  const o = [];
  (d.todos || []).filter(x => !x.done && x.due).forEach(x => o.push({
    key: 'todo|' + x.id, kind: 'מטלה', title: x.title, start: zoned(x.due, x.dueTime || '09:00'),
    cat: x.categoryId || '', sq: x.squadId || '', sids: x.sids || []
  }));
  (d.tasks || []).filter(t => !(t.repeat && t.repeat !== 'none') && (t.progress === 'todo' || t.progress === 'doing') && t.startDate).forEach(t => o.push({
    key: 'task|' + t.id, kind: 'משימה', title: t.name, start: zoned(t.startDate, t.startTime || '08:00'),
    cat: t.categoryId || '', sq: '', sids: t.soldierIds || []
  }));
  const td = dayOf(now || Date.now());
  (d.openComments || []).filter(c => OPEN_ST.includes(c.status) && c.date && c.date > td && d.soldiers[c.sid]).forEach(c => o.push({
    key: 'cm|' + c.id, kind: 'הערה', title: (c.title ? c.title + ' — ' : '') + (c.text || ''), start: zoned(c.date, c.time || '09:00'),
    cat: c.labelId || '', sq: '', sids: (c.sids && c.sids.length) ? c.sids : [c.sid]
  }));
  return o;
}
function planLadder(d, email, now) {
  const a = ruleOf(d.settings, email), n = d.settings.notify || {}, quiet = n.quiet;
  if (a.cd === false) return [];
  const offs = OFFS.filter(o => !n.offs || n.offs.includes(o[0]));
  const win = quiet && quiet.on ? QUIET_WINDOW : LADDER_WINDOW, out = [];
  for (const it of ladderItems(d, now)) {
    if (it.start <= now || !relevant({ ...it, sqs: sqsOf(it.sids, d.soldiers) }, a)) continue;
    const passed = offs.map(o => ({ id: o[0], label: o[2], at: it.start - o[1] })).filter(s => s.at <= now);
    if (!passed.length) continue;
    const last = passed.reduce((x, y) => (y.at > x.at ? y : x));
    if (last.at < now - win) continue;
    out.push({
      email, kind: 'ladder', sortAt: it.start, key: ['l', email, it.key, last.id].join('|'),
      markKeys: passed.map(s => ['l', email, it.key, s.id].join('|')),
      title: '🔔 ' + last.label + ' · ' + it.kind, body: clip(it.title, 80) + ' · ' + whenText(it.start)
    });
  }
  return out;
}

/* ---------- 2. comment alerts ---------- */
function planComments(d, email, now) {
  const a = ruleOf(d.settings, email);
  if (!a.cm) return [];
  const quiet = (d.settings.notify || {}).quiet, win = quiet && quiet.on ? QUIET_WINDOW : COMMENT_WINDOW, out = [];
  for (const c of d.comments || []) {
    if (!c.upd || c.sample || c.upd < now - win || c.upd > now + 6e4) continue;
    if (String(c.updBy || '').toLowerCase() === String(email).toLowerCase()) continue;
    const sids = sidsOfComment(c);
    if (!sids.some(i => d.soldiers[i])) continue;
    if (!relevant({ cat: c.labelId || '', sq: '', sqs: sqsOf(sids, d.soldiers), sids }, a)) continue;
    const who = nameOf(sids, d.soldiers), lab = (d.labels[c.labelId] || {}).name || '';
    let title;
    if (c.updKind === 'status') title = c.status === 'טופל' ? '✅ הערה סומנה כטופלה' : '↩️ הערה הוחזרה לטיפול';
    else title = c.updKind === 'edit' ? '✏️ הערה עודכנה' : '💬 הערה חדשה';
    out.push({
      email, kind: 'comment', sortAt: c.upd, key: ['c', email, c.id, c.upd].join('|'), markKeys: [],
      title: title + (who ? ' · ' + who : ''),
      body: (lab ? lab + ': ' : '') + clip((c.title ? c.title + ' — ' : '') + c.text, 90)
    });
  }
  return out;
}

/* ---------- 3. daily reminder ---------- */
function dailyDue(settings, email, now) {
  const a = ruleOf(settings, email);
  if (!a.dl) return false;
  const at = zoned(dayOf(now), a.dlT || '09:00');
  return now >= at && now < at + DAILY_WINDOW;
}
function openItemsFor(d, email) {
  const a = ruleOf(d.settings, email), out = [];
  (d.todos || []).filter(x => !x.done).forEach(x => {
    const sids = x.sids || [];
    if (relevant({ cat: x.categoryId || '', sq: x.squadId || '', sqs: sqsOf(sids, d.soldiers), sids }, a)) out.push({ title: x.title, urg: !!x.urgent, due: x.due || '' });
  });
  (d.openComments || []).filter(c => OPEN_ST.includes(c.status) && d.soldiers[c.sid]).forEach(c => {
    const sids = sidsOfComment(c);
    if (relevant({ cat: c.labelId || '', sq: '', sqs: sqsOf(sids, d.soldiers), sids }, a)) out.push({ title: (c.title ? c.title + ' — ' : '') + c.text, urg: !!c.urgent, due: c.date || '' });
  });
  return out.sort((x, y) => (y.urg ? 1 : 0) - (x.urg ? 1 : 0) || (x.due || '9').localeCompare(y.due || '9'));
}
function planDaily(d, email, now) {
  if (!dailyDue(d.settings, email, now)) return [];
  const items = openItemsFor(d, email);
  if (!items.length) return [];
  const t = items.slice(0, 3).map(i => '• ' + clip(i.title, 50)).join('\n') + (items.length > 3 ? '\nועוד ' + (items.length - 3) + '…' : '');
  return [{
    email, kind: 'daily', sortAt: now, key: ['d', email, dayOf(now)].join('|'), markKeys: [],
    title: items.length === 1 ? '⏰ משימה אחת שלא טופלה' : '⏰ ' + items.length + ' משימות שלא טופלו', body: t
  }];
}

/* ---------- combine and plan ---------- */
function plan(d, emails, now) {
  const q = (d.settings.notify || {}).quiet, quiet = inQuiet(now, q), res = [];
  for (const email of emails) {
    let c = [];
    if (!quiet) { c = c.concat(planLadder(d, email, now), planComments(d, email, now)); }
    c = c.concat(planDaily(d, email, now)); // the daily hour is chosen on purpose, so quiet hours do not block it
    if (c.length) res.push({ email, cands: c.sort((x, y) => x.sortAt - y.sortAt) });
  }
  return res;
}
function compose(cands) { // cands: still-unsent candidates for one account -> [{title, body, keys}]
  if (!cands.length) return [];
  const keys = cands.flatMap(c => [c.key, ...c.markKeys]);
  if (cands.length <= 3) return cands.map(c => ({ title: c.title, body: c.body, keys: [c.key, ...c.markKeys] }));
  return [{
    title: '🔔 ' + cands.length + ' התראות חדשות',
    body: cands.slice(0, 3).map(c => '• ' + c.title.replace(/^\S+\s/, '') + ': ' + clip(c.body, 40)).join('\n') + '\nועוד ' + (cands.length - 3) + '…', keys
  }];
}

module.exports = { zoned, dayOf, inQuiet, ruleOf, relevant, planLadder, planComments, planDaily, plan, compose, openItemsFor, dailyDue };

/* ---------- Firebase I/O ---------- */
async function main() {
  const admin = require('firebase-admin');
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) { console.error('❌ הסוד FIREBASE_SERVICE_ACCOUNT ריק או לא קיים. Settings > Secrets and variables > Actions > New repository secret, והדביקו את כל קובץ ה-JSON של חשבון השירות.'); process.exit(1); }
  let cred;
  try { cred = JSON.parse(raw); } catch (e) { try { cred = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch (e2) { console.error('❌ הסוד FIREBASE_SERVICE_ACCOUNT אינו JSON תקין. יש להדביק את כל תוכן הקובץ, מ-{ ועד }.'); process.exit(1); } }
  if (!cred.private_key || !cred.client_email || !cred.project_id) { console.error('❌ ב-FIREBASE_SERVICE_ACCOUNT חסרים private_key / client_email / project_id. כנראה הודבק קובץ לא נכון (צריך את מפתח חשבון השירות, לא את firebase-config).'); process.exit(1); }
  console.log('sender v' + VERSION + ', project ' + cred.project_id);
  admin.initializeApp({ credential: admin.credential.cert(cred) });
  const db = admin.firestore(), now = Date.now();
  const state = { v: VERSION, ts: now, sent: 0, devices: 0, tests: 0, error: '' };
  try { await run(admin, db, now, state); }
  catch (e) { state.error = String((e && e.message) || e).slice(0, 300); console.error(e); }
  try { await db.doc('push_state/main').set(state); } catch (e) { console.error('heartbeat failed', e.message); }
  if (state.error) process.exit(1);
}
async function run(admin, db, now, state) {
  const all = async c => { const s = await db.collection(c).get(); return s.docs.map(x => ({ id: x.id, ...x.data() })); };
  const map = a => Object.fromEntries(a.map(x => [x.id, x]));
  const sendTo = async (email, toks, title, body, tag) => {
    const r = await admin.messaging().sendEachForMulticast({
      tokens: toks, notification: { title, body }, data: { url: './', tag: String(tag).slice(0, 60) },
      webpush: { headers: { Urgency: 'high', TTL: '86400' } }
    });
    const dead = toks.filter((t, i) => { const e = r.responses[i].error; return e && ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(e.code); });
    if (dead.length) await db.collection('push_tokens').doc(email).update({ tokens: admin.firestore.FieldValue.arrayRemove(...dead) });
    const firstErr = r.responses.map(x => x.error && x.error.code).find(Boolean) || '';
    return { ok: r.successCount, dead: dead.length, err: firstErr };
  };

  const tokDocs = (await db.collection('push_tokens').get()).docs.filter(x => (x.data().tokens || []).length);
  state.devices = tokDocs.length;
  const tokens = Object.fromEntries(tokDocs.map(x => [x.id.toLowerCase(), x.data().tokens]));
  const emails = Object.keys(tokens);

  // "send me a real test" requests from the app
  const tests = await db.collection('push_test').where('done', '==', false).get();
  for (const t of tests.docs) {
    const email = String(t.data().email || t.id).toLowerCase(), toks = tokens[email] || [];
    let res = { ok: 0, dead: 0, err: toks.length ? '' : 'no-registered-device' };
    if (toks.length) res = await sendTo(email, toks, '✅ בדיקת התראות', 'ההתראות מהשרת מגיעות לטלפון הזה', 'test|' + t.id);
    await t.ref.update({ done: true, ok: res.ok, dead: res.dead, err: res.err, at: now });
    state.tests++; state.sent += res.ok;
    console.log('test', email, res);
  }
  if (!emails.length) { console.log('no registered devices'); return; }

  const sd = await db.doc('settings/main').get(), settings = sd.exists ? sd.data() : {};
  const d = { settings, todos: await all('todos'), tasks: await all('tasks'), soldiers: map(await all('soldiers')), labels: map(await all('labels')), comments: [], openComments: [] };
  if (emails.some(e => ruleOf(settings, e).cm)) d.comments = (await db.collection('comments').where('upd', '>', now - QUIET_WINDOW).get()).docs.map(x => ({ id: x.id, ...x.data() }));
  if (emails.some(e => dailyDue(settings, e, now) || ruleOf(settings, e).cd !== false)) d.openComments = (await db.collection('comments').where('status', 'in', OPEN_ST).get()).docs.map(x => ({ id: x.id, ...x.data() }));

  const plans = plan(d, emails, now);
  const idOf = k => crypto.createHash('sha1').update(k).digest('hex');
  const sentRef = k => db.collection('push_sent').doc(idOf(k));
  for (const p of plans) {
    const refs = p.cands.map(c => sentRef(c.key)), snaps = refs.length ? await db.getAll(...refs) : [];
    const fresh = p.cands.filter((c, i) => !snaps[i].exists);
    for (const m of compose(fresh)) {
      const toks = tokens[p.email];
      const r = await sendTo(p.email, toks, m.title, m.body, m.keys[0]);
      if (r.ok > 0 || toks.length === r.dead) {
        const b = db.batch(); m.keys.forEach(k => b.set(sentRef(k), { key: k, ts: now })); await b.commit();
        state.sent += r.ok;
      }
      console.log(p.email, '->', m.title, '| ok', r.ok, 'dead', r.dead);
    }
  }
  const old = await db.collection('push_sent').where('ts', '<', now - 45 * 864e5).limit(200).get();
  if (!old.empty) { const b = db.batch(); old.docs.forEach(x => b.delete(x.ref)); await b.commit(); }
  console.log('done, sent', state.sent);
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
