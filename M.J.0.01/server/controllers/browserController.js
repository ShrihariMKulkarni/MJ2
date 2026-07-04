/**
 * JARVIS AI OS — Browser Controller
 * Connects to the user's existing Chrome browser via CDP (Chrome DevTools Protocol).
 * Falls back to launching Chrome with the user's real profile if none is running.
 *
 * Key design:
 *  - Detects running Chrome and connects to it (preserves cookies/sessions/logins).
 *  - Opens every URL in a NEW TAB, never replaces existing tabs.
 *  - Full website interaction: type, click, select, scroll, fill forms, handle popups.
 *  - Smart waiting: waits for elements rather than fixed delays.
 */

import { Router } from "express";
import { chromium } from "playwright";
import path from "path";
import os from "os";
import { exec } from "child_process";
import { promisify } from "util";
import net from "net";

const router = Router();
const execAsync = promisify(exec);

let browser = null;
let activePage = null;
const CDP_PORT = 9222;

// ─── Chrome Detection & Connection ───

/**
 * Find existing Chrome debugging port, or launch Chrome with remote debugging.
 */
async function connectToChrome() {
  if (browser) {
    try {
      // Verify connection is still alive
      const contexts = browser.contexts();
      if (contexts.length > 0) return browser;
    } catch {
      browser = null;
      activePage = null;
    }
  }

  // 1. Try connecting to already-running Chrome with debugging port
  const isDebugPortOpen = await checkPort(CDP_PORT);
  if (isDebugPortOpen) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
      console.log("[Browser] Connected to existing Chrome via CDP");
      return browser;
    } catch (err) {
      console.warn("[Browser] CDP connect failed, will launch new instance:", err.message);
    }
  }

  // 2. Launch Chrome with user's real profile and remote debugging enabled
  const chromePath = findChromePath();
  const userDataDir = getDefaultChromeProfile();

  if (!chromePath) {
    throw new Error("Chrome not found. Please install Google Chrome.");
  }

  try {
    // Launch Chrome with remote debugging on the user's real profile
    const cmd = `"${chromePath}" --remote-debugging-port=${CDP_PORT} --user-data-dir="${userDataDir}" --no-first-run --no-default-browser-check`;
    exec(cmd, { detached: true, stdio: "ignore" });

    // Wait for Chrome to start
    await waitForPort(CDP_PORT, 8000);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    console.log("[Browser] Launched and connected to Chrome with user profile");
    return browser;
  } catch (err) {
    throw new Error(`Failed to launch Chrome: ${err.message}`);
  }
}

/**
 * Get a page (new tab or existing active tab).
 */
async function getPage(createNew = false) {
  const b = await connectToChrome();
  const contexts = b.contexts();
  const context = contexts[0] || await b.newContext();

  if (createNew || !activePage || activePage.isClosed()) {
    activePage = await context.newPage();
  }

  return activePage;
}

/**
 * Get the active page without creating a new one.
 */
async function getActivePage() {
  const b = await connectToChrome();
  const contexts = b.contexts();
  if (contexts.length === 0) throw new Error("No browser contexts available");

  const context = contexts[0];
  const pages = context.pages();

  if (activePage && !activePage.isClosed() && pages.includes(activePage)) {
    return activePage;
  }

  // Use the last active page
  activePage = pages[pages.length - 1] || await context.newPage();
  return activePage;
}

// ─── Utility: Chrome Path Discovery ───

function findChromePath() {
  const platform = os.platform();
  if (platform === "win32") {
    const paths = [
      path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    ];
    return paths.find(p => { try { return require("fs").existsSync(p); } catch { return false; } });
  } else if (platform === "darwin") {
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  }
  return "/usr/bin/google-chrome";
}

function getDefaultChromeProfile() {
  const platform = os.platform();
  if (platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "User Data");
  } else if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
  }
  return path.join(os.homedir(), ".config", "google-chrome");
}

function checkPort(port) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(500);
    sock.on("connect", () => { sock.destroy(); resolve(true); });
    sock.on("timeout", () => { sock.destroy(); resolve(false); });
    sock.on("error", () => { sock.destroy(); resolve(false); });
    sock.connect(port, "127.0.0.1");
  });
}

