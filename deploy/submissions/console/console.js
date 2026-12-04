// STITCH admin console. Talks only to its own /api on this origin.
// Everything from a submission is put on the page with textContent, never as HTML.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids) if (kid !== null && kid !== undefined) n.append(kid);
    return n;
  };

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: { "x-stitch": "1", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (res.status === 401 && path !== "/api/verify") { showSignin(); throw Object.assign(new Error("signed out"), { quiet: true }); }
    if (!res.ok) throw Object.assign(new Error(data.error || "That did not work."), { data, status: res.status });
    return data;
  }

  const ADL = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Adelaide", dateStyle: "medium", timeStyle: "short" });
  const HM = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Adelaide", hour: "numeric", minute: "2-digit" });
  function ago(iso) {
    if (!iso) return "";
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " h ago";
    return ADL.format(new Date(iso));
  }

  // ------------------------------------------------------------ sign in
  let signinEmail = "";
  function showSignin() {
    stopLive();
    $("app").hidden = true;
    $("signin").hidden = false;
    if ($("drawer").open) $("drawer").close();
    $("emailForm").hidden = false; $("codeForm").hidden = true;
    $("email").focus();
  }
  $("emailForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("email").value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $("signinMsg").textContent = "Please enter your email address."; return; }
    const btn = e.submitter || e.target.querySelector('button[type="submit"]'); btn.disabled = true;
    try {
      await api("POST", "/api/login", { email });
      signinEmail = email;
      $("codeHint").textContent = "If " + email + " can sign in, a 6-digit code is on its way. It works for 10 minutes. Check spam if it is not there in a minute.";
      $("emailForm").hidden = true; $("codeForm").hidden = false; $("signinMsg").textContent = "";
      $("code").value = ""; $("code").focus();
    } catch (err) { if (!err.quiet) $("signinMsg").textContent = err.message; }
    finally { btn.disabled = false; }
  });
  $("codeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = $("code").value.replace(/\D/g, "");
    if (code.length !== 6) { $("signinMsg").textContent = "The code is 6 digits."; return; }
    const btn = e.submitter || e.target.querySelector('button[type="submit"]'); btn.disabled = true;
    try {
      await api("POST", "/api/verify", { email: signinEmail, code });
      $("signinMsg").textContent = "";
      start();
    } catch (err) { if (!err.quiet) $("signinMsg").textContent = err.message; }
    finally { btn.disabled = false; }
  });
  let autoSent = "";
  $("code").addEventListener("input", () => {
    const v = $("code").value.replace(/\D/g, "");
    if (v.length === 6 && v !== autoSent) { autoSent = v; $("codeForm").requestSubmit(); }
  });
  $("again").addEventListener("click", () => { $("codeForm").hidden = true; $("emailForm").hidden = false; $("signinMsg").textContent = ""; $("email").focus(); });
  $("logout").addEventListener("click", async () => { try { await api("POST", "/api/logout"); } catch {} showSignin(); });

  // ------------------------------------------------------------ live
  let liveTimer = null, lastOk = 0, version = -1, first = true;
  const prev = {};
  function setStat(id, value) {
    const node = $(id);
    const v = String(value);
    if (prev[id] !== undefined && prev[id] !== v) {
      node.parentElement.classList.remove("flash"); void node.offsetWidth; node.parentElement.classList.add("flash");
    }
    prev[id] = v; node.textContent = v;
  }
  async function tick() {
    try {
      const d = await api("GET", "/api/live");
      lastOk = Date.now();
      setStat("sOnline", d.presence.total);
      setStat("sForm", d.presence.form);
      setStat("sUploading", Math.max(d.presence.uploading, d.pipeline.uploading.length));
      setStat("sPeople", d.totals.people);
      setStat("sWaiting", d.totals.directory?.waiting ?? 0);
      setStat("sQueue", d.pipeline.comingDown.waiting + d.pipeline.comingDown.transferring);
      // one tile per page. The form sits on the Links page: anyone typing in it,
      // uploading or on its thank-you is counted under the form, not twice.
      const by = d.presence.byPage, total = d.presence.total;
      const onForm = d.presence.form + d.presence.uploading + d.presence.submitted;
      const counts = { home: by.home || 0, info: by.info || 0, links: Math.max(0, (by.links || 0) - onForm), form: Math.min(onForm, by.links || onForm), directory: by.directory || 0, sponsors: by.sponsors || 0 };
      for (const tile of $("vgrid").children) {
        const n = counts[tile.dataset.page] ?? 0, b = tile.querySelector("b"), v = String(n);
        if (b.textContent !== "–" && b.textContent !== v) { tile.classList.remove("flash"); void tile.offsetWidth; tile.classList.add("flash"); }
        b.textContent = v;
        tile.classList.toggle("on", n > 0);
        tile.querySelector("i").style.width = (total ? Math.round(100 * n / total) : 0) + "%";
        tile.title = n + (n === 1 ? " person" : " people") + " on " + tile.querySelector("span").textContent + " right now";
      }
      const extra = [];
      if (by.other) extra.push((by.other) + " on another address");
      $("pages").textContent = total ? total + " on the site in all" + (extra.length ? " · " + extra.join(" · ") : "") + ". Refreshes every few seconds. Someone leaves the count when they close the page, or within a minute of putting it in the background." : "Nobody on the site right now.";
      $("feed").replaceChildren(...(d.activity.length ? d.activity.slice(0, 25).map((a) => el("li", { class: a.kind }, el("time", { datetime: a.at, title: ADL.format(new Date(a.at)), text: HM.format(new Date(a.at)) }), a.text)) : [el("li", { text: "Nothing yet since the last restart." })]));
      const pipe = [];
      for (const u of d.pipeline.uploading) pipe.push(el("li", {}, u.name + " · " + u.mb + " MB · started " + ago(u.since)));
      if (d.pipeline.comingDown.waiting || d.pipeline.comingDown.transferring) pipe.push(el("li", { text: d.pipeline.comingDown.waiting + " waiting to come down from R2 (" + d.pipeline.comingDown.waitingMB + " MB), " + d.pipeline.comingDown.transferring + " coming down now" }));
      if (d.pipeline.lastTransferError) pipe.push(el("li", { class: "failed", text: "Last transfer error " + ago(d.pipeline.lastTransferError.at) + ": " + d.pipeline.lastTransferError.error }));
      if (d.totals.flagged) pipe.push(el("li", { class: "failed", text: d.totals.flagged + " file(s) flagged: see Problems" }));
      $("pipeline").replaceChildren(...(pipe.length ? pipe : [el("li", { text: "Idle. Nothing uploading or waiting." })]));
      $("usage").textContent = d.usage ? d.usage.devices24h + " devices in the last 24 h · " + d.usage.visits + " page views since " + ADL.format(new Date(d.usage.startedAt)) : "Counters unavailable.";
      if (d.version !== version) { version = d.version; await loadSubs(); }
    } catch (err) {
      if (err.quiet) return;
    }
    paintPulse();
  }
  function paintPulse() {
    const p = $("pulse"), age = (Date.now() - lastOk) / 1000;
    const on = lastOk && age < 12;
    p.className = "pulse " + (on ? "on" : "off");
    $("pulseText").textContent = on ? "Live · updated " + (age < 2 ? "just now" : Math.round(age) + " s ago") : "Not updating. Check your connection.";
  }
  setInterval(paintPulse, 1000);
  function startLive() { stopLive(); tick(); liveTimer = setInterval(tick, 3000); }
  function stopLive() { clearInterval(liveTimer); liveTimer = null; }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !$("app").hidden) tick(); });

  // ------------------------------------------------------------ submissions
  let subs = [], filter = "latest", known = new Set();
  const IMAGES = [["poster", "posterWeb", "Image 1"], ["poster2", "posterWeb2", "Image 2"], ["poster3", "posterWeb3", "Image 3"]];
  const imagesOf = (s) => IMAGES.filter(([k]) => s.files[k]).length;
  const problemsOf = (s) => Object.entries(s.files).filter(([, f]) => f.problem).map(([k, f]) => k + ": " + f.problem);
  const STATE = { uploading: "Uploading", uploaded: "Coming down", stored: "Saved", failed: "Failed", abandoned: "Abandoned" };
  const DIR = { live: ["In directory", "ok"], waiting: ["Waiting review", "red"], hidden: ["Hidden", "mute"], private: ["Not listed", "mute"] };
  const FILTERS = {
    latest: (s) => s.latest,
    exhibit: (s) => s.latest && s.exhibit,
    waiting: (s) => s.latest && s.status === "waiting",
    live: (s) => s.latest && s.status === "live",
    declined: (s) => s.latest && s.declined,
    problems: (s) => (s.latest && problemsOf(s).length) || s.state === "failed",
    all: () => true,
  };
  async function loadSubs() {
    const d = await api("GET", "/api/submissions");
    const fresh = new Set();
    if (!first) for (const s of d.submissions) if (!known.has(s.id)) fresh.add(s.id);
    known = new Set(d.submissions.map((s) => s.id));
    subs = d.submissions;
    first = false;
    render(fresh);
    if ($("drawer").open && current) {
      const s = subs.find((x) => x.id === current.id);
      if (!s) { $("drawer").close(); return; }
      if (!dirty()) fill(s); else current = s;
    }
  }
  function render(fresh = new Set()) {
    const q = $("search").value.trim().toLowerCase();
    for (const b of $("chips").querySelectorAll("button")) {
      const n = subs.filter(FILTERS[b.dataset.f]).length;
      let span = b.querySelector(".n");
      if (!span) { span = el("span", { class: "n" }); b.append(span); }
      span.textContent = n;
      b.setAttribute("aria-pressed", String(b.dataset.f === filter));
    }
    const list = subs.filter(FILTERS[filter]).filter((s) => !q || [s.name, s.email, s.title, s.degree].join(" ").toLowerCase().includes(q));
    $("empty").hidden = list.length > 0;
    $("rows").replaceChildren(...list.map((s) => {
      const probs = problemsOf(s);
      const dir = s.declined ? ["—", "mute"] : s.state === "stored" ? (DIR[s.status] || (s.listed ? ["Asked", "red"] : ["Not listed", "mute"])) : [s.listed ? "Asked" : "No", "mute"];
      const tr = el("tr", { class: fresh.has(s.id) ? "fresh" : "", tabindex: "0", "aria-label": "Open " + s.name },
        el("td", { class: "name" }, s.name, s.title ? el("span", { class: "sub", text: s.title }) : null, !s.latest && s.state === "stored" ? el("span", { class: "sub", text: "earlier attempt" }) : null),
        el("td", { text: s.email }),
        el("td", {}, s.declined ? el("span", { class: "tag mute", text: "No to both" }) : el("span", { class: "tag " + (s.exhibit ? "ok" : "mute"), text: s.exhibit ? "Yes" : "No" })),
        el("td", {}, el("span", { class: "tag " + dir[1], text: dir[0] })),
        el("td", { text: s.declined ? "—" : (s.files.photo ? "Headshot" : "No headshot") + ", " + imagesOf(s) + " img" }),
        el("td", {}, el("span", { class: "tag " + (s.state === "stored" ? (probs.length ? "red" : "ok") : s.state === "failed" || s.state === "abandoned" ? "red" : "mute"), text: probs.length ? "Problem" : STATE[s.state] || s.state })),
        el("td", { title: ADL.format(new Date(s.completedAt || s.submittedAt)), text: ago(s.completedAt || s.submittedAt) }),
      );
      const open = () => openDrawer(s.id);
      tr.addEventListener("click", open);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
      return tr;
    }));
  }
  $("search").addEventListener("input", () => render());
  $("chips").addEventListener("click", (e) => { const b = e.target.closest("button[data-f]"); if (b) { filter = b.dataset.f; render(); } });

  // ------------------------------------------------------------ editor
  let current = null, original = null;
  const form = $("edit");
  const FIELDS = ["name", "email", "exhibit", "listed", "degree", "title", "overview", "linkedin", "instagram", "website", "from"];
  const read = () => Object.fromEntries(FIELDS.map((k) => [k, form.elements[k].type === "checkbox" ? form.elements[k].checked : form.elements[k].value]));
  const dirty = () => original && FIELDS.some((k) => read()[k] !== original[k]);

  function openDrawer(id) {
    const s = subs.find((x) => x.id === id);
    if (!s) return;
    $("dMsg").textContent = ""; $("dMsg").className = "msg";
    $("dConfirm").value = "";
    form.querySelector(".danger").open = false;
    fill(s);
    if (!$("drawer").open) $("drawer").showModal();
    $("dClose").focus();
  }
  function fill(s) {
    current = s;
    $("dState").textContent = (STATE[s.state] || s.state) + (s.latest ? "" : s.state === "stored" ? " · an earlier attempt (the sheet uses their latest)" : "");
    $("dName").textContent = s.name;
    $("dMeta").textContent = "Submitted " + ADL.format(new Date(s.completedAt || s.submittedAt)) + (s.editedAt ? " · last edited " + ago(s.editedAt) + " by " + s.editedBy : "") + " · " + s.id;
    for (const k of FIELDS) {
      const f = form.elements[k];
      if (f.type === "checkbox") f.checked = !!s[k]; else f.value = s[k] ?? "";
      f.removeAttribute("aria-invalid");
    }
    original = read();
    // Files
    const figs = [];
    const canSwap = s.state === "stored";
    const fresh = "?v=" + (s.editedAt || s.completedAt || "");   // a replaced file shows at once
    const photo = s.files.photo;
    figs.push(el("figure", {},
      photo && photo.viewable ? el("img", { src: "/api/media/" + s.id + "/photo" + fresh, alt: "Headshot of " + s.name }) : el("div", { class: "noimg", text: photo ? (photo.problem || "Still coming down") : "No headshot" }),
      el("figcaption", { text: s.photoHidden ? "Headshot · hidden on the website" : "Headshot" }),
      canSwap ? el("button", { type: "button", class: "link swap", text: photo ? "Replace" : "Upload headshot", onclick: () => pick("photo") }) : null,
      photo ? el("button", { type: "button", class: "link swap", text: s.photoHidden ? "Show on website" : "Hide on website", onclick: () => hidePhoto(!s.photoHidden) }) : null,
      photo ? el("button", { type: "button", class: "link", text: "Remove", "data-photo": "1", onclick: (e) => removePhoto(e.currentTarget) }) : null,
    ));
    for (const [k, web, label] of IMAGES) {
      const f = s.files[k];
      if (!f) continue;
      const w = s.files[web];
      figs.push(el("figure", {},
        w && w.viewable ? el("img", { class: "wide", src: "/api/media/" + s.id + "/" + web + fresh, alt: label + " of " + s.name }) : el("div", { class: "noimg", text: f.problem || (f.stored ? "No web copy" : "Still coming down") }),
        el("figcaption", {}, label + (f.size ? " · " + (f.size / 1048576).toFixed(1) + " MB" : "")),
        f.viewable ? el("a", { href: "/api/media/" + s.id + "/" + k, text: "Download PNG" }) : null,
        canSwap ? el("button", { type: "button", class: "link swap", text: "Replace", onclick: () => pick(k) }) : null,
        el("button", { type: "button", class: "link", text: "Remove", onclick: () => removeImage(k, label) }),
      ));
    }
    const free = IMAGES.find(([k]) => !s.files[k]);
    if (canSwap && free) figs.push(el("figure", {}, el("button", { type: "button", class: "add", text: "+ Add " + free[2].toLowerCase(), onclick: () => pick(free[0]) }), el("figcaption", { text: "PNG, up to 250 MB" })));
    $("dMedia").replaceChildren(...(s.declined ? [el("p", { class: "hint", text: "Said no to exhibiting and to the directory, so nothing else was asked." })] : figs));
    // Review
    const rv = [];
    if (s.state === "stored" && s.listed) {
      const word = s.decision === "approved" ? "Approved: in the directory" : s.decision === "hidden" ? "Hidden from the directory" : "Waiting for review";
      rv.push(el("span", { class: "tag " + (s.decision === "approved" ? "ok" : s.decision === "hidden" ? "mute" : "red"), text: word }));
      if (s.decision !== "approved") rv.push(el("button", { type: "button", class: "btn", text: "[ Approve ]", onclick: () => decide("approve") }));
      if (s.decision !== "hidden") rv.push(el("button", { type: "button", class: "btn ghost", text: "[ Hide ]", onclick: () => decide("hide") }));
      if (s.decision) rv.push(el("button", { type: "button", class: "link", text: "Back to waiting", onclick: () => decide("clear") }));
      if (!s.latest) rv.push(el("span", { class: "hint", text: "The directory follows their latest submission." }));
    } else if (s.state === "stored") rv.push(el("span", { class: "hint", text: "Not asking to be in the Student Directory." }));
    $("dReview").replaceChildren(...rv);
    // History
    const others = subs.filter((x) => x.id !== s.id && x.name.toLowerCase() === s.name.toLowerCase());
    $("dHistory").hidden = !others.length;
    $("dHistory").querySelector("ul").replaceChildren(...others.map((o) => el("li", {}, el("button", { type: "button", class: "link", text: ADL.format(new Date(o.completedAt || o.submittedAt)) + " · " + (STATE[o.state] || o.state) + (o.latest ? " · latest" : ""), onclick: () => openDrawer(o.id) }))));
  }
  function say(text, ok) { $("dMsg").textContent = text; $("dMsg").className = "msg" + (ok ? " ok" : ""); }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const now = read(), changes = {};
    for (const k of FIELDS) if (now[k] !== original[k]) changes[k] = now[k];
    if (!Object.keys(changes).length) { say("Nothing has changed."); return; }
    for (const k of FIELDS) form.elements[k].removeAttribute("aria-invalid");
    try {
      const r = await api("PATCH", "/api/submissions/" + current.id, changes);
      original = now;
      say("Saved: " + r.changed.join(", ") + ".", true);
      await loadSubs();
    } catch (err) {
      if (err.quiet) return;
      if (err.data?.fields) for (const [k, m] of Object.entries(err.data.fields)) { form.elements[k]?.setAttribute("aria-invalid", "true"); }
      say(err.data?.fields ? Object.entries(err.data.fields).map(([k, m]) => k + ": " + m).join(" ") : err.message);
    }
  });
  $("dRevert").addEventListener("click", () => { fill(current); say(""); });
  async function decide(action) {
    try { await api("POST", "/api/submissions/" + current.id + "/" + action); say(action === "approve" ? "Approved." : action === "hide" ? "Hidden." : "Back to waiting.", true); await loadSubs(); }
    catch (err) { if (!err.quiet) say(err.message); }
  }
  // ------------------------------------------------------------ add or replace a file
  // The browser uploads straight to R2 under a new key; the server checks it,
  // brings it down and only then swaps it in and deletes the old one.
  let uploading = false;
  const LABEL = { photo: "Headshot", poster: "Image 1", poster2: "Image 2", poster3: "Image 3" };
  function pick(kind) {
    if (uploading) return;
    const input = $("dFile");
    input.accept = kind === "photo" ? "image/jpeg,image/png,image/webp" : "image/png,.png";
    input.dataset.kind = kind;
    input.value = "";
    input.click();
  }
  $("dFile").addEventListener("change", async () => {
    const file = $("dFile").files[0], kind = $("dFile").dataset.kind;
    if (!file || !current) return;
    if (kind === "photo") return cropHeadshot(file);
    if (!(await isPng(file))) { say("Project images must be PNG files."); return; }
    if (file.size > 250 * 1048576) { say("That image is over 250 MB."); return; }
    say("Preparing…", true);
    const web = current.listed ? await webCopy(file) : null;
    await upload(kind, file, web);
  });
  async function isPng(file) {
    const b = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v);
  }
  // The Student Directory's copy, as the form makes it: a JPEG, 2400 px on the long side.
  async function webCopy(file) {
    try {
      let bmp;
      try { bmp = await createImageBitmap(file); } catch { return null; }
      const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.88));
    } catch { return null; }
  }
  function putPart(url, blob, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.upload.onprogress = (e) => onProgress(e.loaded);
      xhr.onload = () => { const etag = xhr.getResponseHeader("ETag"); xhr.status < 300 && etag ? resolve(etag) : reject(Object.assign(new Error("part " + xhr.status), { status: xhr.status })); };
      xhr.onerror = () => reject(new Error("network"));
      xhr.send(blob);
    });
  }
  async function upload(kind, file, web) {
    const id = current.id, label = LABEL[kind];
    uploading = true;
    $("dMedia").setAttribute("aria-busy", "true");
    $("dUp").hidden = false; $("dUpFill").style.width = "0%";
    try {
      const plan = await api("POST", "/api/submissions/" + id + "/replace/start", {
        kind, file: { size: file.size, type: file.type || (kind === "photo" ? "image/jpeg" : "image/png") },
        web: web ? { size: web.size, type: "image/jpeg" } : undefined,
      });
      const blobs = { main: file, web };
      const jobs = [];
      for (const [which, { urls }] of Object.entries(plan.files)) urls.forEach((url, i) => jobs.push({ which, i, url, blob: blobs[which].slice(i * plan.partSize, (i + 1) * plan.partSize) }));
      const total = jobs.reduce((n, j) => n + j.blob.size, 0), loaded = new Map();
      const etags = Object.fromEntries(Object.keys(plan.files).map((k) => [k, []]));
      const show = () => { let n = 0; loaded.forEach((v) => (n += v)); const pct = Math.min(100, Math.floor((n / total) * 100)); $("dUpFill").style.width = pct + "%"; say("Uploading " + label.toLowerCase() + ": " + pct + "%", true); };
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
        while (next < jobs.length) {
          const job = jobs[next++];
          for (let attempt = 0; ; attempt++) {
            try { etags[job.which][job.i] = await putPart(job.url, job.blob, (l) => { loaded.set(job, l); show(); }); break; }
            catch (e) { loaded.set(job, 0); if (e.status === 403 || attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); }
          }
        }
      }));
      say("Checking and saving…", true);
      const done = await api("POST", "/api/submissions/" + id + "/replace/complete", { token: plan.token, etags });
      say(label + (done.had === "added" ? " added." : " replaced.") + (kind !== "photo" && current.listed && !web ? " (No directory copy could be made in this browser.)" : ""), true);
      await loadSubs();
    } catch (err) {
      if (!err.quiet) say(err.status ? err.message : "The upload stopped. Check your connection and try again.");
    } finally {
      uploading = false;
      $("dMedia").removeAttribute("aria-busy");
      $("dUp").hidden = true;
    }
  }

  // The crop window: drag, zoom (slider, wheel, pinch), arrow keys.
  const crop = { canvas: $("cropCanvas"), bmp: null, s: 1, min: 1, max: 1, x: 0, y: 0 };
  const TW = 600, TH = 800;
  function draw() {
    const g = crop.canvas.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, TW, TH);
    if (crop.bmp) g.drawImage(crop.bmp, crop.x, crop.y, crop.bmp.width * crop.s, crop.bmp.height * crop.s);
  }
  function clamp() {
    crop.x = Math.min(0, Math.max(TW - crop.bmp.width * crop.s, crop.x));
    crop.y = Math.min(0, Math.max(TH - crop.bmp.height * crop.s, crop.y));
  }
  function zoomTo(z, cx = TW / 2, cy = TH / 2) {
    z = Math.min(crop.max, Math.max(crop.min, z));
    crop.x = cx - (cx - crop.x) * (z / crop.s); crop.y = cy - (cy - crop.y) * (z / crop.s); crop.s = z;
    clamp();
    $("cropZoom").value = crop.max > crop.min ? Math.round((Math.log(z / crop.min) / Math.log(crop.max / crop.min)) * 100) : 0;
    draw();
  }
  async function cropHeadshot(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { say("That photo could not be opened. Choose a JPG, PNG or WebP."); return; }
    crop.bmp?.close?.();
    crop.bmp = bmp;
    crop.min = Math.max(TW / bmp.width, TH / bmp.height);
    crop.max = Math.max(crop.min * 4, 1);
    crop.s = crop.min; crop.x = (TW - bmp.width * crop.s) / 2; crop.y = (TH - bmp.height * crop.s) / 2;
    $("cropZoom").value = 0;
    draw();
    $("crop").showModal();
    crop.canvas.focus();
  }
  $("cropZoom").addEventListener("input", () => zoomTo(crop.min * Math.pow(crop.max / crop.min, $("cropZoom").value / 100)));
  const pts = new Map(); let pinch = null;
  const toTile = (e) => { const r = crop.canvas.getBoundingClientRect(); return { x: ((e.clientX - r.left) * TW) / r.width, y: ((e.clientY - r.top) * TH) / r.height }; };
  crop.canvas.addEventListener("pointerdown", (e) => { crop.canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId, toTile(e)); pinch = null; });
  crop.canvas.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId) || !crop.bmp) return;
    const now = toTile(e), before = pts.get(e.pointerId);
    pts.set(e.pointerId, now);
    if (pts.size === 2) { const [a, b] = [...pts.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y); if (pinch) zoomTo((crop.s * d) / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2); pinch = d; return; }
    crop.x += now.x - before.x; crop.y += now.y - before.y; clamp(); draw();
  });
  for (const ev of ["pointerup", "pointercancel"]) crop.canvas.addEventListener(ev, (e) => { pts.delete(e.pointerId); pinch = null; });
  crop.canvas.addEventListener("wheel", (e) => { e.preventDefault(); const p = toTile(e); zoomTo(crop.s * Math.exp(-e.deltaY * 0.0015), p.x, p.y); }, { passive: false });
  crop.canvas.addEventListener("keydown", (e) => {
    const m = { ArrowLeft: [10, 0], ArrowRight: [-10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[e.key];
    if (m) { crop.x += m[0]; crop.y += m[1]; clamp(); draw(); e.preventDefault(); }
    else if (e.key === "+" || e.key === "=") zoomTo(crop.s * 1.1);
    else if (e.key === "-") zoomTo(crop.s / 1.1);
  });
  $("cropCancel").addEventListener("click", () => $("crop").close());
  $("cropOk").addEventListener("click", async () => {
    const c = document.createElement("canvas");
    c.width = TW; c.height = TH;
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, TW, TH);
    g.drawImage(crop.bmp, crop.x, crop.y, crop.bmp.width * crop.s, crop.bmp.height * crop.s);
    const img = g.getImageData(0, 0, TW, TH), p = img.data;
    for (let i = 0; i < p.length; i += 4) p[i] = p[i + 1] = p[i + 2] = Math.round(0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2]);
    g.putImageData(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92));
    $("crop").close();
    if (!blob) { say("This browser could not crop the photo. Try another browser."); return; }
    await upload("photo", new File([blob], "headshot.jpg", { type: "image/jpeg" }));
  });

  async function removeImage(kind, label) {
    const fig = [...$("dMedia").querySelectorAll("figure")].find((f) => f.textContent.includes(label));
    const btn = fig && [...fig.querySelectorAll("button")].find((b) => b.textContent.startsWith("Remove"));
    if (btn && btn.dataset.armed !== "1") { btn.dataset.armed = "1"; btn.textContent = "Remove for good?"; setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ""; btn.textContent = "Remove"; } }, 4000); return; }
    try { await api("DELETE", "/api/submissions/" + current.id + "/files/" + kind); say(label + " removed.", true); await loadSubs(); }
    catch (err) { if (!err.quiet) say(err.message); }
  }
  async function hidePhoto(hide) {
    try { await api("PATCH", "/api/submissions/" + current.id, { photoHidden: hide }); say(hide ? "Headshot hidden. They stay in the directory with a blank tile." : "Headshot shown on the website again.", true); await loadSubs(); }
    catch (err) { if (!err.quiet) say(err.message); }
  }
  async function removePhoto(btn) {
    if (btn.dataset.armed !== "1") { btn.dataset.armed = "1"; btn.textContent = "Remove for good?"; setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ""; btn.textContent = "Remove"; } }, 4000); return; }
    try { await api("DELETE", "/api/submissions/" + current.id + "/files/photo"); say("Headshot removed. Without one, they are not shown in the Student Directory.", true); await loadSubs(); }
    catch (err) { if (!err.quiet) say(err.message); }
  }

  $("dDelete").addEventListener("click", async () => {
    if ($("dConfirm").value !== current.name) { say("Type the name exactly as shown to delete."); $("dConfirm").focus(); return; }
    try { await api("DELETE", "/api/submissions/" + current.id, { confirm: $("dConfirm").value }); $("drawer").close(); await loadSubs(); }
    catch (err) { if (!err.quiet) say(err.message); }
  });
  const UNSAVED = "You have unsaved edits. Save them, or press Undo my edits, then close.";
  $("dClose").addEventListener("click", () => { if (uploading) say("Wait for the upload to finish."); else if (dirty()) say(UNSAVED); else $("drawer").close(); });
  $("drawer").addEventListener("cancel", (e) => { if (uploading || dirty()) { e.preventDefault(); say(uploading ? "Wait for the upload to finish." : UNSAVED); } });
  $("drawer").addEventListener("click", (e) => { if (e.target === $("drawer")) $("dClose").click(); });

  // ------------------------------------------------------------ change log
  $("auditBtn").addEventListener("click", async () => {
    const list = $("audit");
    if (!list.hidden) { list.hidden = true; return; }
    try {
      const d = await api("GET", "/api/audit");
      list.replaceChildren(...(d.entries.length ? d.entries.slice(0, 100).map((a) => el("li", { class: "admin" },
        el("time", { text: ADL.format(new Date(a.at)) }),
        a.by.split("@")[0] + " " + a.action + (a.name ? " " + a.name : "") + (a.after ? ": " + Object.keys(a.after).join(", ") : ""))) : [el("li", { text: "No changes yet." })]));
      list.hidden = false;
    } catch {}
  });

  // ------------------------------------------------ directory views by person
  // Opened from the Student Directory tile. One row per graduate: the total
  // times their profile was opened and how many have it open now; a row opens
  // to a line graph of opens over time.
  const views = { data: null, open: new Set(), times: new Map(), range: "24h", timer: 0 };
  const SVGNS = "http://www.w3.org/2000/svg";
  const svg = (tag, attrs = {}) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
  const DAY = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Adelaide", day: "numeric", month: "short" });
  const DAYHOUR = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Adelaide", weekday: "short", hour: "numeric" });
  const HOUR = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Adelaide", hour: "numeric" });
  const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

  /** The page-wide range: what every count, the order and every graph cover. */
  const RANGE = {
    "1h": { label: "1 hour", short: "1 h", ms: 3600e3, size: 5 * 60e3, per: "per 5 minutes" },
    "24h": { label: "24 hours", short: "24 h", ms: 24 * 3600e3, size: 3600e3, per: "per hour" },
    "7d": { label: "7 days", short: "7 days", ms: 7 * 24 * 3600e3, size: 6 * 3600e3, per: "per 6 hours" },
    "14d": { label: "14 days", short: "14 days", ms: 14 * 24 * 3600e3, size: 12 * 3600e3, per: "per 12 hours" },
  };
  try { const r = localStorage.getItem("stitch.range") || localStorage.getItem("stitch.viewsRange"); if (RANGE[r]) views.range = r; } catch {}

  /** Opens counted into buckets across the chosen range, oldest first: [{ at, n }]. */
  function buckets(times, range) {
    const { ms, size } = RANGE[range], now = Date.now();
    const start = Math.floor((now - ms) / size) * size + size;
    const out = [];
    for (let at = start; at <= now; at += size) out.push({ at, n: 0 });
    for (const t of times) {
      const i = Math.floor((t - start) / size);
      if (i >= 0 && i < out.length) out[i].n += 1;
    }
    return { out, size };
  }

  /** A line graph of [{ at, n }] buckets, with a y scale and time labels. */
  function drawChart(out, size, one, many) {
    const W = 640, Hh = 170, L = 30, R = 8, T = 10, B = 24;
    const max = Math.max(1, ...out.map((b) => b.n));
    const top = max <= 4 ? max : Math.ceil(max / 4) * 4;
    const x = (i) => L + (out.length === 1 ? 0 : (i * (W - L - R)) / (out.length - 1));
    const y = (n) => T + (Hh - T - B) * (1 - n / top);
    const s = svg("svg", { viewBox: `0 0 ${W} ${Hh}`, role: "img" });
    for (const v of [0, top / 2, top]) {
      s.append(svg("line", { class: "axis", x1: L, x2: W - R, y1: y(v), y2: y(v) }));
      const t = svg("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }); t.textContent = Number.isInteger(v) ? v : ""; s.append(t);
    }
    const pts = out.map((b, i) => `${x(i).toFixed(1)},${y(b.n).toFixed(1)}`);
    s.append(svg("path", { class: "area", d: `M${x(0)},${y(0)} L${pts.join(" L")} L${x(out.length - 1)},${y(0)} Z` }));
    s.append(svg("polyline", { class: "line", points: pts.join(" ") }));
    out.forEach((b, i) => {
      if (!b.n) return;
      const c = svg("circle", { class: "dot", cx: x(i), cy: y(b.n), r: 2.6 });
      const tt = svg("title"); tt.textContent = plural(b.n, one, many) + " · " + (size < 3600e3 ? HM.format(b.at) : DAYHOUR.format(b.at) + (size > 3600e3 ? "–" + HOUR.format(b.at + size) : ""));
      c.append(tt); s.append(c);
    });
    const labels = 6, step = Math.max(1, Math.round((out.length - 1) / (labels - 1)));
    for (let i = 0; i < out.length; i += step) {
      const t = svg("text", { x: x(i), y: Hh - 6, "text-anchor": i === 0 ? "start" : "middle" });
      t.textContent = views.range === "1h" ? HM.format(out[i].at) : views.range === "24h" ? HOUR.format(out[i].at) : views.range === "7d" ? DAYHOUR.format(out[i].at) : DAY.format(out[i].at);
      s.append(t);
    }
    return s;
  }

  function chart(times) {
    const { out, size } = buckets(times, views.range);
    const s = drawChart(out, size, "view", "views");
    const inRange = out.reduce((n, b) => n + b.n, 0);
    const what = "in the last " + RANGE[views.range].label + ", " + RANGE[views.range].per;
    s.setAttribute("aria-label", plural(inRange, "view", "views") + " " + what);
    return el("div", { class: "vchart" }, s, el("p", { class: "cap", text: plural(inRange, "view", "views") + " " + what + (times.length ? " · last opened " + ago(new Date(times[times.length - 1]).toISOString()) : "") + "." }));
  }

  async function paintChart(li, p) {
    let times = views.times.get(p.key);
    if (!times || times.length !== p.total) {
      try { times = (await api("GET", "/api/views/" + encodeURIComponent(p.key))).times; } catch { return; }
      views.times.set(p.key, times);
    }
    li.querySelector(".vchart")?.remove();
    if (views.open.has(p.key)) li.append(chart(times));
  }

  function paintViews() {
    const d = views.data;
    if (!d) return;
    const q = $("vSearch").value.trim().toLocaleLowerCase("en-AU");
    const r = views.range, inRange = (p) => p.counts?.[r] ?? 0;
    const shown = d.people.filter((p) => !q || p.name.toLocaleLowerCase("en-AU").includes(q))
      .sort((a, b) => inRange(b) - inRange(a) || b.now - a.now || a.name.localeCompare(b.name, "en-AU"));
    $("vColViews").textContent = "Views, " + RANGE[r].short;
    const ts = d.totalSeries;
    if (ts && RANGE[r].size === ts.size) {
      const out = ts.counts.map((n, i) => ({ at: ts.start + i * ts.size, n }));
      const c = drawChart(out, ts.size, "view", "views");
      c.setAttribute("aria-label", "All profile views in the last " + RANGE[r].label + ", " + RANGE[r].per);
      $("vTotal").replaceChildren(el("p", { class: "cap", text: "All profiles: " + plural(d.totals?.[r] ?? 0, "view", "views") + " in the last " + RANGE[r].label + ", " + RANGE[r].per + "." }), c);
    } else $("vTotal").replaceChildren();
    $("vMeta").textContent = plural(d.totals?.[r] ?? 0, "profile view", "profile views") + " in the last " + RANGE[r].label + " · " + d.total + " in all" + (d.since ? " since " + ADL.format(new Date(d.since)) : ", counting from now") + " · " + plural(d.people.filter((p) => p.shown).length, "profile", "profiles") + " in the directory.";
    const rows = shown.map((p) => {
      const open = views.open.has(p.key);
      const li = el("li", { class: "vrow", "data-open": open || null });
      const btn = el("button", { type: "button", "aria-expanded": String(open), onclick: () => {
        if (views.open.has(p.key)) views.open.delete(p.key); else views.open.add(p.key);
        paintViews();
      } },
        el("span", { class: "who" }, el("b", { text: p.name }), el("small", { text: (p.shown ? p.degree : "No longer in the directory") || "" })),
        el("span", { class: "num now" + (p.now ? " on" : ""), text: String(p.now), title: plural(p.now, "person", "people") + " on this profile now" }),
        el("span", { class: "num", text: String(inRange(p)), title: p.total + " in all" }));
      li.append(btn);
      if (open) paintChart(li, p);
      return li;
    });
    $("vList").replaceChildren(...(rows.length ? rows : [el("li", { class: "vempty", text: q ? "Nobody in the directory matches “" + $("vSearch").value.trim() + "”." : "No profiles yet." })]));
  }

  async function loadViews() {
    try { views.data = await api("GET", "/api/views?range=" + views.range); paintViews(); } catch (err) { if (!err.quiet) $("vMeta").textContent = "Could not load the views. Trying again…"; }
  }
  function openViews() {
    if (!$("views").open) $("views").showModal();
    loadViews();
    clearInterval(views.timer);
    views.timer = setInterval(() => { if ($("views").open) loadViews(); }, 10000);
  }
  for (const o of document.querySelectorAll("#views [data-range]")) o.setAttribute("aria-pressed", String(o.dataset.range === views.range));
  $("openViews").addEventListener("click", openViews);
  $("vClose").addEventListener("click", () => $("views").close());
  $("views").addEventListener("close", () => clearInterval(views.timer));
  $("vSearch").addEventListener("input", paintViews);
  // One range for the whole console: the switch on the main page and the one
  // in "Views by person" are the same setting, and every graph follows it.
  function setRange(r) {
    views.range = r;
    try { localStorage.setItem("stitch.range", r); } catch {}
    for (const o of document.querySelectorAll("[data-range]")) o.setAttribute("aria-pressed", String(o.dataset.range === r));
    loadMetrics();
    if ($("views").open) loadViews(); else paintViews();
  }
  for (const b of document.querySelectorAll("[data-range]")) b.addEventListener("click", () => setRange(b.dataset.range));
  for (const o of document.querySelectorAll("[data-range]")) o.setAttribute("aria-pressed", String(o.dataset.range === views.range));

  // ------------------------------------------------- line graph on every number
  // The service records every live number once a minute (its peak that minute);
  // each tile draws that history over the chosen range under its number.
  const SPARK = {
    sOnline: ["total", "on the site"], sForm: ["typing", "filling in the form"], sUploading: ["uploading", "uploading"],
    sPeople: ["people", "people submitted"], sWaiting: ["waiting", "waiting for review"], sQueue: ["queue", "files coming down"],
  };
  const PAGE_LABEL = { home: "on Home", info: "on Info", links: "on Links", form: "on the form", directory: "in the Student Directory", sponsors: "on Sponsors" };
  const LEVEL = new Set(["people", "waiting", "queue"]);
  let metricsTimer = 0;
  function spark(values, start, size, name, label) {
    const W = 200, H = 40, P = 2;
    const max = Math.max(1, ...values);
    const x = (i) => (values.length === 1 ? W : (i * W) / (values.length - 1));
    const y = (v) => P + (H - 2 * P) * (1 - v / max);
    const pts = values.map((v, i) => x(i).toFixed(1) + "," + y(v).toFixed(1)).join(" ");
    const s = svg("svg", { class: "spark", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img" });
    s.append(svg("path", { class: "area", d: `M0,${H} L${pts.replace(/ /g, " L")} L${W},${H} Z` }));
    s.append(svg("polyline", { class: "line", points: pts }));
    const peak = Math.max(0, ...values), at = values.indexOf(peak);
    const said = LEVEL.has(name)
      ? label + ": " + values[values.length - 1] + " now, " + values[0] + " " + RANGE[views.range].label + " ago"
      : "Most " + label + " at once in the last " + RANGE[views.range].label + ": " + peak + (peak ? " (" + (size < 3600e3 * 24 ? DAYHOUR.format(start + at * size) : DAY.format(start + at * size)) + ")" : "");
    s.setAttribute("aria-label", said);
    const t = svg("title"); t.textContent = said; s.append(t);
    return { s, caption: LEVEL.has(name) ? RANGE[views.range].short : "peak " + peak + " · " + RANGE[views.range].short };
  }
  function paintSparks(m) {
    const put = (tile, name, label) => {
      const values = m.series[name];
      if (!values) return;
      const { s, caption } = spark(values, m.start, m.size, name, label);
      tile.querySelector("svg.spark")?.remove();
      tile.querySelector("small.peak")?.remove();
      tile.append(s, el("small", { class: "peak", text: caption }));
    };
    for (const [id, [name, label]] of Object.entries(SPARK)) put($(id).parentElement, name, label);
    for (const tile of $("vgrid").children) put(tile, tile.dataset.page, PAGE_LABEL[tile.dataset.page] || tile.dataset.page);
  }
  async function loadMetrics() {
    try { paintSparks(await api("GET", "/api/metrics?range=" + views.range)); } catch {}
  }
  function startMetrics() { clearInterval(metricsTimer); loadMetrics(); metricsTimer = setInterval(loadMetrics, 30000); }

  // ------------------------------------------------------------ start
  async function start() {
    const me = await api("GET", "/api/me").catch(() => ({}));
    if (!me.email) return showSignin();
    $("me").textContent = me.email;
    $("signin").hidden = true; $("app").hidden = false;
    first = true; version = -1;
    startLive();
    startMetrics();
  }
  start();
})();
