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
  RIVALS_FROM_HISTORY: "მეტოქეები ისტორიიდან", confidence_high: "მაღალი სანდოობა", confidence_medium: "საშუალო სანდოობა", confidence_low: "დაბალი სანდოობა",
  NO_MARGIN: "მარჟა არ რჩება", PRICE_ABOVE_CAP: "ფასი აღემატება ლიმიტს", CAPPED_BY_LANDED_LIMIT: "შეზღუდულია საბოლოო ღირებულების ლიმიტით",
  OVER_LANDED_COST: "აღემატება საბოლოო ღირებულების ლიმიტს", OVER_PER_LOT: "აღემატება ლოტის ლიმიტს", MANDATE_INACTIVE: "მანდატი აქტიური არ არის",
  TOO_MANY_OUTBIDS: "ძალიან ბევრი გადაჯაჭვება", USER_DECLINED: "მომხმარებელმა უარყო", USER_EXCLUDED: "მომხმარებელმა გამორიცხა", USER_STOPPED: "მომხმარებელმა შეაჩერა",
  WAITING_FOR_LAST_SECONDS: "ველოდებით ბოლო წამებს", WAITING_FOR_MID: "ველოდებით შუა ეტაპს", NEEDS_APPROVAL_LOW_CONFIDENCE: "დაბალი სანდოობა, საჭიროა დადასტურება",
  CARD_DECLINED: "ბარათი უარყოფილია", NEEDS_NEW_MANDATE: "საჭიროა ახალი მანდატი", LOT_CLOSED: "ლოტი დახურულია", RESALE_DATA_MISSING: "გაყიდვის მონაცემები არ არის",
  SHIPPING_RATE_MISSING: "გადაზიდვის ტარიფი არ არის", CUSTOMS_RULES_MISSING: "განბაჟების წესები არ არის", WORSE_THAN_DESCRIBED: "აღწერილზე უარესია",
  INVOICE_ABOVE_AUTHORIZATION: "ინვოისი აღემატება ავტორიზაციას", ANSWER_OUTBID: "გადაგვიქრეს",
  airbag_reset: "ბალიშის სისტემის გადატვირთვა", radiator_support: "რადიატორის საყრდენი", frame_pull: "ჩარჩოს გასწორება",
  PRICE_MISSING: "ფასი არ არის ბაზაში",
  // damage detail
  cosmetic: "კოსმეტიკური", moderate: "საშუალო", severe: "მძიმე", destroyed: "განადგურებული",
  photo: "ჩანს ფოტოზე", damage_code: "ლისტინგის დაზიანების კოდიდან", inferred_hidden: "ვარაუდობთ ფარულ დაზიანებას",
  paint_panel: "პანელის შეღებვა", body_straighten_light: "ძარის გასწორება (მსუბუქი)",
  mechanical_diag: "მექანიკური დიაგნოსტიკა", alignment: "გეომეტრიის რეგულირება",
  door_fl: "წინა მარცხენა კარი", door_fr: "წინა მარჯვენა კარი", door_rl: "უკანა მარცხენა კარი", door_rr: "უკანა მარჯვენა კარი",
  fender_l: "მარცხენა ფრთა", fender_r: "მარჯვენა ფრთა", quarter_panel_l: "უკანა მარცხენა ფრთა", quarter_panel_r: "უკანა მარჯვენა ფრთა",
  trunk_lid: "საბარგულის სახურავი", taillight_l: "უკანა მარცხენა ფარი", taillight_r: "უკანა მარჯვენა ფარი",
  headlight_l: "წინა მარცხენა ფარი", headlight_r: "წინა მარჯვენა ფარი", condenser: "კონდენსატორი",
  airbag_driver: "მძღოლის ბალიში", airbag_passenger: "მგზავრის ბალიში",
  // payment
  awaiting_payment: "ელოდება გადახდას", failed: "ვერ მოხერხდა",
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

/** Cost notes look like "CODE" or "CODE:arg". */
export function noteLabel(n: string): string {
  const [code, arg] = n.split(":");
  if (code === "CONTINGENCY") return `რეზერვი გაუთვალისწინებელ ხარჯებზე: ${arg}%`;
  if (code === "MOCK_DATA") return `სატესტო (placeholder) მონაცემი: ${label(arg)}`;
  if (code === "PART_PRICE_MISSING") return `ნაწილის ფასი ბაზაში არ არის: ${label(arg)}`;
  if (code === "PART_PRICE_FROM_OTHER_MODELS") return `ფასი სხვა მოდელებიდანაა აღებული: ${label(arg)}`;
  if (code === "UNPRICEABLE_DAMAGE") return `დაზიანების ფასი ვერ დაითვალა: ${label(arg)}`;
  return label(n);
}

/** What the agent is doing right now, shown under the typing dots. */
const TOOL_ACTIVITY: Record<string, string> = {
  set_intent: "ვაზუსტებ, რას ეძებთ",
  find_opportunities: "ვეძებ და ვაფასებ ლოტებს",
  assess_lot: "ვითვლი ლოტის სრულ ღირებულებას",
  start_bidding: "ვიწყებ ფსონებს",
  place_bid: "ვდებ ფსონს",
  stop_bidding: "ვაჩერებ ფსონებს",
  kb_search: "ვეძებ ფასებს ცოდნის ბაზაში",
  customs_quote: "ვითვლი განბაჟებას",
  list_personalities: "ვკითხულობ ფსონის სტილებს",
  use_personality: "ვცვლი ფსონის სტილს",
  request_refund: "ვითხოვ თანხის დაბრუნებას",
  repair_plan: "ვადგენ რემონტის გეგმას",
  retry_payment: "ვიმეორებ გადახდას",
  open_dispute: "ვხსნი დავას",
  get_status: "ვამოწმებ მდგომარეობას",
  search_lots: "ვეძებ ლოტებს აუქციონზე",
  get_lot: "ვკითხულობ ლოტის მონაცემებს",
  get_lot_history: "ვნახულობ გასული აუქციონების ფასებს",
  quote_fees: "ვითვლი აუქციონის საკომისიოს",
  list_bids: "ვამოწმებ ჩემს ფსონებს",
  get_order: "ვამოწმებ შეკვეთას",
};

export function toolActivity(name: string): string {
  return TOOL_ACTIVITY[name] ?? "ვმუშაობ მონაცემებზე";
}
