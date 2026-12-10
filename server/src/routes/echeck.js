import { Router } from 'express';
import { createHash } from 'crypto';
import {
  airtableGet,
  airtableFetch,
  airtableFetchByIds,
  airtableUpdate,
  airtableCreate,
  TABLES,
  TASK_FIELDS,
  FUNDRAISER_FIELDS,
  ACCOUNTING_CONTACT_FIELDS,
  CLIENT_BOOK_FIELDS,
  REP_FIELDS,
  FUNDRAISER_PAYOUT_FIELDS,
} from '../services/airtable.js';
import { sendEmail } from '../services/gmail.js';
import { generateRcrForFundraiser } from './reports.js';
import { isUpfrontCards, isNoRiskCards } from '../constants/products.js';
import { sendServerError, CheckbookError } from '../utils/httpError.js';

const router = Router();

// final_team_profit on an upfront fundraiser is informational only — the team keeps
// their own card sales and SMASH's only money movement is the invoice. Paying it out
// would send the school money it isn't owed, so both team-profit paths hard-reject.
const UPFRONT_TEAM_PROFIT_ERROR = 'Upfront purchase fundraisers have no team profit payout — the team keeps their own card sales. Send the invoice instead.';
// Same for Traditional No-Risk: the team holds all the card money and SMASH invoices
// them for everything except their profit, so there is never a team-profit check.
// The Airtable automation already skips the task; this is the second layer in case
// the payment flow is reached another way (old task, manual task, edited action_url).
const NO_RISK_TEAM_PROFIT_ERROR = 'Traditional No-Risk fundraisers have no team profit payout — the team already holds the card money. Send the invoice instead.';

// Returns the rejection message when this fundraiser's product has no team-profit
// payout, or null when a team-profit payment is allowed. Reads the live record so a
// tampered request body can't bypass it. Must run BEFORE any Checkbook call and
// BEFORE any Airtable write — Checkbook payments cannot be undone.
async function teamProfitBlockedReason(fundraiserId) {
  const record = await airtableGet('fundraisers', fundraiserId);
  const raw = record.fields[FUNDRAISER_FIELDS.product_primary_string];
  const productPrimaryString = Array.isArray(raw) ? raw[0] || '' : raw || '';
  if (isUpfrontCards(productPrimaryString)) return UPFRONT_TEAM_PROFIT_ERROR;
  if (isNoRiskCards(productPrimaryString)) return NO_RISK_TEAM_PROFIT_ERROR;
  return null;
}

const BULK_REP_CONFIG = {
  dravin: {
    name: 'Dravin McGaughy',
    email: 'dravin@smashfundraising.com',
    recordId: 'recdywD6yFFsan38u',
    airtableView: "Dravin's Quarterly Rep Commissions",
  },
  tahni: {
    name: 'Tahni McGaughy',
    email: 'tahni@smashfundraising.com',
    recordId: 'recLmSrcuiM8uwxb9',
    airtableView: "Tahni's Quarterly Rep Commissions",
  },
};

const KRISTA_SIGNATURE = `
<table cellpadding="0" cellspacing="0" border="0" style="margin-top: 20px; padding-top: 15px;">
  <tr>
    <td style="padding-right: 15px; vertical-align: middle;">
      <img src="https://images.squarespace-cdn.com/content/v1/654db8b24e5e08109904da97/6df12bb7-98af-47dc-93f7-34e6a25eeaf2/blacklogo_1%403x.png" alt="SMASH" width="80" style="display: block;" />
    </td>
    <td style="padding-left: 15px; vertical-align: middle; font-family: Arial, sans-serif;">
      <strong style="font-size: 14px; color: #333;">Krista McGaughy</strong> <span style="font-size: 14px; color: #333;">• <em>Business Manager</em></span><br/>
      <a href="mailto:krista@smashfundraising.com" style="font-size: 13px; color: #1a73e8; text-decoration: none;">krista@smashfundraising.com</a><br/>
      <span style="font-size: 12px; color: #777;">A Washington School Fundraising Partner</span>
    </td>
  </tr>
</table>`;

function getCheckbookBaseUrl() {
  return process.env.CHECKBOOK_ENV === 'sandbox'
    ? 'https://sandbox.checkbook.io/v3'
    : 'https://checkbook.io/v3';
}

