/**
 * "Edit your submission", for graduates, on the public form.
 *
 *   POST /edit/code     { email }        A six-digit code by email, only if a
 *                                        submission has that address. The answer
 *                                        is the same either way, and nothing is
 *                                        sent to an address we do not hold.
 *   POST /edit/verify   { email, code }  An edit token (held by the page only,
 *                                        in memory, for an hour) and the
 *                                        submission's details to fill the form.
 *   GET  /edit/media/<kind>              The current headshot tile or an image's
 *                                        web copy, for the form to show.
 *   POST /edit/save     { details, remove, files }
 *                                        Details are checked like the form's. With
 *                                        no new files they are saved at once;
 *                                        with new files the answer is an upload
 *                                        plan (swap.mjs), and they are saved with
 *                                        the files at /edit/complete.
 *   POST /edit/complete { swap, etags }
 *
 * The edit token comes in the X-Edit-Token header. The submission is changed
 * in place: same record, same files where unchanged. If anything the
 * directory shows changes on an approved profile, the profile goes back to
 * the committee for review, so nothing reaches the site unchecked. Every edit
 * is written to the audit log and the console's activity feed.
 */

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const TOKEN_MINUTES = 60;
const SENDS_PER_HOUR = 3;
const IP_PER_10_MIN = 20;
/** What the directory shows: a change to any of these on an approved profile sends it back for review. */
const PUBLIC_FIELDS = ['name', 'degree', 'title', 'overview', 'linkedin', 'instagram', 'website'];
const DETAIL_FIELDS = ['name', 'email', 'exhibit', 'listed', 'degree', 'title', 'overview', 'linkedin', 'instagram', 'website', 'from'];

const sha = (s) => createHash('sha256').update(s).digest('hex');

