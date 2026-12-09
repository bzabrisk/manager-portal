// Practice run of the nightly e-check sender: reads real Airtable rows, works
// out each check, prints them. Sends NO money, writes NOTHING, sends no email.
// Usage: node scripts/daily-payouts-practice.mjs [YYYY-MM-DD]
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../.env') });
const { runDailyPayouts } = await import('../src/services/dailyPayoutSender.js');
const out = await runDailyPayouts({ dryRun: true, runDate: process.argv[2], sendSummary: false });
console.table((out.results || []).map(r => ({ row: r.payoutId, school: r.school, gross: r.gross, last: r.last, check: r.amount, result: r.outcome, detail: r.detail || '' })));