function waitForPort(port, timeoutMs = 8000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      if (Date.now() - start > timeoutMs) {
        return reject(new Error("Chrome did not start in time"));
      }
      const open = await checkPort(port);
      if (open) return resolve();
      setTimeout(check, 300);
    };
    check();
  });
}

// ─── Browser Navigate (new tab) ───
router.post("/goto", async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: "Missing 'url'" });

  try {
    const page = await getPage(true); // Always open in new tab
    let targetUrl = url;
    if (!targetUrl.startsWith("http")) targetUrl = "https://" + targetUrl;

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15000 });

    // Verify the page actually loaded
    const title = await page.title();
    const finalUrl = page.url();

    if (!title && !finalUrl) {
      return res.json({ success: false, error: "Page failed to load — blank page" });
    }

    res.json({ success: true, title, url: finalUrl, message: `Opened ${title} in a new tab` });
  } catch (err) {
    res.status(500).json({ success: false, error: `Navigation failed: ${err.message}` });
  }
});

// ─── Browser Read Page ───
router.post("/read", async (req, res) => {
  try {
    const page = await getActivePage();
    const text = await page.evaluate(() => document.body.innerText.substring(0, 5000));
    const title = await page.title();
    const url = page.url();
    res.json({ success: true, title, url, text });
  } catch (err) {
    res.status(500).json({ success: false, error: `Failed to read page: ${err.message}` });
  }
});

// ─── Browser Click ───
router.post("/click", async (req, res) => {
  const { selector, text } = req.body;
  if (!selector && !text) return res.status(400).json({ error: "Missing 'selector' or 'text'" });

  try {
    const page = await getActivePage();
    const target = text || selector;

    // Smart element finding: try text first, then CSS selector, then aria-label
    let clicked = false;

    if (text) {
      // Try by visible text
      const el = page.locator(`text="${text}"`).first();
      if (await el.count() > 0) {
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ timeout: 5000 });
        clicked = true;
      }
    }

    if (!clicked && selector) {
      try {
        await page.click(selector, { timeout: 5000 });
        clicked = true;
      } catch {
        // Try as aria-label
        const ariaEl = page.locator(`[aria-label="${selector}"]`).first();
        if (await ariaEl.count() > 0) {
          await ariaEl.click({ timeout: 5000 });
          clicked = true;
        }
      }
    }

    if (!clicked) {
      return res.json({ success: false, error: `Could not find element: "${target}"` });
    }

    await page.waitForLoadState("domcontentloaded").catch(() => {});
    const newTitle = await page.title();
    res.json({ success: true, message: `Clicked '${target}'`, pageTitle: newTitle });
  } catch (err) {
    res.status(500).json({ success: false, error: `Click failed: ${err.message}` });
  }
});

// ─── Browser Type / Fill ───
router.post("/type", async (req, res) => {
  const { selector, text, value, submit } = req.body;
  if (!text && !value) return res.status(400).json({ error: "Missing 'text' or 'value' to type" });

  try {
    const page = await getActivePage();
    const content = text || value;

    if (selector) {
      await page.fill(selector, content, { timeout: 5000 });
    } else {
      // Type into the currently focused element
      await page.keyboard.type(content, { delay: 30 });
    }

    if (submit) {
      await page.keyboard.press("Enter");
      await page.waitForLoadState("domcontentloaded").catch(() => {});
    }

    res.json({ success: true, message: `Typed "${content}"${submit ? " and submitted" : ""}` });
  } catch (err) {
    res.status(500).json({ success: false, error: `Type failed: ${err.message}` });
  }
});

// ─── Browser Select (Dropdown) ───
router.post("/select", async (req, res) => {
  const { selector, value, label } = req.body;
  if (!selector) return res.status(400).json({ error: "Missing 'selector'" });

  try {
    const page = await getActivePage();
    if (label) {
      await page.selectOption(selector, { label }, { timeout: 5000 });
    } else {
      await page.selectOption(selector, value, { timeout: 5000 });
    }
    res.json({ success: true, message: `Selected ${label || value} in ${selector}` });
  } catch (err) {
    res.status(500).json({ success: false, error: `Select failed: ${err.message}` });
  }
});