// GET /api/echeck/bulk-preview/:repKey
// NOTE: Must come before /preview/:taskId so Express doesn't match "bulk-preview" as a taskId.
// GET /api/echeck/key-check — read-only check that the Checkbook API key in
// Railway works (asks Checkbook "who am I"; sends no money). Used after a key swap.
router.get('/key-check', async (req, res) => {
  try {
    const r = await fetch(`${getCheckbookBaseUrl()}/user`, {
      headers: { 'Authorization': `${process.env.CHECKBOOK_API_KEY}:${process.env.CHECKBOOK_API_SECRET}` },
    });
    const body = await r.json().catch(() => ({}));
    const keyPrefix = String(process.env.CHECKBOOK_API_KEY || '').slice(0, 4);
    if (!r.ok) return res.json({ ok: false, status: r.status, keyPrefix, error: body.error || body.message || 'rejected' });
    res.json({ ok: true, keyPrefix, account: body.name || body.business_name || body.email || 'ok' });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/bulk-preview/:repKey', async (req, res) => {
  try {
    const { repKey } = req.params;
    const config = BULK_REP_CONFIG[repKey];
    if (!config) {
      return res.status(400).json({ error: `Unknown rep key: ${repKey}` });
    }

    const records = await airtableFetch('fundraisers', { view: config.airtableView });

    const fundraisers = [];
    for (const r of records) {
      const f = r.fields;
      // Safety net — exclude already-paid
      if (f[FUNDRAISER_FIELDS.rep_paid]) continue;

      const attachments = f[FUNDRAISER_FIELDS.rep_commission_report] || [];
      const hasPdf = attachments.length > 0;

      fundraisers.push({
        id: r.id,
        organization: f[FUNDRAISER_FIELDS.organization] || '',
        team: f[FUNDRAISER_FIELDS.team] || '',
        endDate: f[FUNDRAISER_FIELDS.end_date] || null,
        commission: f[FUNDRAISER_FIELDS.rep_commission] || 0,
        statusRendered: f[FUNDRAISER_FIELDS.status_rendered] || '',
        hasPdf,
        pdfUrl: hasPdf ? attachments[0].url : null,
        pdfFilename: hasPdf ? attachments[0].filename : null,
      });
    }

    res.json({
      rep: { name: config.name, email: config.email },
      fundraisers,
    });
  } catch (err) {
    sendServerError(res, err, { context: 'Bulk e-check preview error', fallback: 'Failed to load bulk e-check preview' });
  }
});

// GET /api/echeck/preview/:taskId
router.get('/preview/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params;
    const taskRecord = await airtableGet('tasks', taskId);
    const taskFields = taskRecord.fields;

    const actionUrl = taskFields[TASK_FIELDS.action_url] || '';
    const type = actionUrl.replace('echeck:', '');

    if (type !== 'team_profit' && type !== 'rep_commission') {
      return res.status(400).json({ error: 'Unknown e-check type' });
    }

    const fundraiserIds = taskFields[TASK_FIELDS.fundraisers] || [];
    if (fundraiserIds.length === 0) {
      return res.status(400).json({ error: 'Task has no linked fundraiser' });
    }

    const fundraiserRecord = await airtableGet('fundraisers', fundraiserIds[0]);
    const fr = fundraiserRecord.fields;

    const organization = fr[FUNDRAISER_FIELDS.organization] || '';
    const team = fr[FUNDRAISER_FIELDS.team] || '';

    let amount, recipientName, recipientEmail, pdfAttachments, description;

    let endDate, grossSales, repName, productName, primaryContactName;
    let prefersPaperCheck, checkAddress, accountingContactId;

    if (type === 'team_profit') {
      amount = fr[FUNDRAISER_FIELDS.final_team_profit] || 0;
      description = `Team profit — ${organization} ${team}`;
      pdfAttachments = fr[FUNDRAISER_FIELDS.fundraiser_profit_report] || [];

      // Extra fields for team_profit email template
      const rawEndDate = fr[FUNDRAISER_FIELDS.end_date] || '';
      endDate = rawEndDate
        ? new Date(rawEndDate + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
        : '';
      grossSales = fr[FUNDRAISER_FIELDS.gross_sales_md] || 0;
      console.log(`[echeck preview] grossSales raw value for fundraiser ${fundraiserIds[0]}:`, fr[FUNDRAISER_FIELDS.gross_sales_md]);
      const productRaw = fr[FUNDRAISER_FIELDS.product_primary_string];
      productName = Array.isArray(productRaw) ? productRaw[0] || '' : productRaw || '';

      const accountingContactIds = fr[FUNDRAISER_FIELDS.accounting_contact] || [];
      const repIds = fr[FUNDRAISER_FIELDS.rep] || [];
      const primaryContactIds = fr[FUNDRAISER_FIELDS.primary_contact] || [];

      const [contacts, reps, primaryContacts] = await Promise.all([
        accountingContactIds.length > 0 ? airtableFetchByIds('accounting_contact', accountingContactIds) : [],
        repIds.length > 0 ? airtableFetchByIds('reps', repIds) : [],
        primaryContactIds.length > 0 ? airtableFetchByIds('client_book', primaryContactIds) : [],
      ]);

      const contact = contacts[0];
      recipientName = organization;
      recipientEmail = contact ? (contact.fields[ACCOUNTING_CONTACT_FIELDS.email] || '') : '';

      const rep = reps[0];
      repName = rep ? (rep.fields[REP_FIELDS.name] || '') : '';

      const pc = primaryContacts[0];
      primaryContactName = pc ? (pc.fields[CLIENT_BOOK_FIELDS.name] || '') : '';

      prefersPaperCheck = contact ? !!contact.fields[ACCOUNTING_CONTACT_FIELDS.prefers_paper_check] : false;
      checkAddress = contact ? {
        line1: contact.fields[ACCOUNTING_CONTACT_FIELDS.check_addr_line1] || '',
        line2: contact.fields[ACCOUNTING_CONTACT_FIELDS.check_addr_line2] || '',
        city: contact.fields[ACCOUNTING_CONTACT_FIELDS.check_addr_city] || '',
        state: contact.fields[ACCOUNTING_CONTACT_FIELDS.check_addr_state] || '',
        zip: contact.fields[ACCOUNTING_CONTACT_FIELDS.check_addr_zip] || '',
      } : { line1: '', line2: '', city: '', state: '', zip: '' };
      accountingContactId = accountingContactIds[0] || null;
    } else {
      // rep_commission
      amount = fr[FUNDRAISER_FIELDS.rep_commission] || 0;
      description = `Rep commission — ${organization} ${team}`;
      pdfAttachments = fr[FUNDRAISER_FIELDS.rep_commission_report] || [];

      const repIds = fr[FUNDRAISER_FIELDS.rep] || [];
      if (repIds.length > 0) {
        const reps = await airtableFetchByIds('reps', repIds);
        const rep = reps[0];
        recipientName = rep ? (rep.fields[REP_FIELDS.business_name] || '') : '';
        recipientEmail = rep ? (rep.fields[REP_FIELDS.email] || '') : '';
      } else {
        recipientName = '';
        recipientEmail = '';
      }
    }

    const hasPdf = pdfAttachments.length > 0;
    const pdfUrl = hasPdf ? pdfAttachments[0].url : null;
    const pdfFilename = hasPdf ? pdfAttachments[0].filename : null;

    const previewData = {
      type,
      recipientName,
      recipientEmail,
      amount,
      description,
      pdfUrl,
      pdfFilename,
      hasPdf,
      fundraiserId: fundraiserIds[0],
      taskId,
      organization,
      team,
    };

    if (type === 'team_profit') {
      previewData.endDate = endDate;
      previewData.grossSales = grossSales;
      previewData.repName = repName;
      previewData.productName = productName;
      previewData.primaryContactName = primaryContactName;
      previewData.prefersPaperCheck = prefersPaperCheck;
      previewData.checkAddress = checkAddress;
      previewData.accountingContactId = accountingContactId;
    }

    res.json(previewData);
  } catch (err) {
    sendServerError(res, err, { context: 'E-check preview error', fallback: 'Failed to generate e-check preview' });
  }
});

