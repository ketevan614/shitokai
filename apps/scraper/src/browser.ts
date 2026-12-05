// Opens the installed Google Chrome as a normal visible window with its own saved profile.
// Site checks are passed the ordinary way by a real browser; nothing here spoofs or solves them.
import { chromium, type BrowserContext, type Page } from "playwright";
import { fileURLToPath } from "node:url";

const profileDir = fileURLToPath(new URL("../.profile/", import.meta.url));

export async function openBrowser(): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profileDir, {
    channel: "chrome",
    headless: false,
    viewport: null,
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Calls a JSON endpoint from inside the page, the same way the site's own code does.
 * Retries a few times with a growing pause when the request fails or is refused.
 */
export async function fetchJsonInPage(page: Page, url: string, tries = 4): Promise<{ status: number; body: any }> {
  let last = "";
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await page.evaluate(async (u) => {
        const r = await fetch(u, { headers: { Accept: "application/json" } });
        const text = await r.text();
        try {
          return { status: r.status, body: JSON.parse(text) };
        } catch {
          return { status: r.status, body: text.slice(0, 300) };
        }
      }, url);
      if (res.status === 200) return res;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = String(err).split("\n")[0];
    }
    await sleep(5000 * attempt);
  }
  throw new Error(`fetch failed after ${tries} tries (${last}): ${url}`);
}
