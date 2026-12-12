import type { Page } from "@playwright/test";
import { expect, test as base } from "./db";

interface PlayerFixtures {
  playerA: Page;
  playerB: Page;
}

export const test = base.extend<PlayerFixtures>({
  playerA: async ({ page }, use) => use(page),
  // Contexts in the same browser share a GPU process. Under SwiftShader the
  // first race can stall the second driver's shader compilation long enough
  // to miss the server heartbeat and drop the driver back in the Lobby.
  playerB: async ({ browser, launchOptions, baseURL, contextOptions, viewport }, use) => {
    const second = await browser.browserType().launch(launchOptions);
    try {
      await use(await second.newPage({ ...contextOptions, baseURL, viewport }));
    } finally {
      await second.close();
    }
  },
});

// The first standings update can wait on software shader compilation.
// Drivers without laps are listed alphabetically.
export async function expectInitialStandings(page: Page, ...drivers: string[]): Promise<void> {
  const names = page.locator(".hud-standings tbody tr td:nth-child(2)");
  await expect(names).toHaveText(drivers.sort(), { timeout: 60_000 });
}

export { expect };