// POST /api/echeck/bulk-send
// NOTE: Must come before /send so Express route ordering works correctly alongside the bulk-preview pair.
router.post('/bulk-send', async (req, res) => {
  try {
    const { repKey, fundraiserIds, totalAmount, description } = req.body;

    const config = BULK_REP_CONFIG[repKey];
    if (!config) {
      return res.status(400).json({ error: `Unknown rep key: ${repKey}` });
    }
    if (!Array.isArray(fundraiserIds) || fundraiserIds.length === 0) {
      return res.status(400).json({ error: 'fundraiserIds must be a non-empty array' });
    }
    if (!totalAmount || totalAmount <= 0) {
      return res.status(400).json({ error: 'totalAmount must be greater than 0' });
    }
    if (!description) {
      return res.status(400).json({ error: 'description is required' });
    }

    // Re-fetch fundraisers to validate amount and re-check paid status
    const fundraiserRecords = await airtableFetchByIds('fundraisers', fundraiserIds);
    if (fundraiserRecords.length !== fundraiserIds.length) {
      return res.status(400).json({ error: 'Some fundraiser IDs were not found' });
    }

    // The preview excludes rep_paid fundraisers, but state can change between preview
    // and send (or a retry after a partial success). Never send money for a fundraiser
    // that is already marked paid.
    const alreadyPaid = fundraiserRecords.filter(r => r.fields[FUNDRAISER_FIELDS.rep_paid]);
    if (alreadyPaid.length > 0) {
      const names = alreadyPaid
        .map(r => `${r.fields[FUNDRAISER_FIELDS.organization] || ''} — ${r.fields[FUNDRAISER_FIELDS.team] || ''}`.trim())
        .join(', ');
      return res.status(400).json({
        error: `One or more of these fundraisers is already marked as paid: ${names}. Refresh and try again — do not resend.`,
      });
    }

    const computedTotal = fundraiserRecords.reduce(
      (sum, r) => sum + (r.fields[FUNDRAISER_FIELDS.rep_commission] || 0),
      0
    );
    if (Math.abs(computedTotal - totalAmount) > 0.01) {
      return res.status(400).json({
        error: `Amount mismatch: client sent $${totalAmount.toFixed(2)} but Airtable totals $${computedTotal.toFixed(2)}. Please refresh and try again.`,
      });
    }

    // The idempotency key MUST be deterministic: the same batch (rep + included
    // fundraisers + amount) must always produce the same key, so if a send fails
    // ambiguously (Checkbook processed it but the response was lost) a retry hits
    // Checkbook with the SAME key and cannot pay the rep twice. Do not "improve"
    // this with a timestamp or randomness — that is exactly what would reintroduce
    // the double-pay risk.
    const amountCents = Math.round(totalAmount * 100);
    const batchDigest = createHash('sha256')
      .update(`${repKey}|${[...fundraiserIds].sort().join(',')}|${amountCents}`)
      .digest('hex')
      .slice(0, 16);
    const idempotencyKey = `bulk-rep-${repKey}-${batchDigest}`;

    // Send the e-check via Checkbook.io
    const response = await fetch(`${getCheckbookBaseUrl()}/check/digital`, {
      method: 'POST',
      headers: {
        'Authorization': `${process.env.CHECKBOOK_API_KEY}:${process.env.CHECKBOOK_API_SECRET}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        name: config.name,
        recipient: config.email,
        amount: totalAmount,
        description: description,
      }),
    });

    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));
      try {
        await airtableCreate('fundraiser_payouts', {
          [FUNDRAISER_PAYOUT_FIELDS.fundraiser]: fundraiserIds,
          [FUNDRAISER_PAYOUT_FIELDS.payout_purpose]: 'Rep Commission',
          [FUNDRAISER_PAYOUT_FIELDS.status]: 'failed',
          [FUNDRAISER_PAYOUT_FIELDS.error_message]: errBody.message || errBody.error || `HTTP ${response.status}`,
          [FUNDRAISER_PAYOUT_FIELDS.idempotency_key]: idempotencyKey,
          [FUNDRAISER_PAYOUT_FIELDS.sent_at]: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
        });
      } catch (payoutErr) {
        console.error('Warning: Failed to record bulk failed send:', payoutErr.message);
      }
      throw new CheckbookError(errBody.message || errBody.error || `Checkbook API error: ${response.status}`, response.status);
    }

    const data = await response.json();

    // Record one fundraiser_payouts row linking all fundraisers
    try {
      await airtableCreate('fundraiser_payouts', {
        [FUNDRAISER_PAYOUT_FIELDS.fundraiser]: fundraiserIds,
        [FUNDRAISER_PAYOUT_FIELDS.payout_purpose]: 'Rep Commission',
        [FUNDRAISER_PAYOUT_FIELDS.status]: 'sent',
        [FUNDRAISER_PAYOUT_FIELDS.reference_number]: String(data.id),
        [FUNDRAISER_PAYOUT_FIELDS.check_number]: data.number || null,
        [FUNDRAISER_PAYOUT_FIELDS.sent_at]: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
        [FUNDRAISER_PAYOUT_FIELDS.idempotency_key]: idempotencyKey,
      });
    } catch (payoutErr) {
      console.error('Warning: Bulk e-check sent but failed to create fundraiser_payouts record:', payoutErr.message);
    }

    // Mark fundraisers as rep_paid (Airtable batch endpoint accepts up to 10 records at a time)
    const tableId = TABLES.fundraisers;
    const apiUrl = `https://api.airtable.com/v0/appxDlniu6IPMVIVp/${tableId}`;
    for (let i = 0; i < fundraiserIds.length; i += 10) {
      const batch = fundraiserIds.slice(i, i + 10);
      const updateRes = await fetch(apiUrl, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${process.env.AIRTABLE_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          records: batch.map(id => ({
            id,
            fields: { [FUNDRAISER_FIELDS.rep_paid]: true },
          })),
        }),
      });
      if (!updateRes.ok) {
        const errText = await updateRes.text();
        console.error(`Warning: Failed to mark batch as rep_paid: ${errText}`);
      }
    }

    res.json({
      success: true,
      checkId: data.id,
      checkNumber: data.number || null,
      amount: totalAmount,
      fundraiserCount: fundraiserIds.length,
    });
  } catch (err) {
    sendServerError(res, err, { context: 'Bulk e-check send error', fallback: 'Failed to send bulk e-check', passThroughCheckbook: true, extra: { success: false } });
  }
});

// POST /api/echeck/send
router.post('/send', async (req, res) => {
  try {
    const { taskId, fundraiserId, type, recipientName, recipientEmail, amount, description, pdfUrl, pdfFilename, organization, team } = req.body;

    if (!recipientEmail) {
      return res.status(400).json({ error: 'Recipient email is required' });
    }
    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Amount must be greater than 0' });
    }
    if (type === 'team_profit') {
      if (!fundraiserId) {
        return res.status(400).json({ error: 'fundraiserId is required for team profit e-checks' });
      }
      const blockedReason = await teamProfitBlockedReason(fundraiserId);
      if (blockedReason) {
        return res.status(400).json({ error: blockedReason });
      }
    }

    const idempotencyKey = `echeck-${taskId}`;

    const response = await fetch(`${getCheckbookBaseUrl()}/check/digital`, {
      method: 'POST',
      headers: {
        'Authorization': `${process.env.CHECKBOOK_API_KEY}:${process.env.CHECKBOOK_API_SECRET}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        name: recipientName,
        recipient: recipientEmail,
        amount: amount,
        description: description,
      }),
    });

    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));

      // Record the failed attempt in fundraiser_payouts
      try {
        await airtableCreate('fundraiser_payouts', {
          [FUNDRAISER_PAYOUT_FIELDS.fundraiser]: [fundraiserId],
          [FUNDRAISER_PAYOUT_FIELDS.payout_purpose]: type === 'team_profit' ? 'Team Profit' : 'Rep Commission',
          [FUNDRAISER_PAYOUT_FIELDS.status]: 'failed',
          [FUNDRAISER_PAYOUT_FIELDS.error_message]: errBody.message || errBody.error || `HTTP ${response.status}`,
          [FUNDRAISER_PAYOUT_FIELDS.idempotency_key]: idempotencyKey,
          [FUNDRAISER_PAYOUT_FIELDS.sent_at]: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
        });
      } catch (payoutErr) {
        console.error('Warning: Failed to create fundraiser_payouts record for failed send:', payoutErr.message);
      }

      throw new CheckbookError(errBody.message || errBody.error || `Checkbook API error: ${response.status}`, response.status);
    }

    const data = await response.json();

    // Mark task as Done (skip for team_profit — frontend marks done after step 2)
    if (type !== 'team_profit') {
      await airtableUpdate('tasks', taskId, {
        [TASK_FIELDS.status]: 'Done',
        [TASK_FIELDS.completed_at]: new Date().toISOString().split('T')[0],
      });
    }

    // Best-effort: update the fundraiser closeout checkbox so the Ended page reflects this payment
    const closeoutField = type === 'team_profit'
      ? FUNDRAISER_FIELDS.check_invoice_sent
      : (type === 'rep_commission' ? FUNDRAISER_FIELDS.rep_paid : null);
    if (fundraiserId && closeoutField) {
      try {
        await airtableUpdate('fundraisers', fundraiserId, { [closeoutField]: true });
      } catch (closeoutErr) {
        console.error('Warning: E-check sent successfully but failed to update fundraiser closeout checkbox:', closeoutErr.message);
        // Don't fail the whole request — the check was already sent successfully
      }
    }

    // Create fundraiser_payouts record to track this payment
    const payoutPurpose = type === 'team_profit' ? 'Team Profit' : 'Rep Commission';

    try {
      await airtableCreate('fundraiser_payouts', {
        [FUNDRAISER_PAYOUT_FIELDS.fundraiser]: [fundraiserId],
        [FUNDRAISER_PAYOUT_FIELDS.payout_purpose]: payoutPurpose,
        [FUNDRAISER_PAYOUT_FIELDS.status]: 'sent',
        [FUNDRAISER_PAYOUT_FIELDS.reference_number]: String(data.id),
        [FUNDRAISER_PAYOUT_FIELDS.check_number]: data.number || null,
        [FUNDRAISER_PAYOUT_FIELDS.sent_at]: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
        [FUNDRAISER_PAYOUT_FIELDS.idempotency_key]: idempotencyKey,
      });
    } catch (payoutErr) {
      console.error('Warning: E-check sent successfully but failed to create fundraiser_payouts record:', payoutErr.message);
      // Don't fail the whole request — the check was already sent successfully
    }

    // Best-effort companion email with PDF report (rep_commission only)
    // Team profit emails are sent manually from the frontend wizard step 2
    const result = { success: true, checkId: data.id };

    if (type === 'rep_commission' && pdfUrl && pdfFilename) {
      try {
        const pdfResponse = await fetch(pdfUrl);
        if (!pdfResponse.ok) {
          throw new Error(`Failed to download PDF: HTTP ${pdfResponse.status}`);
        }
        const pdfBuffer = Buffer.from(await pdfResponse.arrayBuffer());

        await sendEmail({
          to: recipientEmail,
          subject: `Your SMASH Fundraising Commission Report — ${organization} ${team}`,
          html: `Hi ${recipientName},<br><br>Your commission e-check for ${organization} ${team} has been sent via Checkbook.io. You'll receive a separate email from Checkbook with deposit instructions.<br><br>Your commission report is attached for your records.<br><br>Thank you,<br>Krista McGaughy<br>SMASH Fundraising` + KRISTA_SIGNATURE,
          attachments: [{ filename: pdfFilename, content: pdfBuffer }],
        });

        console.log(`Companion email with PDF sent to ${recipientEmail} for check ${data.id}`);
        result.emailSent = true;
      } catch (emailErr) {
        console.error(`Companion email failed for check ${data.id}:`, emailErr.message);
        result.emailSent = false;
        result.emailError = emailErr.message;
      }
    }

    res.json(result);
  } catch (err) {
    sendServerError(res, err, { context: 'E-check send error', fallback: 'Failed to send e-check', passThroughCheckbook: true, extra: { success: false } });
  }
});

