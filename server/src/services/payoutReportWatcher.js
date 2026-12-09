// MoneyDolly payout-report watcher — the portal's replacement for the Pipedream
// "MD Payout Report → Airtable" workflow.
//
// Every 15 minutes it checks tahni@smashfundraising.com's inbox for MoneyDolly
// Payout Report emails that haven't been filed yet, reads the campaign number
// from the subject ("#279540") or file name, and hands the PDF to the portal's
// existing endpoint POST /api/automations/md-payout-report — the exact same path
// Pipedream used, so matching, extraction and report generation are unchanged.
//
// Each handled email gets the Gmail label "SMASH-Filed" so it's never processed
// twice. If no fundraiser matches, it emails admin@ so the report can be uploaded
// by hand (Pipedream used to fail silently here).
//
// Needs Railway variable GMAIL_WATCH_REFRESH_TOKEN (a gmail.modify token for
// tahni@ — create it at /api/google/gmail-watch/connect). Does nothing without it.

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const LABEL_NAME = 'SMASH-Filed';
const WAITING_LABEL = 'SMASH-Waiting-for-URL';
const QUERY = `from:no-reply@moneydolly.com has:attachment filename:PayoutReport newer_than:14d -label:${LABEL_NAME}`;
// MoneyDolly sends payout reports at 6:00 AM Pacific (7:00 AM before the
// November clock change). We check once a day at 7:30 AM Pacific. The search
// looks back 14 days, so anything missed (server restart, outage) is picked
// up on the next daily check.
const DAILY_CHECK_TIME = '07:30'; // Pacific, HH:MM
let lastCheckDate = null;

let cachedToken = null;
let tokenExpiresAt = 0;
let labelId = null;
let running = false;

export const GMAIL_WATCH_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

async function accessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60_000) return cachedToken;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GMAIL_WATCH_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (data.error) throw new Error(`Google OAuth error: ${data.error} — ${data.error_description || ''}`);
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + data.expires_in * 1000;
  return cachedToken;
}

