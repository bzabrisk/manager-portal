// One-time Google connection for the payout-report watcher.
// Visit /api/google/gmail-watch/connect while logged in to the portal, sign in as
// tahni@smashfundraising.com, and the page shows a token to paste into the
// Railway variable GMAIL_WATCH_REFRESH_TOKEN.
import { Router } from 'express';
import { randomBytes } from 'crypto';
import { GMAIL_WATCH_SCOPE, checkPayoutReportEmails, requeueCampaigns } from '../services/payoutReportWatcher.js';

const router = Router();

function redirectUri(req) {
  return `${req.protocol}://${req.get('host')}/api/google/gmail-watch/callback`;
}

router.get('/gmail-watch/connect', (req, res) => {
  const state = randomBytes(16).toString('hex');
  req.session.googleConnectState = state;
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(req),
    response_type: 'code',
    scope: GMAIL_WATCH_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    login_hint: 'tahni@smashfundraising.com',
    state,
  }).toString();
  res.redirect(url.toString());
});

router.get('/gmail-watch/callback', async (req, res) => {
  const page = (body) => res.send(`<!doctype html><html><body style="font-family:Arial;max-width:640px;margin:40px auto;line-height:1.5">${body}</body></html>`);
  if (!req.query.state || req.query.state !== req.session.googleConnectState) {
    return page('<h2>That link expired</h2><p>Go back to the portal and start again.</p>');
  }
  req.session.googleConnectState = null;
  if (req.query.error) return page(`<h2>Google said no</h2><p>${String(req.query.error)}</p>`);
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: String(req.query.code || ''),
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(req),
      grant_type: 'authorization_code',
    }),
  });
  const data = await tokenRes.json();
  if (!data.refresh_token) {
    return page(`<h2>No token came back</h2><p>${data.error || ''} ${data.error_description || ''}</p><p>Try again from the start.</p>`);
  }
  page(`<h2>Connected ✅</h2>
<p><b>Last step:</b> in Railway → manager-portal → Variables, add a variable named <code>GMAIL_WATCH_REFRESH_TOKEN</code> with this value, then let it redeploy:</p>
<textarea readonly style="width:100%;height:90px;font-family:monospace" onclick="this.select()">${data.refresh_token}</textarea>
<p>Then close this page. Don't share this value — it lets the portal read and label the tahni@ inbox.</p>`);
});

// POST /api/google/gmail-watch/run-now — run the payout-report check right
// away (normally it runs once a day at 7:30 AM Pacific). Returns what it did.
router.post('/gmail-watch/run-now', async (req, res) => {
  if (Array.isArray(req.body?.requeue)) return res.json({ requeued: await requeueCampaigns(req.body.requeue) });
  const result = await checkPayoutReportEmails();
  res.json(result);
});

export default router;
