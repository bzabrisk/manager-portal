// Reads a MoneyDolly campaign's current gross ("Total raised") from MoneyDolly's
// PUBLIC campaign data — the same data the public donation page uses. No login,
// no cookie, nothing that expires.
//
//   GET https://api2.moneydolly.com/api2/fundraiser/<campaignId>
//   → data.fundraiser.groupGoalProgress  (in cents)
//
// Verified Dec 8, 2026: for 9 campaigns this matched, to the cent, both the
// "Total raised" shown in the MoneyDolly leader portal and the signed-in
// leader API's totalRaised.totalRaised.
//
// Contract: readCampaignGross(campaignId) → { ok: true, gross: Number }
//                                        or { ok: false, reason: String }
const BASE = 'https://api2.moneydolly.com/api2/fundraiser/';

async function fetchOnce(campaignId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(BASE + encodeURIComponent(campaignId), {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, reason: `MoneyDolly HTTP ${res.status}` };
    const body = await res.json();
    const cents = body?.data?.fundraiser?.groupGoalProgress;
    if (typeof cents !== 'number' || !Number.isFinite(cents) || cents < 0) {
      return { ok: false, reason: 'MoneyDolly response had no usable total (groupGoalProgress missing) — their data format may have changed' };
    }
    return { ok: true, gross: Math.round(cents) / 100 };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'MoneyDolly timed out' : `MoneyDolly request failed: ${err.message}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function readCampaignGross(campaignId) {
  if (!campaignId) return { ok: false, reason: 'no MoneyDolly campaign ID on this payout' };
  const first = await fetchOnce(campaignId);
  if (first.ok) return first;
  await new Promise(r => setTimeout(r, 3000));
  return fetchOnce(campaignId);
}