// POST /api/echeck/send-physical
// Mails a real paper check via Checkbook.io (team_profit only). Digital stays the default;
// this is the opt-in paper-check path. Best-effort attaches the FPR PDF to the mailed check.
router.post('/send-physical', async (req, res) => {
  try {
    const {
      taskId, fundraiserId, type, payeeName, recipientAddress,
      amount, description, pdfUrl, pdfFilename,
      accountingContactId, saveAddress, prefersPaperCheck,
    } = req.body;

    if (type !== 'team_profit') {
      return res.status(400).json({ error: 'Paper checks are only supported for Team Profit payments' });
    }
    if (!fundraiserId) {
      return res.status(400).json({ error: 'fundraiserId is required for team profit checks' });
    }
    const blockedReason = await teamProfitBlockedReason(fundraiserId);
    if (blockedReason) {
      return res.status(400).json({ error: blockedReason });
    }
    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Amount must be greater than 0' });
    }
    if (!payeeName) {
      return res.status(400).json({ error: 'Payee name is required' });
    }
    const addr = recipientAddress || {};
    if (!addr.line1 || !addr.city || !addr.state || !addr.zip) {
      return res.status(400).json({ error: 'Mailing address requires Line 1, City, State, and ZIP' });
    }

    const idempotencyKey = `physical-echeck-${taskId}`;

    // Persist preference + address onto the accounting contact BEFORE sending,
    // so it sticks even if the send fails or the user tweaked the address inline.
    if (accountingContactId && (saveAddress || prefersPaperCheck !== undefined)) {
      try {
        await airtableUpdate('accounting_contact', accountingContactId, {
          [ACCOUNTING_CONTACT_FIELDS.prefers_paper_check]: !!prefersPaperCheck,
          [ACCOUNTING_CONTACT_FIELDS.check_addr_line1]: addr.line1 || '',
          [ACCOUNTING_CONTACT_FIELDS.check_addr_line2]: addr.line2 || '',
          [ACCOUNTING_CONTACT_FIELDS.check_addr_city]: addr.city || '',
          [ACCOUNTING_CONTACT_FIELDS.check_addr_state]: addr.state || '',
          [ACCOUNTING_CONTACT_FIELDS.check_addr_zip]: addr.zip || '',
        });
      } catch (saveErr) {
        console.error('Warning: failed to save paper-check preference/address to accounting contact:', saveErr.message);
      }
    }

    const recipient = {
      line_1: addr.line1,
      ...(addr.line2 ? { line_2: addr.line2 } : {}),
      city: addr.city,
      state: addr.state,
      zip: addr.zip,
    };
    const authHeader = `${process.env.CHECKBOOK_API_KEY}:${process.env.CHECKBOOK_API_SECRET}`;
    const physicalUrl = `${getCheckbookBaseUrl()}/check/physical`;

    // Download the FPR PDF for the on-check attachment (best-effort; 7 MB Checkbook limit)
    let pdfBuffer = null;
    if (pdfUrl) {
      try {
        const pdfResponse = await fetch(pdfUrl);
        if (!pdfResponse.ok) throw new Error(`Failed to download PDF: HTTP ${pdfResponse.status}`);
        const buf = Buffer.from(await pdfResponse.arrayBuffer());
        if (buf.length > 7 * 1024 * 1024) {
          console.warn(`FPR PDF is ${buf.length} bytes (> 7 MB Checkbook limit) — mailing check without attachment`);
        } else {
          pdfBuffer = buf;
        }
      } catch (pdfErr) {
        console.error('Warning: could not download FPR PDF for check attachment:', pdfErr.message);
      }
    }

    // Attempt multipart send with the FPR attached; never let attachment problems block the check.
    let response = null;
    let attachmentIncluded = false;

    if (pdfBuffer) {
      const buildForm = (recipientMode) => {
        const form = new FormData();
        form.append('name', payeeName);
        form.append('amount', String(amount));
        form.append('description', description || '');
        if (recipientMode === 'json') {
          form.append('recipient', JSON.stringify(recipient));
        } else {
          form.append('recipient[line_1]', recipient.line_1);
          if (recipient.line_2) form.append('recipient[line_2]', recipient.line_2);
          form.append('recipient[city]', recipient.city);
          form.append('recipient[state]', recipient.state);
          form.append('recipient[zip]', recipient.zip);
        }
        form.append('attachment', new Blob([pdfBuffer], { type: 'application/pdf' }), pdfFilename || 'report.pdf');
        return form;
      };

      for (const recipientMode of ['json', 'bracketed']) {
        try {
          const attempt = await fetch(physicalUrl, {
            method: 'POST',
            headers: {
              'Authorization': authHeader,
              'Idempotency-Key': idempotencyKey,
              // No Content-Type — fetch sets the multipart boundary from FormData
            },
            body: buildForm(recipientMode),
          });
          if (attempt.ok) {
            response = attempt;
            attachmentIncluded = true;
            break;
          }
          const errBody = await attempt.json().catch(() => ({}));
          console.warn(`Multipart physical check attempt (recipient as ${recipientMode}) failed: HTTP ${attempt.status}`, errBody.message || errBody.error || '');
          // Only retry with bracketed fields on a 4xx that looks recipient-related; otherwise fall through to JSON fallback
          if (!(attempt.status >= 400 && attempt.status < 500)) break;
        } catch (multipartErr) {
          console.warn(`Multipart physical check attempt (recipient as ${recipientMode}) errored:`, multipartErr.message);
          break;
        }
      }
    }

    // Fallback (or no attachment to begin with): plain JSON POST so the check still mails
    if (!response) {
      attachmentIncluded = false;
      response = await fetch(physicalUrl, {
        method: 'POST',
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          name: payeeName,
          recipient,
          amount,
          description,
        }),
      });
    }

    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));

      // Record the failed attempt in fundraiser_payouts
      try {
        await airtableCreate('fundraiser_payouts', {
          [FUNDRAISER_PAYOUT_FIELDS.fundraiser]: [fundraiserId],
          [FUNDRAISER_PAYOUT_FIELDS.payout_purpose]: 'Team Profit',
          [FUNDRAISER_PAYOUT_FIELDS.status]: 'failed',
          [FUNDRAISER_PAYOUT_FIELDS.error_message]: errBody.message || errBody.error || `HTTP ${response.status}`,
          [FUNDRAISER_PAYOUT_FIELDS.idempotency_key]: idempotencyKey,
          [FUNDRAISER_PAYOUT_FIELDS.sent_at]: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
        });
      } catch (payoutErr) {
        console.error('Warning: Failed to create fundraiser_payouts record for failed physical send:', payoutErr.message);
      }

      throw new CheckbookError(errBody.message || errBody.error || `Checkbook API error: ${response.status}`, response.status);
    }

    const data = await response.json();

    // NOTE: do not mark the task Done here — the frontend marks it Done after Step 2 (same as digital team_profit)

    // Best-effort: update the fundraiser closeout checkbox so the Ended page reflects this payment
    if (fundraiserId) {
      try {
        await airtableUpdate('fundraisers', fundraiserId, { [FUNDRAISER_FIELDS.check_invoice_sent]: true });
      } catch (closeoutErr) {
        console.error('Warning: Physical check sent but failed to update fundraiser closeout checkbox:', closeoutErr.message);
      }
    }

    // Create fundraiser_payouts record to track this payment
    const addressLines = [addr.line1, addr.line2, `${addr.city}, ${addr.state} ${addr.zip}`].filter(Boolean).join(', ');
    try {
      await airtableCreate('fundraiser_payouts', {
        [FUNDRAISER_PAYOUT_FIELDS.fundraiser]: [fundraiserId],
        [FUNDRAISER_PAYOUT_FIELDS.payout_purpose]: 'Team Profit',
        [FUNDRAISER_PAYOUT_FIELDS.status]: 'sent',
        [FUNDRAISER_PAYOUT_FIELDS.reference_number]: String(data.id),
        [FUNDRAISER_PAYOUT_FIELDS.check_number]: data.number || null,
        [FUNDRAISER_PAYOUT_FIELDS.sent_at]: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
        [FUNDRAISER_PAYOUT_FIELDS.idempotency_key]: idempotencyKey,
        [FUNDRAISER_PAYOUT_FIELDS.notes]: `Paper check (mailed) — ${addressLines}`,
      });
    } catch (payoutErr) {
      console.error('Warning: Physical check sent successfully but failed to create fundraiser_payouts record:', payoutErr.message);
      // Don't fail the whole request — the check was already mailed
    }

    res.json({
      success: true,
      checkId: data.id,
      checkNumber: data.number || null,
      status: data.status || 'MAILED',
      attachmentIncluded,
    });
  } catch (err) {
    sendServerError(res, err, { context: 'Physical check send error', fallback: 'Failed to send paper check', passThroughCheckbook: true, extra: { success: false } });
  }
});