// ─── Browser Scroll ───
router.post("/scroll", async (req, res) => {
  const { direction, amount } = req.body;

  try {
    const page = await getActivePage();
    const px = amount || 500;
    const dy = direction === "up" ? -px : px;
    await page.mouse.wheel(0, dy);
    res.json({ success: true, message: `Scrolled ${direction || "down"} by ${px}px` });
  } catch (err) {
    res.status(500).json({ success: false, error: `Scroll failed: ${err.message}` });
  }
});

// ─── Browser Tab Management ───
router.post("/tabs", async (req, res) => {
  const { action, index } = req.body;

  try {
    const b = await connectToChrome();
    const context = b.contexts()[0];
    if (!context) return res.json({ success: false, error: "No browser context" });

    const pages = context.pages();

    if (action === "list") {
      const tabs = await Promise.all(pages.map(async (p, i) => ({
        index: i,
        title: await p.title().catch(() => ""),
        url: p.url(),
        active: p === activePage,
      })));
      return res.json({ success: true, tabs });
    }

    if (action === "switch" && index !== undefined) {
      if (index < 0 || index >= pages.length) {
        return res.json({ success: false, error: `Tab index ${index} out of range (0-${pages.length - 1})` });
      }
      activePage = pages[index];
      await activePage.bringToFront();
      const title = await activePage.title();
      return res.json({ success: true, message: `Switched to tab ${index}: ${title}` });
    }

    if (action === "close" && index !== undefined) {
      if (pages.length <= 1) return res.json({ success: false, error: "Cannot close the last tab" });
      await pages[index].close();
      activePage = context.pages()[Math.max(0, index - 1)];
      return res.json({ success: true, message: `Closed tab ${index}` });
    }

    return res.json({ success: false, error: "Invalid tab action. Use 'list', 'switch', or 'close'." });
  } catch (err) {
    res.status(500).json({ success: false, error: `Tab operation failed: ${err.message}` });
  }
});

// ─── Browser Wait for Element ───
router.post("/wait", async (req, res) => {
  const { selector, text, timeout } = req.body;
  if (!selector && !text) return res.status(400).json({ error: "Missing 'selector' or 'text'" });

  try {
    const page = await getActivePage();
    const waitTimeout = timeout || 10000;

    if (text) {
      await page.waitForSelector(`text="${text}"`, { timeout: waitTimeout });
    } else {
      await page.waitForSelector(selector, { timeout: waitTimeout });
    }

    res.json({ success: true, message: `Element found: ${selector || text}` });
  } catch (err) {
    res.json({ success: false, error: `Element not found within timeout: ${selector || text}` });
  }
});

// ─── Browser Screenshot ───
router.post("/screenshot", async (req, res) => {
  try {
    const page = await getActivePage();
    const screenshotPath = path.join(os.tmpdir(), `jarvis_browser_${Date.now()}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    res.json({ success: true, filePath: screenshotPath });
  } catch (err) {
    res.status(500).json({ success: false, error: `Screenshot failed: ${err.message}` });
  }
});

// ─── YouTube Search & Play ───
router.post("/youtube", async (req, res) => {
  const { query } = req.body;
  if (!query) return res.status(400).json({ error: "Missing 'query'" });

  try {
    const page = await getPage(true); // New tab for YouTube
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 15000 });

    // Dismiss cookie consent if present
    try {
      const consentBtn = page.locator('button:has-text("Accept all"), button:has-text("Reject all")').first();
      if (await consentBtn.count() > 0) await consentBtn.click({ timeout: 3000 });
    } catch { /* no consent dialog */ }

    // Wait for video results to load
    await page.waitForSelector('ytd-video-renderer a#video-title', { timeout: 10000 });

    // Click the first video
    const firstVideo = page.locator('ytd-video-renderer a#video-title').first();
    const title = await firstVideo.innerText();
    await firstVideo.click();

    // Verify video page loaded
    await page.waitForLoadState("domcontentloaded");
    const videoUrl = page.url();
    const isVideoPage = videoUrl.includes("watch?v=");

    res.json({
      success: isVideoPage,
      message: isVideoPage ? `Playing: ${title}` : `Navigated but video may not have loaded`,
      title,
      url: videoUrl,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: `YouTube search failed: ${err.message}` });
  }
});

// Clean up on exit
process.on("exit", () => {
  // Don't close the user's Chrome — just disconnect
  if (browser) {
    try { browser.close(); } catch { /* ignore */ }
  }
});

export default router;