async function gmail(path, opts = {}) {
  const res = await fetch(`${GMAIL}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`Gmail API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const labelIds = {};
async function getLabelId(name = LABEL_NAME) {
  if (labelIds[name]) return labelIds[name];
  const { labels = [] } = await gmail('/labels');
  const found = labels.find(l => l.name === name);
  if (found) return (labelIds[name] = found.id);
  const created = await gmail('/labels', { method: 'POST', body: JSON.stringify({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }) });
  return (labelIds[name] = created.id);
}
async function markFiled(messageId) {
  await gmail(`/messages/${messageId}/modify`, { method: 'POST', body: JSON.stringify({
    addLabelIds: [await getLabelId()], removeLabelIds: [await getLabelId(WAITING_LABEL)] }) });
}
function findPdfPart(part) {
  if (!part) return null;
  if (part.filename && /\.pdf$/i.test(part.filename) && part.body?.attachmentId) return part;
  for (const p of part.parts || []) { const hit = findPdfPart(p); if (hit) return hit; }
  return null;
}

// Report whose fundraiser has no MD Portal URL yet: alert once, keep retrying
// daily (for 14 days) so it files itself once someone enters the URL.
async function markWaiting(messageId) {
  await gmail(`/messages/${messageId}/modify`, { method: 'POST', body: JSON.stringify({ addLabelIds: [await getLabelId(WAITING_LABEL)] }) });
}

// One-time helper: put already-labeled reports (by campaign number) back in
// the retry queue without sending another alert.
export async function requeueCampaigns(campaignIds = []) {
  const out = [];
  for (const cid of campaignIds) {
    const q = `from:no-reply@moneydolly.com has:attachment filename:PayoutReport newer_than:14d "${cid}"`;
    const list = await gmail(`/messages?q=${encodeURIComponent(q)}&maxResults=5`);
    for (const { id } of list.messages || []) {
      await gmail(`/messages/${id}/modify`, { method: 'POST', body: JSON.stringify({
        addLabelIds: [await getLabelId(WAITING_LABEL)], removeLabelIds: [await getLabelId()] }) });
      out.push({ cid, id });
    }
  }
  return out;
}

async function alertUnfiled({ subject, filename, campaignId, reason }) {
  try {
    const { sendEmail } = await import('./gmail.js');
    await sendEmail({
      to: ['admin@smashfundraising.com'],
      subject: `MoneyDolly payout report needs manual upload — #${campaignId || '?'}`,
      html: `<p>A MoneyDolly payout report arrived but the portal couldn't file it automatically.</p>
<ul><li>Email: ${subject}</li><li>File: ${filename}</li><li>Campaign #: ${campaignId || 'not found'}</li><li>Reason: ${reason}</li></ul>
<p>Usual fix: make sure the fundraiser's MD Portal URL is filled in, or open the fundraiser in the portal and use "Attach MD Payout Report".</p>`,
    });
  } catch (e) {
    console.error('[payoutReportWatcher] alert email failed:', e.message);
  }
}

// Hand the PDF to the portal's own filing endpoint. Railway containers don't
// always accept 127.0.0.1, so try IPv4 loopback, IPv6 loopback, then the
// public URL Railway provides.
async function postToFiler(payload) {
  const port = process.env.PORT || 3001;
  const bases = [`http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  if (process.env.RAILWAY_PUBLIC_DOMAIN) bases.push(`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`);
  let lastErr;
  for (const base of bases) {
    try {
      return await fetch(`${base}/api/automations/md-payout-report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-automation-secret': process.env.MD_PAYOUT_WEBHOOK_SECRET || '' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      lastErr = new Error(`filing request to ${base} failed: ${err.cause?.code || err.cause?.message || err.message}`);
      console.error('[payoutReportWatcher]', lastErr.message);
    }
  }
  throw lastErr;
}

export async function checkPayoutReportEmails() {
  if (!process.env.GMAIL_WATCH_REFRESH_TOKEN) return { skipped: 'no_token' };
  if (running) return { skipped: 'already_running' };
  running = true;
  const results = [];
  try {
    const list = await gmail(`/messages?q=${encodeURIComponent(QUERY)}&maxResults=20`);
    for (const { id } of list.messages || []) {
      try {
      const msg = await gmail(`/messages/${id}?format=full`);
      const subject = (msg.payload?.headers || []).find(h => h.name.toLowerCase() === 'subject')?.value || '';
      const pdf = findPdfPart(msg.payload);
      if (!pdf) { results.push({ id, outcome: 'no_pdf' }); await markFiled(id); continue; }
      const filename = pdf.filename;
      const campaignId = (subject.match(/#(\d{3,})/) || filename.match(/(\d{4,})/) || [])[1] || null;
      if (!campaignId) {
        await alertUnfiled({ subject, filename, campaignId, reason: 'No campaign number in the subject or file name.' });
        await markFiled(id); results.push({ id, outcome: 'no_campaign_id' }); continue;
      }
      const att = await gmail(`/messages/${id}/attachments/${pdf.body.attachmentId}`);
      const fileBase64 = att.data.replace(/-/g, '+').replace(/_/g, '/');
      const res = await postToFiler({ campaignId, filename, fileBase64, skipIfAlreadyFiled: true });
      const text = await res.text();
      if (res.ok) {
        await markFiled(id); results.push({ id, campaignId, outcome: 'filed' });
      } else if (res.status === 404) {
        const waitingId = await getLabelId(WAITING_LABEL);
        if (!(msg.labelIds || []).includes(waitingId)) {
          await alertUnfiled({ subject, filename, campaignId, reason: 'No fundraiser has this campaign number yet (MD Portal URL missing or wrong). Once the URL is entered, the portal will file this report automatically at its next daily check (7:30 AM).' });
          await markWaiting(id);
        }
        results.push({ id, campaignId, outcome: 'waiting_for_url' });
      } else if (res.status === 409 || res.status === 422) {
        // Won't fix itself on retry — tell a human, and don't retry it every day.
        const reason = res.status === 404 ? 'No fundraiser has this campaign number (MD Portal URL missing or wrong).'
          : res.status === 409 ? 'More than one fundraiser has this campaign number.'
          : `The portal couldn't read the PDF: ${text.slice(0, 200)}`;
        await alertUnfiled({ subject, filename, campaignId, reason });
        await markFiled(id); results.push({ id, campaignId, outcome: `unfiled_${res.status}` });
      } else {
        // Server/transient error — leave unlabeled so the next run retries.
        results.push({ id, campaignId, outcome: `retry_later_${res.status}` });
      }
      } catch (err) {
        // Leave unlabeled so the next run retries this one.
        results.push({ id, outcome: 'retry_later', error: err.message });
      }
    }
    if (results.length) console.log('[payoutReportWatcher]', results.map(r => `${r.campaignId || r.id}=${r.outcome}`).join(', '));
    return { results };
  } catch (err) {
    console.error('[payoutReportWatcher] run failed:', err.message, err.cause?.code || '');
    return { error: `${err.message}${err.cause?.code ? ` (${err.cause.code})` : ''}` };
  } finally {
    running = false;
  }
}

export function startPayoutReportWatcher() {
  if (!process.env.GMAIL_WATCH_REFRESH_TOKEN) {
    console.log('[payoutReportWatcher] not started — GMAIL_WATCH_REFRESH_TOKEN is not set');
    return;
  }
  console.log(`[payoutReportWatcher] scheduled daily at ${DAILY_CHECK_TIME} Pacific`);
  setInterval(() => {
    const now = new Date();
    const date = now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const time = now.toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hour12: false });
    if (lastCheckDate === date || time < DAILY_CHECK_TIME) return;
    lastCheckDate = date;
    checkPayoutReportEmails().catch(err => console.error('[payoutReportWatcher] daily check failed:', err.message));
  }, 60 * 1000);
}