// POST /api/echeck/send-report-email
router.post('/send-report-email', async (req, res) => {
  try {
    const { recipientEmail, recipientName, subject, htmlBody, pdfUrl, pdfFilename } = req.body;

    if (!recipientEmail || !subject || !htmlBody) {
      return res.status(400).json({ error: 'Missing required fields: recipientEmail, subject, htmlBody' });
    }

    const fullHtml = htmlBody + KRISTA_SIGNATURE;

    const attachments = [];
    if (pdfUrl) {
      try {
        const fileResponse = await fetch(pdfUrl);
        if (fileResponse.ok) {
          const buffer = Buffer.from(await fileResponse.arrayBuffer());
          attachments.push({
            filename: pdfFilename || 'report.pdf',
            content: buffer,
          });
        } else {
          console.warn('Could not download PDF for report email:', fileResponse.status);
        }
      } catch (err) {
        console.warn('Error downloading PDF for report email attachment:', err.message);
      }
    }

    await sendEmail({
      to: recipientEmail,
      subject,
      html: fullHtml,
      attachments: attachments.length > 0 ? attachments : undefined,
    });

    console.log(`Report email sent to ${recipientEmail}`);
    res.json({ success: true });
  } catch (err) {
    sendServerError(res, err, { context: 'Report email send error', fallback: 'Failed to send report email', extra: { success: false } });
  }
});

