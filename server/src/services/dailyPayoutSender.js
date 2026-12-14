// Nightly daily e-check sender — the portal's replacement for the Pipedream
// "daily e-check" workflow (Pipedream was taken offline after its Dec 2026 breach).
//
// What it does, once per night at 12:15 AM Pacific:
//   1. Finds daily_payouts rows created yesterday (Pacific) that are still
//      "awaiting_data" or "pending". (The 3 PM Airtable automation
//      "Create daily_payouts records" makes these rows.)
//   2. Reads each school's current gross from MoneyDolly's public campaign data
//      (mdGrossReader.js). If that read fails, a gross_sales_today value already
//      typed on the row is used instead.
//   3. payout = gross today − gross_sales_last_payout (both on the row).
//      $0 or less → marked "no_sales". Anything that looks wrong is HELD (see
//      holdReason) and never sent.
//   4. Sends a Checkbook digital check, then marks the row "sent" with the
//      check number. On a Checkbook error the row is marked "failed", which
//      also triggers the existing failed-payout alert email (payoutHealth.js).
//   5. Emails Tahni a summary of the run.
//
// Safety:
//   - DAILY_PAYOUTS_MODE controls everything: "off" (default — nothing runs on
//     its own), "dry_run" (works out every check and emails the list, sends no
//     money and writes nothing), "live" (sends).
//   - The Checkbook Idempotency-Key is the payout row's record ID — the same
//     key Pipedream used — so a row can never be paid twice, even if the job
//     re-runs or Pipedream comes back and tries the same row.
//   - A row whose status is anything other than awaiting_data/pending is never
//     touched.
//   - IMPORTANT: Pipedream's daily workflow must be OFF before this is set to
//     "live", or both could run on the same night.

import { DAILY_PAYOUT_FIELDS as F, airtableFetch, airtableGet, airtableUpdate } from './airtable.js';
import { readCampaignGross } from './mdGrossReader.js';

const SUMMARY_RECIPIENTS = ['admin@smashfundraising.com'];
const DUE_STATUSES = ['awaiting_data', 'pending'];
// Above this, a single daily check is held for a human to approve. First-day
// checks can legitimately be large (Olympia's first was $6,506), so this is a
// backstop against bad data, not a normal limit.
const MAX_AUTO_AMOUNT = Number(process.env.DAILY_PAYOUT_MAX_AMOUNT || 10000);

export function getMode() {
  const m = (process.env.DAILY_PAYOUTS_MODE || 'off').toLowerCase();
  return ['off', 'dry_run', 'live'].includes(m) ? m : 'off';
}

function checkbookBaseUrl() {
  return process.env.CHECKBOOK_ENV === 'sandbox' ? 'https://sandbox.checkbook.io/v3' : 'https://checkbook.io/v3';
}

const pacificDate = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const first = (v) => (Array.isArray(v) ? (v[0] ?? '') : (v ?? ''));
const money = (n) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const round2 = (n) => Math.round(Number(n) * 100) / 100;

