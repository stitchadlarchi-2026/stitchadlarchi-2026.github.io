# Deploying stitchexhibition.com

Breeze designs the page. This directory is everything that puts it on the
internet. Nobody has to run any of it by hand — **a push to `main` is the
deploy** — but when something looks wrong, this is where to look.

## What happens when you push to `main`

```
  push to main
       │
       ▼
  GitHub Actions (.github/workflows/checks.yml)
       │   looks the site over, builds the image, reports in the job summary
       │   never fails, never blocks
       ▼
  nch-deploy on Bijin's server, every 2 minutes
       │   git pull --ff-only  →  docker compose up -d --build  →  wait for healthy
       ▼
  nginx container  →  Cloudflare Tunnel  →  https://stitchexhibition.com
```

Expect the change to be live **within about three minutes** of the push: up to
two for the poller to come round, plus a few seconds to rebuild a static image.

Nothing in this repository reaches into the server, and the server holds no
GitHub credential that can write here. The server pulls; GitHub never pushes.

## The pieces

| Path | What it is |
|---|---|
| `Dockerfile` | Bakes the site into `nginx:1.29-alpine`. Copies the whole repo, then strips the infrastructure back out, so new pages and assets ship without anyone editing it |
| `compose.yaml` | The stack: `web` (nginx) + `usage` (view and click counters) + `submissions` (the exhibition form, with the R2 bucket `stitch-uploads`) + `cloudflared` (this app's own tunnel). Compose project `stitch-exhibition` |
| `deploy/nginx.conf` | Security headers, gzip, cache policy, the `www` → apex redirect, and the usage beacon |
| `deploy/usage/` | The usage counters. `beacon.js` is added to every page by nginx as it serves it, so `index.html` never carries it. It sends one word per page view or click: no cookie, no storage, no identifier. `server.mjs` counts the words and serves the totals on `127.0.0.1:9094` for the monitoring page. If it is down, the page is unaffected |
| `deploy/submissions/` | The exhibition form on the Links page: each graduate's name, email and two yes/no questions, then (on a yes) their details, a headshot tile and up to three optional PNG project images. The files go from the browser straight to the R2 bucket `stitch-uploads`; `server.mjs` signs the upload URLs, checks what arrived, and copies it down to this box. `r2.mjs` talks to R2, `zip.mjs` builds the committee's downloads, `metadata.mjs` strips image metadata. `dev.mjs` runs the site and the form locally. See *Exhibition submissions* below |
| `deploy/provision-tunnel.sh` | Creates or reuses the Cloudflare tunnel and DNS. Idempotent; safe to re-run |
| `.env.example` | The variable names. The real `.env` lives only on the server and is gitignored |

## Hostnames

| Host | Serves |
|---|---|
| `stitchexhibition.com` | The site. This is the canonical address |
| `www.stitchexhibition.com` | `301` to the apex |

Both are proxied CNAMEs onto the `stitch-exhibition` named tunnel, on Bijin's
own Cloudflare account. No port is open on the router; nothing is published
beyond `127.0.0.1:8094` on the box itself, for local checking.

## What the checks block, and what they don't

The server's deploy poller refuses to deploy a commit whose GitHub `site` check
did not pass. Bijin asked for a pipeline that never blocks the page, so the site
notes (titles, missing files) are advisory and go in the job summary.

Two things do block, and only for the server code under `deploy/`: every
`deploy/*/*.mjs` must parse, and the web, usage and submissions images must
build. The stack holds exhibition submissions, and a server that cannot start
would lose them. A blocked commit leaves the last good one running. Nothing in
`index.html` or the assets can fail these steps, so **a commit that breaks the
page will still deploy**: the page is one file, and a mistake shows on the site
straight away.

## On the server

```bash
nch-deploy status                      # deployed commit, and any drift
nch-deploy check                       # what would deploy next, and why
nch-deploy run --only stitch-exhibition   # don't; let the timer do it
nch-deploy rollback stitch-exhibition  # back to the previous image, now

docker compose -p stitch-exhibition -f compose.yaml ps
docker logs stitch-exhibition-cloudflared-1 --tail 50
curl -sI http://127.0.0.1:8094/        # the site without going through Cloudflare
```

The stack is registered in `/etc/docker-stacks.conf`, so it comes back by itself
after the box's Sunday-morning reboot, and on the monitoring page at
`platform.nchconsultancy.com/admin/monitoring` as **STITCH Exhibition**.

## Exhibition submissions

Graduates fill in the form under **Links → Exhibition**: their name and
personal email, then two yes/no questions: will they exhibit on the night, and
do they want to be in the Student Directory. A yes to either asks for the rest:
degree, project title and overview, optional LinkedIn, Instagram, website and
place of origin, a headshot and up to three PNG project images (optional). No to both submits the name,
email and answers alone, stored at once with no upload. The decisions behind
every limit are in `SECURITY.md`; the load test behind them is in
`deploy/submissions/LOADTEST.md`.

### How a submission travels

```
 browser ──1. POST /_s/start (details, Turnstile, file sizes)──▶ submissions
         ◀──── presigned part URLs, valid 24 h ────────────────
 browser ──2. PUT each 16 MB part, 4 at a time, retried ──────▶ R2 bucket stitch-uploads
 browser ──3. POST /_s/complete (the parts' ETags) ───────────▶ submissions
                       checks size, first bytes, pixel size in R2 ──▶ "uploaded"
 submissions ◀──4. transfer worker, 2 files at a time ──────── R2  ──▶ "stored"
```

The files never pass through nginx, through Cloudflare's 100 MB limit on a
request to stitchexhibition.com, or up the home connection. A rush of 300
people becomes a queue in R2 that the box drains at its own pace (R2 to the
box measured 368 Mbit/s; a 250 MB poster comes down in about 6 s). Every
submission is a JSON record on the `submissions-data` volume, so a restart
picks the queue up where it stopped.

- **Files:** the headshot is cropped in the browser (a crop window to move
  and zoom it) to a 600 x 800 black-and-white JPEG tile, and only the tile is
  sent; the service refuses any other size. Project images (kinds `poster`,
  `poster2`, `poster3`, all optional) are PNG only, up to 250 MB each, with
  no DPI, pixel size or quality rule. Types are checked twice: as declared at
  start, and by each file's real first bytes in R2 at complete. Image metadata
  (location, camera, text) is removed before anything is kept; each project image is
  stripped as it streams, never held in memory. There is no booklet.
- **Where it lands:** records and headshots on `submissions-data` (backed up
  nightly by `nch-backup-all`); project images on `submissions-files`.
  Every object stays in R2 as well, as the off-box copy of the big files, until
  the deletion date.
- **Limits:** 120 starts or completes a minute per address (a class on campus
  Wi-Fi shares one); 600 uploads open at once; 50 GB always kept free on the
  disk, after counting what open uploads have promised. Above any of them the
  form asks people to try again in a few minutes.
- **Bot check:** Cloudflare Turnstile, widget **STITCH exhibition form**.
- **Unfinished uploads:** given up after 24 hours, and their parts aborted in R2.
- **Deletion:** after 31 January 2027 the service empties both volumes and the
  R2 bucket, and the form closes, as the notice on the form promises. The
  bucket's lifecycle rule deletes everything on 1 February 2027 as well. To move
  the date, change `DELETE_AFTER` and `CONSENT` in `server.mjs`, the notice in
  `index.html` and the bucket rule, together.
- **Configuration** (all in `.env`; compose will not start without them):
  `SUBMISSIONS_KEY`, `TURNSTILE_SECRET`, `R2_ENDPOINT`, `R2_BUCKET`,
  `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`. The R2 key can reach the
  `stitch-uploads` bucket and nothing else.

```bash
# the committee's downloads, from anywhere (any username, the key as password)
https://stitchexhibition.com/_s/export            # submissions.xlsx + photos/<Full Name>.jpg
https://stitchexhibition.com/_s/export/posters    # images/<Full Name>.png, <Full Name> 2.png, 3.png (large)
https://stitchexhibition.com/_s/status            # headcount, the queue, anything flagged

# the queue, from the box
docker logs stitch-exhibition-submissions-1 --since 1h | grep -E 'start|complete|transfer'

# remove one person on request: find their records, then delete their files here and in R2
docker exec stitch-exhibition-submissions-1 grep -l '"name": "Full Name"' /data/*.json
docker exec stitch-exhibition-submissions-1 sh -c 'rm /data/<id>.* /files/<id>.*'
#   ...and the objects under submissions/<id>/ in the stitch-uploads bucket
#   (Cloudflare dashboard → R2 → stitch-uploads)
```

The exports take each person's latest *stored* submission. Someone whose newest
entry is still coming down from R2 appears with their previous one, and in
`stillComingDown` in `/_s/status`. With no `SUBMISSIONS_KEY`, the downloads
answer 404. Five wrong passwords in a minute lock that address out for the rest
of the minute. If the service is down, the page is unaffected and the form says
it could not send.

### Admin console

`https://admin.stitchexhibition.com`: sign in with one of the addresses in
`CONSOLE_EMAILS` (`compose.yaml`); a six-digit code arrives by email. It shows
who is on the site right now (by page, filling in the form, uploading), the
upload pipeline, an activity feed, and every submission. Click a row to edit
any field, approve or hide it in the Student Directory, download or remove an
image, add or replace the headshot or any project image (the headshot gets
the same crop window as the form), or delete the submission (type the name
to confirm). Every change goes
to `/data/audit.log` and the console's change log. The decisions are in
`SECURITY.md`; the code is `deploy/submissions/console.mjs` and
`deploy/submissions/console/`.

To add or remove an admin, edit `CONSOLE_EMAILS` in `compose.yaml` and push.

The live view depends on `deploy/usage/beacon.js`, served as `/_u.js`, which
browsers and Cloudflare keep for hours. nginx adds it to the page as
`/_u.js?v=N`: after changing it, raise `N` in `deploy/nginx.conf` (and in
`dev.mjs`), so every visitor fetches the new one on their next page load.

Profile views ("Views by person", from the Student Directory tile) are
`/data/views.log`, one line per opened profile: `{"at": <ms>, "key": "<name key>"}`.
The console's line graphs read `/data/metrics.log`: one line a minute with
every live number (its peak that minute), trimmed to 14 days on each start
and once a day. The graphs fill in from the moment it was deployed.
Locally, `node deploy/submissions/dev.mjs` runs the console at
`http://localhost:8001`: sign in as `dev@example.com`, and the code prints in
that terminal instead of being emailed.

### Graduates editing their submission

Under the form, **Already filled it out? Edit your submission** emails a code to
the address on their submission and then fills the form with what they sent.
Saving changes the same submission (`deploy/submissions/edit.mjs`); new files
go through `swap.mjs`, the same path as the console's Replace. An edit to a
live directory profile sends it back to "Waiting review" in the console. The
codes' sender is `EDIT_MAIL_FROM` in `.env` (or `CONSOLE_MAIL_FROM` if unset).
Locally the code prints in the `dev.mjs` terminal.

### Student Directory

Graduates who answer yes to the Student Directory also upload a small JPEG
web copy of each project image (kinds `posterWeb`, `posterWeb2`, `posterWeb3`, optional, through the same
`/start` → R2 → transfer path); the headshot tile is served as it is. Nothing
is public until the committee approves it at `https://stitchexhibition.com/_s/review`
(same password as the downloads). The page lists everyone as waiting, live,
hidden or not in the directory, with Approve and Hide; decisions go to
`/data/approvals.state`. The Directory page reads `/_s/directory.json`, the
images come from `/_s/media/<id>/(photo|posterWeb|posterWeb2|posterWeb3).jpg` (Cloudflare caches them
for up to five minutes, so a hidden profile's images are gone within five
minutes). Profiles show LinkedIn, Instagram and website links; email, place of
origin and the image PNGs are never public. The sheet has "Personal email",
"Exhibiting", "Asked for directory" and "Directory" columns, and lists people
who said no to both with their name and email only.

To try it locally, `node deploy/submissions/dev.mjs` now runs a stand-in for R2
(`dev-r2.mjs`, localhost only, never in the image) when no R2 settings are in
the shell, so the whole flow works without a bucket: submit at
`http://localhost:8000/#links`, approve at `/_s/review` (password `dev`), and see
it at `/#directory`.

**Exports are served from this box, so they go up the home connection** (about
44 Mbit/s measured): the sheet and headshots take seconds, but the posters
(up to 250 MB each) can take an hour or more. Start that download well before
it is needed.

## Rebuilding the tunnel from nothing

```bash
cd ~/stitch-exhibition
./deploy/provision-tunnel.sh           # rewrites .env with a working token
docker compose -f compose.yaml -p stitch-exhibition --env-file .env up -d --build
```
