// myparts.ge lists Mercedes by variant ("c-180", "e-350"), not by class. This reads the variant
// slugs for the C and E classes from the Mercedes filter data embedded in a category page.
async (path) => {
  let res;
  try {
    res = await fetch(path, { credentials: "include" });
  } catch (e) {
    return { status: -1, error: String(e).slice(0, 120) };
  }
  if (res.status !== 200) return { status: res.status };
  const text = await res.text();
  const slugs = [...new Set([...text.matchAll(/\\"value\\":\\"([ce]-\d{2,3})\\"/g)].map((m) => m[1]))];
  return { status: 200, slugs };
}
