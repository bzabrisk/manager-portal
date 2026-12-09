# Manager Portal — Security Audit

**Date:** 2026-09-12
**Scope:** Authentication, route protection, session handling, secret exposure, git history, transport/headers, and production dependencies.
**Mode:** Read-only. No code was changed. Nothing was committed. Secret values are shown as their first four characters followed by `…`.

---

## 1. Top findings (worst first)

| # | Severity | Finding | File:line | Why it matters | Suggested fix |
|---|---|---|---|---|---|
| 1 | **Critical** | The one shared portal password follows a guessable pattern (company name followed by a year), and the login route allows unlimited attempts with no lockout. | `server/src/routes/auth.js:5-13` | Anyone who finds the portal's web address could get in within a handful of guesses, and nothing would stop or slow them down. Once in, they can see every fundraiser, send e-checks, and email schools. | Change the password to a long random one, and add a rate limiter (e.g. `express-rate-limit`, 5 attempts per 15 minutes per IP) on `POST /api/auth/login`. |
| 2 | **High** | The live Airtable API token (`patH…`) and the live portal password (`smas…`) are stored in plain text inside `.claude/settings.local.json` (in saved shell-command permissions). Both match the current values in `.env`. | `.claude/settings.local.json:5,7,8,9` | Anyone with access to this laptop, a Time Machine backup, or a copied project folder gets full read/write access to the Airtable base and the portal. The file is kept out of git only by a machine-wide ignore rule, not by this repo's `.gitignore`, so on another machine it would be committed. | Rotate the Airtable token and portal password, delete those four permission entries, and add `.claude/settings.local.json` to the repo's `.gitignore`. |
| 3 | **High** | Production dependencies have known vulnerabilities: `multer` (upload handling, 5 advisories), `nodemailer` (email building, 8 advisories), `path-to-regexp` (URL routing, ReDoS), and `react-router` / `react-router-dom` (front-end routing, 12 advisories). | `server/package.json`, `client/package.json` | Known holes in the building blocks the portal is made of. The upload and routing ones could let an attacker tie up or crash the server; fixes already exist. | Run `npm audit fix` in `server/` and `client/`; `nodemailer` needs a major-version bump to 10.x. |
| 4 | **Medium** | If the `PORTAL_PASSWORD` environment variable is ever missing on the server, sending a login request with an empty body (`{}`) logs you in, because `undefined === undefined` is true. | `server/src/routes/auth.js:7` | A deployment mistake (forgetting one setting on Railway) would silently turn the portal into a no-password site instead of failing loudly. | Refuse to start, or always reject login, when `PORTAL_PASSWORD` is unset; also reject non-string passwords. |
| 5 | **Medium** | The cookie-signing secret falls back to the portal password, then to the hardcoded string `'fallback-secret'`. `SESSION_SECRET` is not set in the local `.env`, so locally the password is used as the signing key. Whether it is set on Railway could not be verified from the code. | `server/src/index.js:40` | The signing key is supposed to be a separate long random value. Reusing the password, or a string anyone can read on GitHub, weakens the protection on login cookies. | Set a dedicated `SESSION_SECRET` on Railway and make the server refuse to start without it (remove both fallbacks). |
| 6 | **Medium** | Login attempts are not logged at all, successful or failed. | `server/src/routes/auth.js:5-13` | If someone were guessing the password right now, there would be no record of it and no way to notice. | Log failed attempts (with IP and timestamp) and successful logins; alert on bursts of failures. |
| 7 | **Medium** | No security headers: `helmet` is not installed, there is no HSTS header, and Express's default `X-Powered-By: Express` header is sent. | `server/src/index.js` (absent) | Browsers are not told to always use HTTPS or to block common script-injection and click-jacking tricks; the server also advertises what software it runs. | `npm install helmet` and add `app.use(helmet())` before the routes; enable HSTS in production. |
| 8 | **Medium** | The Cash chatbot has tools that create, update, and **delete** Airtable tasks and update fundraisers, and it also reads Google Drive file contents. Anyone with the one shared password gets all of it, and text inside a Drive file or an Airtable field could steer the model into running those write tools ("prompt injection"). | `server/src/routes/chat.js:251-331, 815-901` | A single password already unlocks the ability to delete tasks in bulk, and a malicious document in Drive could trick Cash into doing so without a human deciding to. | Require an explicit confirmation step for `delete_tasks` and `update_fundraiser`, and treat file/record contents as untrusted data in the system prompt. |
| 9 | **Low** | The 15 MB JSON body limit is applied globally, including to the unauthenticated login route. | `server/src/index.js:37` | Someone who is not logged in can make the server chew through 15 MB uploads on every request, which is a cheap way to slow it down. | Keep the global limit at the default 100 KB and mount the automations router (which already sets its own 15 MB parser) before the global parser. |
| 10 | **Low** | Password and webhook-secret comparisons use plain `===` / `!==`, not `crypto.timingSafeEqual`. | `server/src/routes/auth.js:7`, `server/src/routes/automations.js:20` | In theory, timing differences let an attacker learn a secret one character at a time. In practice this is very hard over the internet and is far less urgent than #1. | Compare with `crypto.timingSafeEqual` on equal-length buffers. |
| 11 | **Low** | A "TEMPORARY test hook", `POST /api/automations/check-failed-payouts`, has been deployed since 2026-08-17. With `?force=true` it sends alert emails to staff regardless of throttling. It is protected by the webhook secret. | `server/src/routes/automations.js:28-42` | Leftover test doors tend to be forgotten. Anyone who obtains the webhook secret could spam the team with alert emails. | Remove it, or gate it behind `NODE_ENV !== 'production'`. |
| 12 | **Low** | Most routes return the raw internal error text (`err.message`) from Airtable, Checkbook, Anthropic, or Google to the caller. No stack traces are returned. | 18 places, e.g. `server/src/routes/echeck.js:110`, `server/src/routes/automations.js:153` | Error text from outside services can reveal table names, field names, or account details that help an attacker map the system. Mostly only visible to logged-in users. | Log the full error server-side and return a short generic message to the client. |
| 13 | **Low** | Sessions live in the server's memory (express-session's default `MemoryStore`), which the library itself says is not for production. | `server/src/index.js:39-49` | Every Railway deploy or restart logs everyone out, and the store can grow without bound. Not an intrusion risk, but a reliability one. | Use a persistent store (e.g. Redis or a SQLite/Postgres store) or accept the trade-off knowingly. |
| 14 | **Low** | `.gitignore` covers `.env` but not `.env.*` (such as `.env.local`) or `google-credentials.json`. None of those files exist today. | `.gitignore` | If someone creates one of those files later, it would be committed and pushed with real secrets inside. | Add `.env.*` and `google-credentials.json` to `.gitignore`. |

