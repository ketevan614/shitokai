// Fetches one page of myauto.ge search results from inside a myauto.ge tab and returns only the
// fields listed in `keep`. Seller names, phone numbers, VINs, descriptions and locations never
// leave the page. Called by scraper/collect.py; can also be pasted into the browser console as
//   await (<this function>)("<url>", ["car_id", "prod_year", ...])
async (url, keep) => {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "application/json" }, credentials: "include" });
  } catch (e) {
    return { status: -1, error: String(e).slice(0, 120) }; // network error or the site's bot check
  }
  if (res.status !== 200) return { status: res.status };
  let body;
  try {
    body = await res.json();
  } catch (e) {
    return { status: -2, error: "response was not JSON" };
  }
  const meta = (body && body.data && body.data.meta) || {};
  const items = ((body && body.data && body.data.items) || []).map((it) =>
    Object.fromEntries(keep.map((k) => [k, it[k] === undefined ? null : it[k]])),
  );
  return { status: 200, lastPage: meta.last_page || 1, total: meta.total || items.length, items };
}
