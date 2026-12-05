// Fetches one myparts.ge category page from inside a myparts.ge tab and returns its ad cards as
// { id, pieces[] }, where pieces are the card's visible text fragments (condition, vehicle and
// years, title, price). Cards show no seller name or phone. Called by scraper/collect.py.
async (path) => {
  let res;
  try {
    res = await fetch(path, { credentials: "include" });
  } catch (e) {
    return { status: -1, error: String(e).slice(0, 120) }; // network error or the site's bot check
  }
  if (res.status !== 200) return { status: res.status };
  const doc = new DOMParser().parseFromString(await res.text(), "text/html");
  if (/just a moment/i.test(doc.title)) return { status: 403, error: "bot check page" };
  const ads = [];
  const seen = new Set();
  for (const a of doc.querySelectorAll('a[href^="/ka/pr/"]')) {
    const id = a.getAttribute("href").split("/")[3];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const card = a.closest('div[class^="group"]') || a.parentElement;
    const pieces = [...card.querySelectorAll("*")]
      .filter((e) => !e.children.length && e.textContent.trim())
      .map((e) => e.textContent.trim().slice(0, 160))
      .filter((p) => !/ფოტო$/.test(p)); // photo counter
    ads.push({ id, pieces });
  }
  return { status: 200, ads };
}