// POST /api/echeck/zero-commission
router.post('/zero-commission', async (req, res) => {
  try {
    const { taskId } = req.body;
    if (!taskId) {
      return res.status(400).json({ error: 'taskId is required' });
    }

    // Resolve the linked fundraiser the same way /preview/:taskId does
    const taskRecord = await airtableGet('tasks', taskId);
    const taskFields = taskRecord.fields;
    const fundraiserIds = taskFields[TASK_FIELDS.fundraisers] || [];
    if (fundraiserIds.length === 0) {
      return res.status(400).json({ error: 'Task has no linked fundraiser' });
    }
    const fundraiserId = fundraiserIds[0];

    // Read current rep_commission. Airtable's minimum-commission adjustment already
    // floors rep_commission at $0, so this flow never writes an adjustment itself —
    // it only sends the $0 report and closes out the task.
    const fundraiserRecord = await airtableGet('fundraisers', fundraiserId);
    const fr = fundraiserRecord.fields;
    const currentRepCommission = Number(fr[FUNDRAISER_FIELDS.rep_commission] || 0);
    const organization = fr[FUNDRAISER_FIELDS.organization] || '';
    const team = fr[FUNDRAISER_FIELDS.team] || '';

    if (currentRepCommission > 0.005) {
      return res.status(400).json({ error: 'Rep commission is positive — use the normal e-check flow' });
    }
    // Only allowed when rep_commission is exactly $0 (within float rounding).
    if (Math.abs(currentRepCommission) >= 0.005) {
      return res.status(400).json({ error: 'Rep commission is not $0 — check the fundraiser in Airtable before sending' });
    }

    // Regenerate the RCR so the PDF reflects the current numbers
    await generateRcrForFundraiser(fundraiserId);

    // Re-fetch to get the fresh rep_commission_report attachment
    const updatedRecord = await airtableGet('fundraisers', fundraiserId);
    const uf = updatedRecord.fields;
    const pdfAttachments = uf[FUNDRAISER_FIELDS.rep_commission_report] || [];

    // Resolve rep email and business name
    const repIds = fr[FUNDRAISER_FIELDS.rep] || [];
    let repEmail = '';
    let repBusinessName = '';
    if (repIds.length > 0) {
      const reps = await airtableFetchByIds('reps', repIds);
      const rep = reps[0];
      if (rep) {
        repEmail = rep.fields[REP_FIELDS.email] || '';
        repBusinessName = rep.fields[REP_FIELDS.business_name] || '';
      }
    }

    // Email the report to the rep
    if (repEmail && pdfAttachments.length > 0) {
      const pdfResponse = await fetch(pdfAttachments[0].url);
      if (!pdfResponse.ok) {
        throw new Error(`Failed to download PDF: HTTP ${pdfResponse.status}`);
      }
      const pdfBuffer = Buffer.from(await pdfResponse.arrayBuffer());

      await sendEmail({
        to: repEmail,
        subject: `Your SMASH Fundraising Commission Report — ${organization} ${team}`,
        html: `Hi ${repBusinessName},<br><br>Here's your commission report for ${organization} ${team}. This was a smaller fundraiser, so there's no commission payout this time — your report is attached for your records.<br><br>Thank you,<br>Krista McGaughy<br>SMASH Fundraising` + KRISTA_SIGNATURE,
        attachments: [{ filename: pdfAttachments[0].filename, content: pdfBuffer }],
      });

      console.log(`Zero-commission report email sent to ${repEmail} for ${organization} ${team}`);
    }

    // Mark rep_paid on the fundraiser
    await airtableUpdate('fundraisers', fundraiserId, {
      [FUNDRAISER_FIELDS.rep_paid]: true,
    });

    // Mark the task Done (same as /send does for rep_commission)
    await airtableUpdate('tasks', taskId, {
      [TASK_FIELDS.status]: 'Done',
      [TASK_FIELDS.completed_at]: new Date().toISOString().split('T')[0],
    });

    res.json({ success: true });
  } catch (err) {
    sendServerError(res, err, { context: 'Zero-commission error', fallback: 'Failed to process zero commission', extra: { success: false } });
  }
});

export default router;