export function createEdit(ctx, { mailFrom, resendKey, logCodes, site }) {
  const codes = new Map(); // email -> { hash, exp, tries }
  const sends = new Map(); // email -> [times]
  const ipBudget = new Map();
  const tokens = new Map(); // sha(token) -> { id, email, exp }
  setInterval(() => {
    ipBudget.clear();
    const now = Date.now();
    for (const [k, t] of tokens) if (t.exp < now) tokens.delete(k);
    for (const [k, c] of codes) if (c.exp < now) codes.delete(k);
  }, 10 * 60_000).unref();

  const spend = (req) => {
    const fp = ctx.fingerprint(req);
    const n = (ipBudget.get(fp) ?? 0) + 1;
    if (ipBudget.size < 50_000) ipBudget.set(fp, n);
    return n <= IP_PER_10_MIN;
  };

  /** The submission an email address edits: the latest saved one with that address. */
  function recordFor(email) {
    let found = null;
    for (const r of ctx.all()) if (r.state === 'stored' && (r.email ?? '').toLowerCase() === email) found = r;
    return found;
  }

  async function sendCode(email, code, name) {
    if (!resendKey) {
      if (logCodes) console.log(`edit: code for ${email}: ${code} (dev only: no mail key)`);
      else console.error('edit: no RESEND_API_KEY, cannot send a code');
      return;
    }
    const first = String(name ?? '').split(' ')[0];
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${resendKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: mailFrom,
        to: [email],
        subject: `Your STITCH code: ${code}`,
        text: `Hi${first ? ` ${first}` : ''},\n\nYour code to edit your STITCH exhibition submission is ${code}.\n\nIt works for ${CODE_MINUTES} minutes, once. If you did not ask for it, you can ignore this email: nothing changes without the code.\n\n${site}/#links`,
        html: `<p style="font-family:ui-monospace,Menlo,monospace;font-size:15px">Hi${first ? ` ${first.replace(/[<>&"]/g, '')}` : ''},</p><p style="font-family:ui-monospace,Menlo,monospace;font-size:15px">Your code to edit your STITCH exhibition submission:</p><p style="font-family:ui-monospace,Menlo,monospace;font-size:28px;letter-spacing:.2em;color:#C82B29"><b>${code}</b></p><p style="font-family:ui-monospace,Menlo,monospace;font-size:13px;color:#666">It works for ${CODE_MINUTES} minutes, once. If you did not ask for it, ignore this email: nothing changes without the code.</p>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) console.log(`edit: mail to ${ctx.mask(email)} accepted by Resend`);
    else console.error(`edit: mail to ${ctx.mask(email)} failed (${res.status})`);
  }

  function session(req) {
    const t = String(req.headers['x-edit-token'] ?? '');
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(t)) return null;
    const s = tokens.get(sha(t));
    if (!s || s.exp < Date.now()) return null;
    const r = ctx.records.get(s.id);
    if (!r || r.state !== 'stored' || (r.email ?? '').toLowerCase() !== s.email) return null;
    return { r, owner: `edit:${sha(t).slice(0, 16)}` };
  }

  /** What the form is filled with. Never the token hash, storage keys or approval state. */
  function view(r) {
    const files = {};
    for (const k of ['photo', ...ctx.IMAGES]) {
      const f = r.files?.[k];
      if (f && f.stored && !f.problem) files[k] = { ext: f.ext, size: f.storedSize ?? f.size, preview: ctx.usable(r.files[ctx.WEB_OF[k]] ?? (k === 'photo' ? f : null)) };
    }
    return {
      name: r.name, email: r.email ?? '', exhibit: r.exhibit !== false, directory: !!r.listed,
      degree: r.degree ?? '', title: r.title ?? '', overview: r.overview ?? '',
      linkedin: r.linkedin ?? '', instagram: r.instagram ?? '', website: r.website ?? '', from: r.from ?? '',
      submittedAt: r.completedAt ?? r.submittedAt, files,
    };
  }

  async function log(r, action, detail) {
    const line = JSON.stringify({ at: new Date().toISOString(), by: `student (${r.email})`, action, id: r.id, name: r.name, ...detail });
    await appendFile(join(ctx.DATA, 'audit.log'), line + '\n').catch((e) => console.error('edit: audit failed', e.message));
  }

  /** Apply checked details and removals to the record, send it back for review if the public part changed. */
  async function apply(r, values, remove, filesChanged) {
    const before = {};
    const after = {};
    const declined = !values.exhibit && !values.listed;
    const next = declined
      ? { name: values.name, email: values.email, exhibit: false, listed: false, degree: '', title: '', overview: '', linkedin: '', instagram: '', website: '', from: '' }
      : values;
    for (const k of DETAIL_FIELDS) {
      const old = k === 'exhibit' ? r.exhibit !== false : k === 'listed' ? !!r.listed : (r[k] ?? '');
      if (next[k] !== undefined && old !== next[k]) {
        before[k] = old;
        after[k] = next[k];
      }
    }
    // No to both keeps nothing but the name and email: every file goes.
    const gone = declined ? Object.keys(r.files ?? {}) : remove.flatMap((k) => [k, ctx.WEB_OF[k]]).filter((k) => k && r.files[k]);
    Object.assign(r, after, { editedAt: new Date().toISOString(), editedBy: 'student' });
    if (gone.length) await ctx.removeFiles(r, gone);
    else await ctx.save(r);
    const publicChange = filesChanged.length || gone.length || PUBLIC_FIELDS.some((k) => k in after) || (after.listed === true);
    let review = false;
    if (publicChange && ctx.approvals()[r.id] === 'approved') {
      await ctx.decide(r.id, null);
      review = true;
    }
    const changed = [...Object.keys(after), ...filesChanged, ...gone.filter((k) => !Object.values(ctx.WEB_OF).includes(k)).map((k) => `removed ${k}`)];
    ctx.activity('edit', `${r.name}: edited their submission${changed.length ? ` (${changed.join(', ')})` : ''}${review ? '; back to review' : ''}`);
    await log(r, 'edited their own submission', { before, after, files: filesChanged, removed: gone, backToReview: review });
    return { changed, review };
  }

  async function route(req, res, path, json, readJson) {
    if (ctx.closed()) return json(res, 410, { error: 'Submissions have closed.' });

    if (path === '/edit/code' && req.method === 'POST') {
      if (!spend(req)) return json(res, 429, { error: 'Too many tries from your network. Please wait ten minutes.' });
      const email = ctx.check.email((await readJson(req)).email);
      if (!email) return json(res, 422, { error: 'Please enter the email address you used on the form.' });
      const r = recordFor(email);
      if (r) {
        const recent = (sends.get(email) ?? []).filter((t) => Date.now() - t < 3600_000);
        if (recent.length < SENDS_PER_HOUR) {
          const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
          codes.set(email, { hash: sha(`${email}:${code}`), exp: Date.now() + CODE_MINUTES * 60_000, tries: 0 });
          sends.set(email, [...recent, Date.now()]);
          sendCode(email, code, r.name).catch((e) => console.error('edit: mail failed', e.message));
        } else console.log(`edit: send limit for ${ctx.mask(email)}`);
      }
      // The same answer whether or not we hold that address.
      return json(res, 200, { ok: true });
    }

    if (path === '/edit/verify' && req.method === 'POST') {
      if (!spend(req)) return json(res, 429, { error: 'Too many tries from your network. Please wait ten minutes.' });
      const b = await readJson(req);
      const email = ctx.check.email(b.email) ?? '';
      const code = String(b.code ?? '').replace(/\D/g, '');
      const c = codes.get(email);
      const bad = () => json(res, 401, { error: 'That code is not right, or it has expired. Ask for a new one.' });
      if (!c || c.exp < Date.now() || code.length !== 6) return bad();
      c.tries += 1;
      if (!timingSafeEqual(Buffer.from(c.hash), Buffer.from(sha(`${email}:${code}`)))) {
        if (c.tries >= CODE_TRIES) codes.delete(email);
        return bad();
      }
      codes.delete(email);
      const r = recordFor(email);
      if (!r) return bad();
      const token = randomBytes(32).toString('base64url');
      tokens.set(sha(token), { id: r.id, email, exp: Date.now() + TOKEN_MINUTES * 60_000 });
      console.log(`edit: ${ctx.mask(email)} opened ${r.id}`);
      return json(res, 200, { ok: true, token, submission: view(r) });
    }

    const s = session(req);
    if (!s) return json(res, 401, { error: 'Your edit session has ended. Ask for a new code.' });
    const { r, owner } = s;

    const media = /^\/edit\/media\/(photo|poster|poster2|poster3)$/.exec(path);
    if (media && req.method === 'GET') {
      const kind = media[1] === 'photo' ? 'photo' : ctx.WEB_OF[media[1]];
      const f = r.files?.[kind];
      if (!ctx.usable(f)) return json(res, 404, { error: 'not found' });
      return ctx.sendFile(res, kind, f, 'private, no-store');
    }

    if (path === '/edit/save' && req.method === 'POST') {
      const b = await readJson(req);
      const { values, problems, declined } = ctx.readDetails(b);
      if (Object.keys(problems).length) return json(res, 422, { error: 'Some fields need another look.', fields: problems });
      const remove = (Array.isArray(b.remove) ? b.remove : []).filter((k) => ctx.IMAGES.includes(k) || k === 'photo');
      const wants = declined ? {} : Object.fromEntries(Object.entries(b.files ?? {}).filter(([k]) => ctx.swaps.REPLACEABLE.includes(k) || Object.values(ctx.WEB_OF).includes(k)));
      if (!declined && !wants.photo && (!r.files.photo || remove.includes('photo'))) return json(res, 422, { error: 'Some fields need another look.', fields: { photo: 'Please add your headshot.' } });
      if (!Object.keys(wants).length) {
        const out = await apply(r, values, remove, []);
        return json(res, 200, { ok: true, done: true, ...out, submission: view(r) });
      }
      const out = await ctx.swaps.start(r, owner, wants, { values, remove, listed: values.listed });
      if (out.status !== 200) return json(res, out.status, { error: out.error, ...(out.kind ? { fields: { [out.kind]: out.error } } : {}) });
      return json(res, 200, { ok: true, swap: out.plan });
    }

    if (path === '/edit/complete' && req.method === 'POST') {
      const b = await readJson(req);
      const out = await ctx.swaps.complete(r, owner, b.swap, b.etags);
      if (out.status !== 200) return json(res, out.status, { error: out.error, ...(out.kind ? { fields: { [out.kind]: out.error } } : {}), restart: true });
      if (out.changed.includes('photo')) delete r.photoHidden;
      const done = await apply(r, out.extra.values, out.extra.remove.filter((k) => !out.changed.includes(k)), out.changed.filter((k) => !Object.values(ctx.WEB_OF).includes(k)));
      return json(res, 200, { ok: true, done: true, ...done, failed: out.failure?.error ?? null, submission: view(r) });
    }

    return json(res, 404, { error: 'not found' });
  }

  return { route };
}