---

## 2. Section 1 — Authentication mechanism

**Files.**
- Login, session check, and logout routes: `server/src/routes/auth.js`.
- Session-gate middleware used by the protected routers: `server/src/middleware/auth.js`.
- Session configuration: `server/src/index.js:39-49`.

**Password comparison.** The exact line (`server/src/routes/auth.js:7`) is:

```js
if (password === process.env.PORTAL_PASSWORD) {
```

- It is a plain `===` string comparison against the environment variable. The password is not hashed.
- It is **not** timing-safe; `crypto.timingSafeEqual` is not used anywhere in the codebase.
- Edge case: if `PORTAL_PASSWORD` is unset on the server, a request body of `{}` makes `password` undefined and the comparison succeeds (finding #4).
- The value type is not checked; a non-string value in the JSON body is simply compared and fails, which is safe.

**Rate limiting / lockout.** None. No `express-rate-limit`, no attempt counter, no delay, no lockout. Searched `server/` for `rate-limit`, `rateLimit`, `helmet`: no hits.

**Logging.** None. The login route does not log successes or failures. The only server logging is in the automations and payout-health code paths.

**Session check.** `server/src/middleware/auth.js:1-6`:

```js
export function authMiddleware(req, res, next) {
  if (req.session && req.session.authenticated) {
    return next();
  }
  res.status(401).json({ error: 'Not authenticated' });
}
```

---

## 3. Section 2 — Route protection

### How auth is applied

Auth is applied **per router at mount time**, not globally. `server/src/index.js:51-60`:

```js
app.use('/api/auth', authRoutes);
app.use('/api/automations', automationsRoutes);  // No session auth — uses shared secret
app.use('/api/tasks', authMiddleware, taskRoutes);
app.use('/api/fundraisers', authMiddleware, fundraiserRoutes);
app.use('/api/payouts', authMiddleware, payoutsRoutes);
app.use('/api/chat', authMiddleware, chatRoutes);
app.use('/api/email', authMiddleware, emailRoutes);
app.use('/api/echeck', authMiddleware, echeckRoutes);
app.use('/api/cost', authMiddleware, costRoutes);
app.use('/api/reports', authMiddleware, reportsRoutes);
```

Every data router is mounted with `authMiddleware` in front of it. Because the middleware is attached at the mount point, every route inside those routers is covered regardless of order within the file. No router other than `automations.js` registers its own `router.use(...)`, so nothing inside a router weakens the gate. No routes are registered directly on `app` other than the production static-file handlers.

The `/api/auth` and `/api/automations` routers are mounted without the session gate. That is deliberate for both (login must be open; Pipedream cannot hold a cookie). Nothing else escapes.

### Full route table (47 routes)

"Auth enforced?" answers: would a request with **no session cookie at all** be served?

| Method | Path | File | Auth enforced? | Notes |
|---|---|---|---|---|
| POST | `/api/auth/login` | `server/src/routes/auth.js:5` | No (by design) | Compares password, sets `session.authenticated`. |
| GET | `/api/auth/check` | `server/src/routes/auth.js:15` | No (by design) | Returns only `{authenticated: true/false}`. |
| POST | `/api/auth/logout` | `server/src/routes/auth.js:23` | No (by design) | Destroys whatever session is present. |
| POST | `/api/automations/check-failed-payouts` | `server/src/routes/automations.js:33` | Shared secret header | Temporary test hook; runs payout-health check, can send alert emails. |
| POST | `/api/automations/md-payout-report` | `server/src/routes/automations.js:45` | Shared secret header | Pipedream webhook; reads/writes Airtable, uploads PDF, generates reports, may send email. |
| GET | `/api/tasks` | `server/src/routes/tasks.js:15` | Yes (session) | Reads Airtable tasks. |
| PATCH | `/api/tasks/:recordId` | `server/src/routes/tasks.js:81` | Yes | Writes Airtable task. |
| POST | `/api/tasks` | `server/src/routes/tasks.js:112` | Yes | Creates Airtable task. |
| GET | `/api/fundraisers/list` | `server/src/routes/fundraisers.js:33` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/upcoming/count` | `server/src/routes/fundraisers.js:227` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/upcoming` | `server/src/routes/fundraisers.js:245` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/active` | `server/src/routes/fundraisers.js:403` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/active/count` | `server/src/routes/fundraisers.js:414` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/ended` | `server/src/routes/fundraisers.js:600` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/ended/count` | `server/src/routes/fundraisers.js:611` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/lookup/reps` | `server/src/routes/fundraisers.js:623` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/lookup/contacts` | `server/src/routes/fundraisers.js:641` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/lookup/accounting-contacts` | `server/src/routes/fundraisers.js:657` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/lookup/products` | `server/src/routes/fundraisers.js:674` | Yes | Reads Airtable. |
| GET | `/api/fundraisers/:recordId` | `server/src/routes/fundraisers.js:689` | Yes | Reads Airtable (full detail). |
| PATCH | `/api/fundraisers/accounting-contact/:contactId` | `server/src/routes/fundraisers.js:990` | Yes | Writes Airtable contact. |
| PATCH | `/api/fundraisers/:recordId` | `server/src/routes/fundraisers.js:1011` | Yes | Writes Airtable fundraiser. |
| POST | `/api/fundraisers/:id/extract-md-payout` | `server/src/routes/fundraisers.js:1099` | Yes | Upload (5 MB cap) + Anthropic API call; no write. |
| POST | `/api/fundraisers/:id/save-md-payout` | `server/src/routes/fundraisers.js:1117` | Yes | Upload + Anthropic + Airtable writes + PDF generation. |
| POST | `/api/fundraisers/:id/upload-cookie-dough-sheet` | `server/src/routes/fundraisers.js:1144` | Yes | Upload → Airtable attachment. |
| POST | `/api/fundraisers/:id/upload-md-payout-report` | `server/src/routes/fundraisers.js:1172` | Yes | Upload → Airtable attachment. |
| GET | `/api/payouts/today` | `server/src/routes/payouts.js:57` | Yes | Reads Airtable. |
| GET | `/api/payouts/today/summary` | `server/src/routes/payouts.js:131` | Yes | Reads Airtable. |
| PATCH | `/api/payouts/:recordId` | `server/src/routes/payouts.js:156` | Yes | Writes Airtable payout fields. |
| GET | `/api/chat/weekly-summary` | `server/src/routes/chat.js:970` | Yes | Reads Airtable; Anthropic call (5-min cache). |
| POST | `/api/chat` | `server/src/routes/chat.js:1069` | Yes | Cash chatbot: Anthropic API; tools read/create/update/**delete** Airtable, read Drive. |
| GET | `/api/email/preview/:taskId` | `server/src/routes/email.js:72` | Yes | Reads Airtable. |
| POST | `/api/email/send` | `server/src/routes/email.js:188` | Yes | Sends Gmail; writes Airtable. |
| GET | `/api/echeck/bulk-preview/:repKey` | `server/src/routes/echeck.js:72` | Yes | Reads Airtable. |
| GET | `/api/echeck/preview/:taskId` | `server/src/routes/echeck.js:115` | Yes | Reads Airtable. |
| POST | `/api/echeck/bulk-send` | `server/src/routes/echeck.js:245` | Yes | **Sends money** via Checkbook; writes Airtable. |
| POST | `/api/echeck/send` | `server/src/routes/echeck.js:393` | Yes | **Sends money** via Checkbook; writes Airtable; email. |
| POST | `/api/echeck/send-physical` | `server/src/routes/echeck.js:528` | Yes | **Mails a paper check** via Checkbook; writes Airtable. |
| POST | `/api/echeck/send-report-email` | `server/src/routes/echeck.js:736` | Yes | Sends Gmail. |
| POST | `/api/echeck/zero-commission` | `server/src/routes/echeck.js:780` | Yes | Writes Airtable; sends Gmail. |
| GET | `/api/cost/preview/:taskId` | `server/src/routes/cost.js:12` | Yes | Reads Airtable. |
| POST | `/api/cost/save` | `server/src/routes/cost.js:49` | Yes | Writes Airtable. |
| POST | `/api/reports/fpr/:fundraiserId` | `server/src/routes/reports.js:187` | Yes | Generates PDF; uploads to Airtable. |
| POST | `/api/reports/rcr/:fundraiserId` | `server/src/routes/reports.js:203` | Yes | Generates PDF; uploads to Airtable. |
| POST | `/api/reports/agreement/:fundraiserId` | `server/src/routes/reports.js:322` | Yes | Generates PDF; uploads to Airtable. |
| GET | `/*` (static assets) | `server/src/index.js:65` | No (by design) | Production only: compiled front-end files. |
| GET | `*` (catch-all) | `server/src/index.js:68` | No (by design) | Production only: serves `index.html` for any unmatched path, including unknown `/api/...` paths. |

### Routes reachable without authentication

**With no cookie and no secret header:**

1. `POST /api/auth/login` — accepts a password guess. Exposes nothing on its own, but has no rate limit (finding #1).
2. `GET /api/auth/check` — returns whether the caller is logged in. Exposes nothing.
3. `POST /api/auth/logout` — destroys the caller's own session. Harmless.
4. Static files and the `*` catch-all (production only) — return the compiled React app. The bundle contains no secrets (see Section 4). Public code only.

No unauthenticated route reads or writes Airtable, sends money, or sends email.

**With no cookie but the correct `x-automation-secret` header:**

5. `POST /api/automations/md-payout-report` — reads Airtable, calls Anthropic, writes Airtable fields, attaches a PDF, generates reports, may send an alert email.
6. `POST /api/automations/check-failed-payouts` — runs the failed-payout check, may send alert emails (always, with `force=true`).

### The automations webhook authentication

`server/src/routes/automations.js:13-26`:

```js
function automationAuth(req, res, next) {
  const secret = process.env.MD_PAYOUT_WEBHOOK_SECRET;
  if (!secret) {
    console.error('[automations] MD_PAYOUT_WEBHOOK_SECRET is not set');
    return res.status(500).json({ error: 'Webhook secret not configured on server.' });
  }
  const provided = req.headers['x-automation-secret'];
  if (!provided || provided !== secret) {
    return res.status(401).json({ error: 'Invalid or missing automation secret.' });
  }
  next();
}

router.use(automationAuth);
```

- `router.use(automationAuth)` is registered **before** both route handlers, so both are covered.
- **Missing header:** `!provided` is true → 401. Correct.
- **Missing server secret:** 500, request refused. Correct (fails closed).
- **Comparison:** plain `!==`, **not** timing-safe (finding #10).
- The secret in the local `.env` is 64 hexadecimal characters (`487f…`), which is strong.

### Temporary / debug / test routes

One: `POST /api/automations/check-failed-payouts`, labelled "TEMPORARY test hook" in its own comment, added in commit `0c8d818` on 2026-08-17 (finding #11). No other debug or diagnostic routes exist. The three `server/scripts/*.mjs` files are command-line helpers, not routes.

### The Cash chatbot

`POST /api/chat` and `GET /api/chat/weekly-summary` are both behind `authMiddleware` (mounted at `server/src/index.js:56`). An unauthenticated request gets 401 before reaching the Anthropic API, so there is no billing or data leak from an anonymous caller. The remaining concern is what an *authenticated* caller (or injected content) can make Cash do (finding #8).

---

## 4. Section 3 — Session handling

**Type.** Server-side session store via `express-session` 1.19.0. The browser holds only a signed session ID cookie; the `authenticated` flag lives in the server's memory. Nothing is placed in `localStorage` or `sessionStorage` (grep of `client/src`: no hits).

**Store.** The default in-memory `MemoryStore`. No `store` option is passed. Sessions vanish on restart or redeploy (finding #13).

**Cookie options** (`server/src/index.js:39-49`):

| Option | Value | Note |
|---|---|---|
| `httpOnly` | `true` | JavaScript cannot read the cookie. Good. |
| `secure` | `process.env.NODE_ENV === 'production'` | HTTPS-only in production. Works because `trust proxy` is set. |
| `sameSite` | `'lax'` | Cookie is not sent on cross-site POST/PATCH; blocks most cross-site request forgery. |
| `maxAge` | `24 * 60 * 60 * 1000` | 24 hours. |
| `signed` | Always signed by express-session (HMAC with `secret`). | |
| `name` | Default `connect.sid` | Not customised. |
| `domain` | Not set (host-only) | Fine. |
| `path` | Default `/` | Fine. |
| `resave` | `false` | |
| `saveUninitialized` | `false` | No cookie is issued until login succeeds. Good. |
| `rolling` | Not set (default `false`) | See below. |

**Signing secret** (`server/src/index.js:40`), quoted exactly:

```js
secret: process.env.SESSION_SECRET || process.env.PORTAL_PASSWORD || 'fallback-secret',
```

Three-level fallback: a dedicated `SESSION_SECRET`, else the login password, else the literal string `'fallback-secret'`, which is public in the repository. `SESSION_SECRET` is **not** present in the local `.env`, so locally the password is the signing key. The Railway environment could not be inspected from the code. Because the session store is server-side, knowing the signing secret does not by itself let an attacker forge a logged-in session (they would also need a valid session ID), which is why this is Medium rather than Critical (finding #5).

**Lifetime.** 24 hours, effectively **absolute** from the browser's point of view: with `rolling: false` the cookie's expiry is set at login and not re-sent on each request. The server-side record is "touched" on each request, but the browser drops the cookie 24 hours after login regardless.

**Logout.** `req.session.destroy(...)` (`server/src/routes/auth.js:24`) removes the session from the server-side store. This is a real server-side invalidation, not just a client-side cookie clear. The cookie itself is not explicitly cleared, but it no longer maps to anything.

---

## 5. Section 4 — Secrets exposed to the browser

**Environment variables referenced in `client/`.** None. A grep of `client/src`, `client/index.html`, and `client/vite.config.js` for `import.meta.env`, `process.env`, and `VITE_` returned no hits. No `VITE_`-prefixed variables exist, so nothing is inlined into the bundle.

**Credential-string grep of `client/`.** Searched for `pat`, `key`, `secret`, `token`, `AIRTABLE`, `ANTHROPIC`, `CHECKBOOK`, `sk-ant`, `Bearer`. Every hit is one of:
- Prose in UI copy ("log in to Checkbook", "verify in Airtable"), code comments, or React `key` props.
- A hard-coded Airtable deep-link base, `https://airtable.com/appxDlniu6IPMVIVp/tbl7aH2mtkAGC9jk9`, at `client/src/components/FundraiserDetailModal.jsx:13`. Base and table IDs are identifiers, not credentials; they grant no access without a token.

No hit looks like a real credential. The built bundle in `client/dist` was also grepped for `sk-ant-`, Airtable PAT patterns, and the env-var names: no hits.

**Third-party calls.** The client makes `fetch` calls only to its own `/api/...` paths (`client/src/api/client.js:4,27`; plus two direct `fetch('/api/reports/...')` calls in components). Its only external URLs are hyperlinks (Airtable, frmgr.com, a Google Sheets template, MoneyDolly) and one image URL inside an HTML email preview. All Airtable, Anthropic, Checkbook, Gmail, Google Drive calls originate in `server/`:

| Service | Server file(s) |
|---|---|
| Airtable | `server/src/services/airtable.js`; one direct batch PATCH in `server/src/routes/echeck.js:357` |
| Anthropic | `server/src/routes/chat.js:935`, `server/src/services/mdPayoutExtractor.js:86` |
| Checkbook | `server/src/routes/echeck.js:66-67` |
| Gmail (OAuth via googleapis) | `server/src/services/gmail.js` |
| Google Drive | `server/src/services/google-drive.js` |
| Resend | No longer used in code (removed 2026-05-06, commit `2f0c88e`); a `RESEND_API_KEY` line still sits in the local `.env` and can be deleted. |

**Secret found outside the app, on disk.** `.claude/settings.local.json` (Claude Code permission cache, dated 2026-04-02) contains, inside saved `curl` commands:
- The Airtable personal access token `patH…` (lines 7 and 8) — **identical** to the current `AIRTABLE_API_TOKEN` in `.env`.
- The portal password `smas…` (lines 5 and 9) — **identical** to the current `PORTAL_PASSWORD` in `.env`.

This file is not tracked in git. It is ignored only by a **machine-wide** rule (`~/.config/git/ignore`), not by the project's `.gitignore`. See finding #2.

---

## 6. Section 5 — Git history

**`.gitignore` contents** (entire file):

```
.env
node_modules
client/dist
.DS_Store
```

- `.env` — listed. ✅
- `.env.*` — **not listed**. No such files exist today.
- `google-credentials.json` — **not listed**. No such file exists today; Gmail and Drive use OAuth refresh tokens from environment variables instead.
- `.claude/` — not listed (covered only by the machine-wide ignore).

**Were secret files ever committed?**

```
git log --all --full-history --oneline -- .env .env.local .env.production .env.development google-credentials.json server/.env client/.env
```
Result: **no commits**. `git ls-files` also shows no tracked file matching `.env`, `credential`, `.pem`, or `.key`.

**Did any commit introduce a literal secret value?** Ran `git log --all -S"<term>"` for `AIRTABLE_API_TOKEN`, `ANTHROPIC_API_KEY`, `CHECKBOOK`, `PORTAL_PASSWORD`, `SESSION_SECRET`, `MD_PAYOUT_WEBHOOK_SECRET`, `RESEND_API_KEY`, `GMAIL_APP_PASSWORD`, plus a regex search of the full history (`git log --all -p`) for Airtable PAT shapes, `sk-ant-`, Google client-secret shapes, and `NAME=value` assignments.

Every hit is a code or documentation reference to the **variable name** (`process.env.X`, or the env-var list in `docs/office-ops-source.md`, commit `00ebb20`, 2026-08-17). **No commit ever introduced a literal secret value.** The `pat…` token found in `.claude/settings.local.json` does not appear anywhere in history. Nothing needs rewriting.

Commits that reference the variable names (for completeness): `1a718e2` 2026-03-14, `d227719` 2026-03-15, `c40b6f9` 2026-03-15, `4043262` 2026-03-15, `b6f6364` 2026-03-15, `0630ffb` 2026-04-02, `2e3e7b9` 2026-04-10, `2f0c88e` 2026-05-06, `8ef94df` 2026-05-07, `46f894f` 2026-05-07, `e73f1dd` 2026-05-25, `dd819ae` 2026-05-25, `6876d02` 2026-07-15, `00ebb20` 2026-08-17.

---

## 7. Section 6 — Transport and headers

- **`helmet`:** not installed, not used. No security headers (CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy) are set.
- **HTTPS redirect / HSTS:** none in the app. Railway terminates TLS at its edge, so traffic is encrypted in transit, but the app never tells browsers to insist on HTTPS.
- **`X-Powered-By`:** not disabled; Express advertises itself.
- **CORS** (`server/src/index.js:28-33`), exact configuration:

  ```js
  if (process.env.NODE_ENV !== 'production') {
    app.use(cors({
      origin: 'http://localhost:5173',
      credentials: true,
    }));
  }
  ```
  In development, `origin` is the specific Vite dev server address with credentials allowed. In production there is **no CORS middleware at all**, which is correct because the API and the front-end are served from the same origin. No `*` or `true` anywhere.
- **`trust proxy`:** `app.set('trust proxy', 1)` at `server/src/index.js:38`. Set correctly for Railway; `secure` cookies and any future IP-based rate limiting will see the real client address.
- **Error responses in production:** there is no custom global error handler. Express's built-in handler in production mode returns a plain "Internal Server Error" page without a stack trace. Inside `try/catch` blocks, 18 routes return `err.message` verbatim (e.g. `server/src/routes/echeck.js:110`, `server/src/routes/automations.js:153`); that is the outside service's error text, not a stack trace (finding #12). `chat.js`, `tasks.js`, `payouts.js`, and `auth.js` return fixed messages.
- **Body parsing:** `express.json({ limit: '15mb' })` is global (`server/src/index.js:37`), so the 15 MB limit also applies to the unauthenticated login route (finding #9). File uploads use `multer` with in-memory storage and a 5 MB cap (`server/src/routes/fundraisers.js:28-31`), all behind auth.

---

## 8. Section 7 — Dependencies

`npm audit --omit=dev`, run 2026-09-12:

| Location | Critical | High | Moderate | Low | Total |
|---|---|---|---|---|---|
| root (`package.json`) | 0 | 0 | 1 | 0 | 1 |
| `server/` | 0 | 3 | 2 | 2 | 7 |
| `client/` | 0 | 2 | 0 | 0 | 2 |

High findings that touch authentication, sessions, or request parsing:

- **`multer` 2.1.1 (server)** — request parsing on the four upload routes. Five advisories: denial of service via nested/crafted/oversized field names, incomplete cleanup of aborted uploads, and a file-size-limit bypass via an async `fileFilter` race. The app sets no `fileFilter`, so the bypass does not apply; the DoS ones do, but only to logged-in callers. Fix available (`npm audit fix`).
- **`path-to-regexp` < 0.1.13 (server, via `express` 4.22.1)** — URL routing. Regular-expression denial of service when a route has multiple parameters in one segment. This app's routes have one parameter per segment, so it is unlikely to be exploitable here, but it sits in front of every route including unauthenticated ones. Fix available.
- **`nodemailer` 8.0.7 (server)** — only `MailComposer` is used, to build the MIME message that Gmail sends. Eight advisories, including CRLF header injection and address-parser DoS. Inputs come from Airtable data and logged-in users, so exposure is limited. Fix requires a major upgrade to 10.0.9.
- **`react-router` / `react-router-dom` 7.13.1 (client)** — twelve advisories, most about server-side rendering, RSC, and single-fetch features this app does not use (it is a plain browser-side SPA). Two open-redirect advisories in `<Link>` / `useNavigate` are the only ones that plausibly apply, and the app only navigates to fixed internal paths. Fix available.

No advisory affects `express-session` 1.19.0 or `cors` 2.8.6.

---

## 9. What's already done right

- **Every data route is behind the session gate.** The middleware is attached at each `app.use()` mount point, so nothing inside a router can slip past it. No debug route escapes.
- **The Cash chatbot is behind auth**, so anonymous callers cannot run up the Anthropic bill or touch Airtable through it.
- **The Pipedream webhook fails closed:** missing header → 401, missing server secret → 500, and the secret itself is 64 random hex characters. The guard is registered before both routes on that router.
- **Sessions are server-side** (`express-session`), the cookie is `httpOnly`, `secure` in production, `sameSite: 'lax'`, signed, and is only issued after a successful login (`saveUninitialized: false`).
- **Logout truly invalidates the session** on the server (`req.session.destroy`).
- **Cross-site request forgery is effectively blocked** by the combination of `sameSite: 'lax'`, JSON-only body parsing, and no CORS in production.
- **`trust proxy` is set**, so cookies and IP logic behave correctly behind Railway.
- **CORS is tight:** specific origin in development, none in production.
- **No secrets reach the browser.** No `VITE_` variables, no env references in `client/`, no credentials in the built bundle, and every third-party API call is made from `server/`.
- **`.env` was never committed** and no literal secret value has ever entered git history.
- **Uploads are capped** at 5 MB and held in memory only, behind auth.
- **Error handlers never return stack traces**, and the app never crashes on a failed background check (`checkFailedPayouts` errors are caught and logged).
