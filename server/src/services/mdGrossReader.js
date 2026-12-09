// Reads a MoneyDolly campaign's current gross ("Total raised").
//
// NOT CONNECTED YET. The old Pipedream workflow read this number using a saved
// MoneyDolly login. That method gets ported here once Pipedream is back and its
// code can be copied (or MoneyDolly provides an official way). Until then this
// returns ok:false, and the nightly sender only pays rows whose
// gross_sales_today was already filled in on the payout row.
//
// Contract: readCampaignGross(campaignId) → { ok: true, gross: Number } or
//                                        { ok: false, reason: String }
export async function readCampaignGross(campaignId) {
  if (!campaignId) return { ok: false, reason: 'no MoneyDolly campaign ID on this payout' };
  return { ok: false, reason: 'MoneyDolly reader not connected yet' };
}