// True when a YYYY-MM-DD date falls on a Saturday or Sunday.
function isWeekendDate(dateStr) {
  const day = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function yesterdayPacific() {
  const nowPac = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  nowPac.setDate(nowPac.getDate() - 1);
  return `${nowPac.getFullYear()}-${String(nowPac.getMonth() + 1).padStart(2, '0')}-${String(nowPac.getDate()).padStart(2, '0')}`;
}

// Rows due on a given Pacific run date (YYYY-MM-DD).
async function fetchDueRows(runDate) {
  const start = new Date(`${runDate}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 2);
  const startStr = start.toISOString().slice(0, 10);
  const records = await airtableFetch('daily_payouts', {
    filterByFormula: `IS_AFTER({${F.run_date}}, DATETIME_PARSE('${startStr}'))`,
  });
  return records.filter(r => pacificDate(r.fields[F.run_date]) === runDate
    && DUE_STATUSES.includes(r.fields[F.status] || ''));
}

// Reasons a computed check must NOT go out automatically. Returns null when OK.
function holdReason({ gross, last, amount, payeeStatus, email, campaignId, allowLarge }) {
  if (!email) return 'No accounting-contact email on this payout.';
  // Most contacts have a blank status (Pipedream never checked it), so only an
  // explicit bad status blocks payment.
  if (/Suspended|Archived|Unverified/i.test(String(payeeStatus))) return `Accounting contact status is "${payeeStatus}" — not payable.`;
  if (!campaignId) return 'Fundraiser has no MoneyDolly campaign ID (MD Portal URL missing).';
  if (!(gross > 0)) return 'Gross sales came back as $0 or missing.';
  if (last > gross + 0.01) return `Gross sales (${money(gross)}) is LOWER than the last paid total (${money(last)}) — possible refund or bad read.`;
  if (amount > MAX_AUTO_AMOUNT && !allowLarge) return `Amount ${money(amount)} is over the ${money(MAX_AUTO_AMOUNT)} automatic limit.`;
  return null;
}

async function sendCheckbookCheck({ recordId, name, email, amount, memo }) {
  const res = await fetch(`${checkbookBaseUrl()}/check/digital`, {
    method: 'POST',
    headers: {
      Authorization: `${process.env.CHECKBOOK_API_KEY}:${process.env.CHECKBOOK_API_SECRET}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': recordId,
    },
    body: JSON.stringify({ name, recipient: email, amount, description: memo }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || body.error || `Checkbook HTTP ${res.status}`);
  return body;
}

// Process one payout row. Returns a plain result object for the summary.
export async function processRow(record, { dryRun, allowLarge = false, allowedStatuses = DUE_STATUSES }) {
  const f = record.fields;
  const r = {
    id: record.id,
    payoutId: f[F.payout_id] || record.id,
    school: `${first(f[F.organization])} — ${first(f[F.team])}`,
    name: first(f[F.organization]),
    email: first(f[F.accounting_email]),
    memo: f[F.memo] || '',
    campaignId: f[F.md_fundraiser_id] || null,
    last: Number(f[F.gross_sales_last_payout] || 0),
  };
  const payeeStatus = first(f[F.payee_status])?.name || first(f[F.payee_status]) || '';

  // 1. Gross: read MoneyDolly fresh. If that fails, fall back to a value someone
  //    already typed on the row (e.g. during an outage). Never use a lower
  //    number than what's on the row.
  const onRow = Number(f[F.gross_sales_today]) || 0;
  let gross;
  let grossSource;
  const read = await readCampaignGross(r.campaignId);
  if (read.ok) {
    gross = Math.max(read.gross, onRow);
    grossSource = read.gross >= onRow ? 'MoneyDolly' : 'row value (higher than MoneyDolly)';
  } else if (onRow > 0) {
    gross = onRow;
    grossSource = `row value (MoneyDolly read failed: ${read.reason})`;
  } else {
    return { ...r, outcome: 'no_data', detail: `Could not get gross: ${read.reason}. Row left as ${f[F.status]}.` };
  }
  r.gross = gross;
  r.amount = round2(gross - r.last);

  // 2. $0 day.
  if (r.amount <= 0 && gross >= r.last - 0.01) {
    if (!dryRun) {
      await airtableUpdate('daily_payouts', r.id, {
        [F.gross_sales_today]: gross,
        [F.status]: 'no_sales',
        [F.notes]: `Portal nightly sender: no new sales (gross ${money(gross)}, ${grossSource}).`,
      });
    }
    return { ...r, outcome: 'no_sales' };
  }

  // 3. Safety holds.
  const hold = holdReason({ gross, last: r.last, amount: r.amount, payeeStatus, email: r.email, campaignId: r.campaignId, allowLarge });
  if (hold) {
    if (!dryRun) {
      await airtableUpdate('daily_payouts', r.id, {
        [F.gross_sales_today]: gross,
        [F.status]: 'failed',
        [F.error_message]: `HELD — NOT SENT. ${hold} Review, then send by hand or fix the data.`,
      });
    }
    return { ...r, outcome: 'held', detail: hold };
  }

  if (dryRun) return { ...r, outcome: 'would_send', detail: `gross from ${grossSource}` };

  // 4. Re-read the row right before paying — if anything changed it (Pipedream,
  //    a person, another run), skip it.
  const fresh = await airtableGet('daily_payouts', r.id);
  if (!allowedStatuses.includes(fresh.fields[F.status] || '')) {
    return { ...r, outcome: 'skipped', detail: `Status changed to ${fresh.fields[F.status]} before sending.` };
  }
  // Save the gross first so the row's payout_amount formula matches what we send.
  await airtableUpdate('daily_payouts', r.id, { [F.gross_sales_today]: gross, [F.status]: 'pending' });

  try {
    const data = await sendCheckbookCheck({ recordId: r.id, name: r.name, email: r.email, amount: r.amount, memo: r.memo });
    await airtableUpdate('daily_payouts', r.id, {
      [F.status]: 'sent',
      [F.reference_number]: String(data.id || ''),
      [F.check_number]: data.number ? Number(data.number) : null,
      [F.idempotency_key]: r.id,
      [F.sent_at]: new Date().toISOString(),
      [F.error_message]: '',
    });
    return { ...r, outcome: 'sent', checkNumber: data.number };
  } catch (err) {
    // Checkbook is the authority on whether money moved; "failed" here means
    // Checkbook did not confirm it. The alert email tells a human to check.
    await airtableUpdate('daily_payouts', r.id, {
      [F.status]: 'failed',
      [F.idempotency_key]: r.id,
      [F.error_message]: `Checkbook error: ${err.message}`,
    }).catch(e => console.error('[dailyPayouts] could not record failure:', e.message));
    return { ...r, outcome: 'failed', detail: err.message };
  }
}

let running = false;

// Run the whole batch. runDate defaults to yesterday (Pacific).
export async function runDailyPayouts({ dryRun, runDate = yesterdayPacific(), sendSummary = true } = {}) {
  if (running) return { skipped: 'already_running' };
  running = true;
  try {
    const rows = await fetchDueRows(runDate);
    const results = [];
    for (const row of rows) {
      try {
        results.push(await processRow(row, { dryRun }));
      } catch (err) {
        results.push({ id: row.id, payoutId: row.fields[F.payout_id], school: first(row.fields[F.organization]), outcome: 'error', detail: err.message });
      }
    }
    // Payout rows are only created Mon–Fri (Airtable view filter "is_weekday?"),
    // so the runs for a Saturday or Sunday run date never have rows. Don't email
    // on those nights — a "$0.00" summary looked like a failed run.
    const quietNight = results.length === 0 && isWeekendDate(runDate);
    if (sendSummary && !quietNight) await emailSummary({ results, runDate, dryRun }).catch(e => console.error('[dailyPayouts] summary email failed:', e.message));
    if (quietNight) console.log(`[dailyPayouts] ${runDate} is a weekend date with no payout rows (expected) — no summary email sent.`);
    console.log(`[dailyPayouts] ${dryRun ? 'DRY RUN' : 'LIVE'} ${runDate}: ${results.map(x => `${x.payoutId}=${x.outcome}`).join(', ') || 'no rows'}`);
    return { runDate, dryRun, results };
  } finally {
    running = false;
  }
}

async function emailSummary({ results, runDate, dryRun }) {
  // Imported here (not at the top) so the practice script can run without the Gmail packages installed.
  const { sendEmail } = await import('./gmail.js');
  const label = { sent: '✅ Sent', would_send: '🧪 Would send', no_sales: '— No new sales', held: '⚠️ HELD (not sent)', failed: '❌ Checkbook failed', no_data: '⚠️ No gross (not sent)', skipped: '↷ Skipped', error: '❌ Error' };
  const rows = results.map(x => `<tr><td>${x.payoutId}</td><td>${x.school}</td><td>${x.gross != null ? money(x.gross) : '—'}</td><td>${money(x.last)}</td><td><b>${x.amount != null ? money(x.amount) : '—'}</b></td><td>${label[x.outcome] || x.outcome}${x.checkNumber ? ` #${x.checkNumber}` : ''}${x.detail ? `<br/><small>${x.detail}</small>` : ''}</td></tr>`).join('');
  const total = results.filter(x => ['sent', 'would_send'].includes(x.outcome)).reduce((s, x) => s + x.amount, 0);
  const problems = results.filter(x => ['held', 'failed', 'no_data', 'error'].includes(x.outcome)).length;
  const prefix = dryRun ? '🧪 PRACTICE RUN — ' : '';

  // Weekday night with no payout rows at all: say so plainly instead of "$0.00".
  if (results.length === 0) {
    await sendEmail({
      to: SUMMARY_RECIPIENTS,
      subject: `${prefix}No daily e-checks for ${runDate} — nothing was scheduled`,
      html: `<p>The nightly e-check run worked normally. There were <b>no payout rows for ${runDate}</b>, so no checks were sent.</p>
<p>This is expected when no WA State ASB MoneyDolly fundraiser is running. If one <i>is</i> running right now, its payout row was not created at 3 PM (Airtable automation "Create daily_payouts records") — let Tahni know.</p>`,
    });
    return;
  }

  // Rows existed but nothing needed paying and nothing went wrong.
  const headline = total === 0 && !problems ? 'no new sales, no checks sent' : money(total);
  await sendEmail({
    to: SUMMARY_RECIPIENTS,
    subject: `${prefix}Daily e-checks for ${runDate}: ${headline}${problems ? ` · ${problems} need attention` : ''}`,
    html: `<p>${dryRun ? '<b>Practice run — no money was sent and nothing in Airtable was changed.</b> This is what the portal would have sent:' : 'Tonight\'s daily e-checks from the Manager Portal:'}</p>
<table border="1" cellpadding="5" cellspacing="0" style="border-collapse:collapse;font-family:Arial;font-size:13px">
<tr style="background:#eee"><th>Row</th><th>School</th><th>Gross now</th><th>Last paid</th><th>Check</th><th>Result</th></tr>${rows}</table>
<p>Total: <b>${money(total)}</b></p>`,
  });
}

// Scheduler: check every minute; run once per Pacific date in the 12:15–12:59 AM window.
let lastRunDate = null;
export function startDailyPayoutScheduler() {
  const tick = () => {
    const mode = getMode();
    if (mode === 'off') return;
    const nowPac = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    const today = pacificDate(new Date());
    if (nowPac.getHours() !== 0 || nowPac.getMinutes() < 15) return;
    if (lastRunDate === today) return;
    lastRunDate = today;
    runDailyPayouts({ dryRun: mode !== 'live' }).catch(err => console.error('[dailyPayouts] run failed:', err.message));
  };
  setInterval(tick, 60 * 1000);
  console.log(`[dailyPayouts] scheduler started, mode=${getMode()}`);
}
