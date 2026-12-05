// One-off: look up myauto.ge's own ids for our target makes and models.
import { openBrowser, fetchJsonInPage, sleep } from "./browser.js";
import { TARGETS } from "./targets.js";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const ctx = await openBrowser();
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto("https://www.myauto.ge/ka/s/iyideba-manqanebi", { waitUntil: "domcontentloaded", timeout: 60000 });
await sleep(10000);

// Makes: read from listing pages (each item carries man_id + man_name).
const wanted = new Set(TARGETS.map((t) => norm(t.make)));
const mans = new Map<string, number>();
for (let p = 1; p <= 12 && mans.size < wanted.size; p++) {
  const r = await fetchJsonInPage(page, `https://api2.myauto.ge/ka/products?TypeID=0&ForRent=0&CurrencyID=3&MileageType=1&Page=${p}`);
  for (const it of r.body?.data?.items ?? []) if (wanted.has(norm(it.man_name ?? ""))) mans.set(norm(it.man_name), it.man_id);
  await sleep(2500);
}
console.log("mans", JSON.stringify([...mans]));
for (const [name, id] of mans) {
  const r = await fetchJsonInPage(page, `https://api2.myauto.ge/ka/getManModels?man_id=${id}`);
  const models = (r.body?.data ?? []).filter((m: any) => m.is_car);
  for (const t of TARGETS.filter((t) => norm(t.make) === name)) {
    const key = norm(t.model);
    const hits = models.filter((m: any) => norm(m.model_name) === key || norm(m.model_group ?? "") === key);
    console.log(t.make, t.model, "->", JSON.stringify(hits.map((m: any) => [m.model_id, m.model_name, m.model_group])));
  }
  if (name === "mercedesbenz") console.log("MB sample", JSON.stringify(models.slice(0, 60).map((m: any) => [m.model_id, m.model_name, m.model_group])));
  await sleep(2500);
}
await ctx.close();
