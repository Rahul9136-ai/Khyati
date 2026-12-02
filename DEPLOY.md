# Deploying Purvi.AI (public URL)

Get a permanent `https://…` link: **backend on Render**, **frontend on Vercel**.
Both have free tiers and deploy straight from this GitHub repo.

> Free-tier notes: the Render backend sleeps after ~15 min idle, so the *first*
> request after a nap takes ~30–60s to wake (a "cold start"). Render's free
> Postgres expires after 90 days. Fine for a demo.

---

## 1) Backend + database on Render

1. Go to **https://dashboard.render.com/blueprints** → **New Blueprint Instance**.
2. Connect this GitHub repo (`Rahul9136-ai/Khyati`). Render reads **`render.yaml`**
   and provisions a **Postgres database** + the **`khyati-backend`** web service.
3. Click **Apply** and wait for the build + deploy to finish (a few minutes).
   Startup runs database migrations but does not seed demo accounts.
4. Copy the backend URL, e.g. `https://khyati-backend.onrender.com`.
5. Verify it's up: open `https://khyati-backend.onrender.com/api/v1/health`
   → should return `{"status":"ok",...}` (and `/docs` for the API docs).

## 2) Frontend on Vercel

1. Go to **https://vercel.com/new** and **import** the same GitHub repo.
2. **Root Directory → `frontend`** (important — the app lives in that subfolder).
   Framework preset auto-detects **Vite**; build settings come from `vercel.json`.
3. Add an **Environment Variable**:
   - **Name:** `VITE_API_BASE_URL`
   - **Value:** `https://khyati-backend.onrender.com/api/v1`  ← your Render URL + `/api/v1`
4. Click **Deploy**. Copy the resulting URL, e.g. `https://khyati.vercel.app`.

## 3) Point the backend at the frontend (CORS)

The API must allow requests from your Vercel domain:

1. In Render → **khyati-backend** → **Environment**, set (no trailing slash):
   - `BACKEND_CORS_ORIGINS` = `https://khyati.vercel.app`
   - `APP_WEB_URL` = `https://khyati.vercel.app`
2. Save — the backend redeploys automatically.

## 4) Initialize an empty production database

After migrations, run `python -m app.db.bootstrap` once in a secure interactive
environment connected to the production database. It prompts for an organization,
administrator email and a unique password of at least 16 characters; it refuses
to run if any organization or user already exists. Do not place the password in
the command line or logs. Render's free web service does not provide an
interactive shell, so use an appropriately secured environment with access to
the database or a plan with shell access. Remove database credentials from that
environment afterwards.

Existing databases are not changed by this setup. If demo accounts were created
by an earlier deployment, disable or remove them through an authorized admin
workflow before production use. Do not use the public demo passwords.

## 5) Open it

Visit your frontend URL and sign in with the administrator account you created.

You'll see **Capacity Planning** (the AGS Health CP module) and **Approval Bridge**.

---

### Scheduled report emails
Set these on the backend service, then redeploy. Until then, schedules and previews work but
sends are recorded as failed.
- `EMAIL_FROM`: the sender, on a domain your email service has verified.
- `RESEND_API_KEY`: from [Resend](https://resend.com). Needed on Render's free plan, which
  [blocks outbound SMTP](https://render.com/changelog/free-web-services-will-no-longer-allow-outbound-traffic-to-smtp-ports).
- Or, on a host that allows SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`,
  `SMTP_SECURITY` (`starttls`, `ssl` or `none`).

Reports are sent by the backend process. A free instance sleeps when idle, so a report due then
goes out late, when the service next wakes. For on-time sends use a paid instance.

### Redeploys
When connected to a Git provider, both hosts can auto-deploy on pushes to `main`.
Public repository URL deployments may require manual deployment. Startup never
automatically seeds demo accounts in production.

### Alternative: full stack on one host
`docker-compose.yml` runs the whole stack (Postgres + Redis + backend + nginx
SPA) on any Docker host — `docker compose up -d --build` then
`docker compose exec backend python -m app.db.seed`.
