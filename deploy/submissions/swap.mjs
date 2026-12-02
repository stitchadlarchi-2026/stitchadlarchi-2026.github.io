/**
 * Replacing a stored submission's files in place: used by the admin console
 * (an admin swaps a headshot or image) and by the public "edit your
 * submission" flow (a graduate changes their own).
 *
 *   start     The caller names the files it will send, by kind and with their
 *             size and type. Each gets a multipart upload in R2 under a new key
 *             and presigned part URLs (one hour), exactly as the form's /start.
 *   (browser → R2)
 *   complete  Each upload is completed, then checked by its real type and, for a
 *             headshot, the 600 x 800 tile, as the form's /complete does. Each
 *             file is copied down over the old one (renamed into place only once
 *             whole and readable), then the record is updated and the old
 *             object deleted from R2. A file that fails a check is deleted and
 *             the old one stays. A directory web copy that fails is dropped, and
 *             an old web copy that no longer matches its image is removed.
 */

import { randomBytes } from 'node:crypto';

export function createSwaps(ctx) {
  const pending = new Map(); // token -> { id, owner, items: [{ kind, f }], extra, exp }
  const REPLACEABLE = ['photo', ...ctx.IMAGES];

  /**
   * wants: { kind: { size, type } } for the main kinds, and web copies under
   * their own kinds (posterWeb...). Returns { error } or the upload plan.
   */
  async function start(r, owner, wants, extra = null) {
    if (!ctx.r2) return { status: 503, error: 'Uploads are not set up on this server.' };
    if (r.state !== 'stored') return { status: 409, error: 'Wait until this submission has finished saving.' };
    const items = [];
    for (const [kind, w] of Object.entries(wants ?? {})) {
      const spec = ctx.KINDS[kind];
      const web = Object.entries(ctx.WEB_OF).find(([, v]) => v === kind)?.[0];
      if (!spec || (!REPLACEABLE.includes(kind) && !(web && wants[web]))) return { status: 422, error: 'That is not a file this submission can have.' };
      if (web && !r.listed && !extra?.listed) continue; // a web copy only for someone in the directory
      const size = Number(w?.size);
      const ext = ctx.EXT_OF_MIME[String(w?.type ?? '').toLowerCase()];
      if (!Number.isSafeInteger(size) || size <= 0) return { status: 422, error: `Choose a file for the ${spec.label}.`, kind };
      if (!ext || !spec.types[ext]) return { status: 422, error: `The ${spec.label} must be ${ctx.typeList(spec)}.`, kind };
      if (size > spec.types[ext]) return { status: 422, error: `That ${spec.label} is too big. The limit is ${spec.types[ext] / 1048576} MB.`, kind };
      items.push({ kind, f: { key: `submissions/${r.id}/edit-${Date.now()}-${randomBytes(3).toString('hex')}-${kind}.${ext}`, size, ext, stored: false } });
    }
    if (!items.length) return { status: 422, error: 'No file to send.' };
    const plan = { token: randomBytes(24).toString('base64url'), partSize: ctx.PART_SIZE, files: {} };
    try {
      for (const it of items) {
        it.f.uploadId = await ctx.r2.createMultipart(it.f.key, ctx.MIME[it.f.ext]);
        plan.files[it.kind] = { urls: ctx.r2.partUrls(it.f.key, it.f.uploadId, it.f.size, ctx.PART_SIZE, 3600) };
      }
    } catch (e) {
      console.error(`swap ${r.id}: R2 failed`, e.message);
      for (const it of items) if (it.f.uploadId) ctx.r2.abortMultipart(it.f.key, it.f.uploadId).catch(() => {});
      return { status: 503, error: 'Uploads are busy. Try again in a minute.' };
    }
    const now = Date.now();
    for (const [t, p] of pending) if (p.exp < now) pending.delete(t);
    pending.set(plan.token, { id: r.id, owner, items, extra, exp: now + 3600_000 });
    return { status: 200, plan };
  }

  /** The pending swap for a token, without using it up. */
  const peek = (token) => pending.get(String(token ?? ''));

  /**
   * etags: { kind: [etag, ...] }. Returns { status, error } or { status: 200,
   * changed: [kinds], dropped: [kinds whose web copy failed], extra }.
   */
  async function complete(r, owner, token, etags) {
    const p = pending.get(String(token ?? ''));
    if (!p || p.id !== r.id || p.owner !== owner || p.exp < Date.now()) return { status: 404, error: 'That upload has expired. Choose the file again.' };
    pending.delete(String(token));
    const del = async (it) => {
      if (it.f.uploadId) await ctx.r2.abortMultipart(it.f.key, it.f.uploadId).catch(() => {});
      await ctx.r2.delete(it.f.key).catch(() => {});
    };
    const dropAll = () => Promise.all(p.items.map(del));
    // 1. Complete and check every upload before anything on disk changes.
    try {
      for (const it of p.items) {
        const list = etags?.[it.kind];
        const parts = Math.max(1, Math.ceil(it.f.size / ctx.PART_SIZE));
        if (!Array.isArray(list) || list.length !== parts || !list.every((e) => typeof e === 'string' && e.length < 100)) {
          await dropAll();
          return { status: 422, error: 'The upload did not finish. Try again.' };
        }
        await ctx.r2.completeMultipart(it.f.key, it.f.uploadId, list);
        delete it.f.uploadId;
        const size = await ctx.r2.head(it.f.key);
        const head = await ctx.r2.firstBytes(it.f.key, 64 * 1024);
        const type = ctx.fileType(head);
        const label = ctx.KINDS[it.kind].label;
        const problem = size !== it.f.size || type !== it.f.ext ? `That ${label} is not ${ctx.typeList(ctx.KINDS[it.kind])}.` : ctx.sizeProblem(it.kind, type, head);
        if (problem) {
          await dropAll();
          return { status: 422, error: problem, kind: it.kind };
        }
      }
    } catch (e) {
      console.error(`swap ${r.id}: check failed`, e.message);
      await dropAll();
      return { status: 502, error: 'The file could not be saved. Try again.' };
    }
    // 2. Down to this box, main files first. Each one is committed as soon as it
    //    is in place, so a later failure never leaves the record out of step.
    const isWeb = (k) => Object.values(ctx.WEB_OF).includes(k);
    const order = [...p.items.filter((it) => !isWeb(it.kind)), ...p.items.filter((it) => isWeb(it.kind))];
    const changed = [];
    const dropped = [];
    const oldKeys = [];
    let failure = null;
    for (const it of order) {
      if (it.skip) { await del(it); continue; }
      try {
        await ctx.bringDown(r, it.kind, it.f);
        if (it.f.problem) throw new Error(it.f.problem);
      } catch (e) {
        await del(it);
        if (isWeb(it.kind)) {
          console.error(`swap ${r.id}: web copy ${it.kind} dropped (${e.message})`);
          dropped.push(it.kind);
          continue;
        }
        failure ??= { status: 422, error: `That ${ctx.KINDS[it.kind].label} could not be read. Try another file.`, kind: it.kind };
        // Its web copy, if any, must not go in without it.
        const web = ctx.WEB_OF[it.kind];
        const w = p.items.find((x) => x.kind === web);
        if (w) w.skip = true;
        continue;
      }
      if (r.files[it.kind]?.key && r.files[it.kind].key !== it.f.key) oldKeys.push(r.files[it.kind].key);
      r.files[it.kind] = it.f;
      changed.push(it.kind);
    }
    // An old web copy that no longer matches its new image goes.
    for (const kind of changed) {
      const web = ctx.WEB_OF[kind];
      if (web && !changed.includes(web) && r.files[web]) await ctx.removeFiles(r, [web]);
    }
    if (changed.length) await ctx.save(r);
    for (const key of oldKeys) await ctx.r2.delete(key).catch((e) => console.error(`swap ${r.id}: old object`, e.message));
    if (failure && !changed.length) return failure;
    return { status: 200, changed, dropped, extra: p.extra, failure };
  }

  return { start, complete, peek, REPLACEABLE };
}
