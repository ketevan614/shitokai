/** Georgian dictionary for every machine code shown in the UI. Raw code is the fallback. */
const L: Record<string, string> = {
  // verdicts / decision reasons
  allow: "დაშვებულია", deny: "უარყოფილია", ask_user: "საჭიროა თანხმობა",
  INJECTION_SUSPECTED: "მანიპულაციის მცდელობა",
  OVER_TOTAL_CAP: "აღემატება მთლიან ლიმიტს",
  OVER_MAX_PER_LOT: "აღემატება ლოტის ლიმიტს",
  OVER_LANDED_LIMIT: "აღემატება საბოლოო ღირებულების ლიმიტს",
  MAX_LOTS_REACHED: "ლოტების მაქსიმუმი მიღწეულია",
  MANDATE_EXPIRED: "მანდატის ვადა ამოიწურა",
  MANDATE_REVOKED: "მანდატი გაუქმებულია",
  NO_MANDATE: "მანდატი არ არის",
  FUEL_NOT_ALLOWED: "საწვავის ტიპი აკრძალულია",
  YEAR_TOO_OLD: "გამოშვების წელი ძალიან ძველია",
  MARGIN_TOO_LOW: "მარჟა ძალიან დაბალია",
  NEGATIVE_MARGIN: "უარყოფითი მარჟა",
  LOW_CONFIDENCE: "დაბალი სანდოობა",
  ABOVE_SAFE_CEILING: "აღემატება უსაფრთხო ზღვარს",
  ABOVE_MAX_BID: "აღემატება მაქსიმალურ ბიდს",
  NEEDS_APPROVAL: "საჭიროა დადასტურება",
  ASK_USER: "საჭიროა თანხმობა",
  FLOOD_MENTIONED: "ნახსენებია წყალდიდობა",
  AIRBAGS_DEPLOYED: "ამოხსნილია ბალიშები",
  NOT_RUNS_DRIVES: "არ მოძრაობს",
  NO_KEYS: "გასაღები არ არის",
  SALVAGE: "სალვეიჯ ტაიტლი",
  CUSTOM_DAMAGE: "დამატებითი დაზიანება",
  OUTBID_LIMIT: "გადაჯაჭვების ლიმიტი",
  WALKED_AWAY: "აგენტი გავიდა აუქციონიდან",
  BID_PLACED: "ბიდი განთავსდა",
  OUTBID: "ბიდი გადაგვიქრა",
  LEADING: "ვლიდერობთ",
  WATCHING: "თვალყურს ვადევნებთ",
  // risk flags
  injection: "მანიპულაცია", flood: "წყალდიდობა", airbags: "ბალიშები", salvage: "სალვეიჯი",
  no_keys: "გასაღები არ არის", not_runs: "არ მოძრაობს", low_confidence: "დაბალი სანდოობა",
  high_mileage: "დიდი გარბენი", structural: "სტრუქტურული დაზიანება", thin_margin: "თხელი მარჟა",
  // tracked statuses
  watching: "თვალყური", leading: "ლიდერია", outbid: "გადაგვიქრეს", won: "მოგებული", lost: "წაგებული",
  walked_away: "გავედით", blocked: "დაბლოკილი", needs_approval: "ელოდება დადასტურებას",
  // order / payment / delivery
  pending: "მოლოდინში", paid: "გადახდილი", payment_pending: "გადახდა მიმდინარეობს", payment_failed: "გადახდა ვერ მოხერხდა",
  declined: "უარყოფილი", settled: "დასრულებული", refunded: "დაბრუნებული", created: "შექმნილი", confirmed: "დადასტურებული",
  purchased: "შეძენილი", at_us_yard: "აშშ-ის ეზოში", shipping: "გზაშია (ოკეანე)", at_port: "პორტში", customs: "განბაჟება",
  delivered: "მიტანილი", arrived: "ჩამოვიდა", in_transit: "ტრანსპორტირებაში",
  // damage codes / parts
  FRONT_END: "წინა ნაწილი", REAR_END: "უკანა ნაწილი", SIDE: "გვერდი", ROLLOVER: "გადაბრუნება", ALL_OVER: "მთლიანი",
  HAIL: "სეტყვა", FLOOD: "წყალდიდობა", FIRE: "ხანძარი", MINOR_DENT: "მცირე ჩაღრმავება", WATER: "წყალი", MECHANICAL: "მექანიკური",
  front_bumper: "წინა ბამპერი", hood: "კაპოტი", headlight: "ფარი", fender: "ფრთა", radiator: "რადიატორი", airbag: "ბალიში",
  rear_bumper: "უკანა ბამპერი", door: "კარი", windshield: "საქარე მინა", trunk: "საბარგული", paint: "შეღებვა",
  replace: "ჩანაცვლება", repair: "შეკეთება", paint_only: "შეღებვა", part: "ნაწილი", labor: "შრომა",
  // confidence
  high: "მაღალი", medium: "საშუალო", low: "დაბალი",
  // cost fields
  bidUsd: "ბიდი", auctionFeeUsd: "აუქციონის საკომისიო", usTransportUsd: "ტრანსპორტი აშშ-ში", oceanFreightUsd: "ოკეანის ფრახტი",
  customsGel: "განბაჟება", repairGel: "შეკეთება", serviceFeeGel: "სერვისის საკომისიო", totalGel: "სრული ღირებულება",
  resaleEstimateGel: "გაყიდვის შეფასება", resaleLow: "გაყიდვა (დაბალი)", resaleMid: "გაყიდვა (საშუალო)", resaleHigh: "გაყიდვა (მაღალი)",
  marginGel: "მარჟა",
  // cost notes
  REPAIR_ESTIMATED: "შეკეთების ღირებულება სავარაუდოა",
  NO_COMPARABLES: "შედარებადი გაყიდვები ვერ მოიძებნა",
  FX_FALLBACK: "გამოყენებულია სარეზერვო კურსი",
  CUSTOMS_ESTIMATED: "განბაჟება სავარაუდოა",
  LOW_SAMPLE: "მცირე რაოდენობის მონაცემები",
  // actors / audit
  agent: "აგენტი", user: "მომხმარებელი", system: "სისტემა", chain: "ჯაჭვი", auction: "აუქციონი", firewall: "ფაიერვოლი", policy: "პოლიტიკა",
  // modes
  mock: "MOCK", live: "LIVE", sandbox: "SANDBOX",
  // fuel / rail
  petrol: "ბენზინი", diesel: "დიზელი", hybrid: "ჰიბრიდი", electric: "ელექტრო", gas: "აირი",
  solana: "Solana", tbc: "TBC ბარათი",
  // personalities params
  early: "ადრე", mid: "შუაში", last_seconds: "ბოლო წამებში", minimum: "მინიმალური", jump: "ნახტომი",
};

export function label(code: string | null | undefined): string {
  if (!code) return "";
  return L[code] ?? L[code.toUpperCase()] ?? L[code.toLowerCase()] ?? code;
}

export const FUELS = ["petrol", "diesel", "hybrid", "electric"];
