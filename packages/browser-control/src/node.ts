import type { BrowserControlAdapter } from './index.js';
import { InputSanitizer } from '@ghita/security';

export { HybridBrowserController } from './hybrid.js';

export interface PlaywrightAdapterOptions {
  headless?: boolean;
  channel?: string;
  /**
   * Allow navigation to loopback / private-range hosts. Off by default: a
   * prompt-injected URL must not reach the sidecar, a metadata endpoint
   * (169.254.169.254), or a router admin page on the LAN.
   */
  allowPrivateNetwork?: boolean;
}

export async function createPlaywrightAdapter(
  options: PlaywrightAdapterOptions = {},
): Promise<BrowserControlAdapter> {
  const { chromium } = await import('playwright');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>['newPage']>> | undefined;

  // (file://, javascript:, data:, ...) is rejected up front so a
  // prompt-injected URL cannot turn the browser into a local file reader.
  // Private/reserved address ranges are also refused unless the caller opted
  // in, so an injected URL cannot reach a local sidecar or cloud metadata.
  const sanitizer = new InputSanitizer();

  async function assertSafeUrl(url: string): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid URL: ${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Only http:// and https:// URLs are allowed (got ${parsed.protocol}//).`);
    }
    if (!options.allowPrivateNetwork) {
      const pin = await sanitizer.validateUrlAsync(parsed.toString(), ['http:', 'https:']);
      if (!pin) {
        throw new Error(
          `Refusing to navigate to a private, loopback, or reserved address: ${parsed.hostname}`,
        );
      }
    }
    return parsed.toString();
  }

  async function ensurePage() {
    if (!browser) {
      browser = await chromium.launch({
        headless: options.headless ?? false,
        channel: options.channel,
      });
    }
    page ??= await browser.newPage();
    return page;
  }

  return {
    launch: async (launchOptions) => {
      if (browser) return;
      browser = await chromium.launch({
        headless: launchOptions?.headless ?? options.headless ?? false,
        channel: options.channel,
      });
      page = await browser.newPage();
    },
    close: async () => {
      await browser?.close();
      browser = undefined;
      page = undefined;
    },
    navigate: async (url) => {
      const safeUrl = await assertSafeUrl(url);
      const currentPage = await ensurePage();
      await currentPage.goto(safeUrl, { waitUntil: 'domcontentloaded' });
    },
    click: async (selector) => {
      const currentPage = await ensurePage();
      await currentPage.click(selector);
    },
    fill: async (selector, value) => {
      const currentPage = await ensurePage();
      await currentPage.fill(selector, value);
    },
    extractText: async (selector = 'body') => {
      const currentPage = await ensurePage();
      return (await currentPage.textContent(selector)) ?? '';
    },
    screenshot: async () => {
      const currentPage = await ensurePage();
      const buffer = await currentPage.screenshot({ type: 'png', fullPage: true });
      return { mimeType: 'image/png', data: buffer.toString('base64') };
    },
  };
}
