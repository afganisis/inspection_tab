/**
 * FMCSA Portal — Puppeteer login via Login.gov
 *
 * Features:
 *   1. Chrome + StealthPlugin + per-user profiles
 *   2. Login.gov: email/password -> 2FA (backup codes)
 *   3. Session cache (cookies in-memory, 30 min TTL)
 *   4. Backup codes management (per-user files)
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

// -- Config -------------------------------------------------------------------

const PORTAL_URL = "https://portal.fmcsa.dot.gov";
const LOGIN_URL = "https://secure.login.gov";
const SCRIPT_DIR = __dirname;

// -- Session cache (in-memory) ------------------------------------------------

const sessionCache = new Map();
const SESSION_TTL_MS = 30 * 60 * 1000;

const sessionLocks = new Map();

async function withSessionLock(username, fn) {
  // Queue behind any existing lock for this user (proper serialization)
  while (sessionLocks.has(username)) {
    await sessionLocks.get(username);
  }
  let resolve;
  const lock = new Promise(r => { resolve = r; });
  sessionLocks.set(username, lock);
  try {
    return await fn();
  } finally {
    sessionLocks.delete(username);
    resolve();
  }
}

// -- Directories --------------------------------------------------------------

const PROFILES_DIR = path.join(SCRIPT_DIR, "profiles");
const CODES_DIR = path.join(SCRIPT_DIR, "codes");
const PASSWORDS_FILE = path.join(SCRIPT_DIR, "passwords.json");

const CODE_RE = /[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g;
const LOW_CODES_LIMIT = 3;

// -- Utils --------------------------------------------------------------------

function slug(username) {
  return username.replace(/[^a-zA-Z0-9]/g, "_");
}

function codesFile(username) {
  fs.mkdirSync(CODES_DIR, { recursive: true });
  return path.join(CODES_DIR, `${slug(username)}.txt`);
}

function profileDir(username) {
  const p = path.join(PROFILES_DIR, slug(username));
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// -- Credentials --------------------------------------------------------------

function loadPasswords() {
  if (!fs.existsSync(PASSWORDS_FILE)) return {};
  return JSON.parse(fs.readFileSync(PASSWORDS_FILE, "utf-8"));
}

function getPassword(username, passwords) {
  const envKey = "FMCSA_PASS_" + username.replace(/[^a-zA-Z0-9]/g, "_");
  if (process.env[envKey]) return process.env[envKey];
  if (passwords[username]) return passwords[username];
  throw new Error(
    `Password for '${username}' not found. Set env ${envKey} or add to passwords.json`
  );
}

// -- Backup codes (per user) --------------------------------------------------

function loadCodes(username) {
  const p = codesFile(username);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf-8").split("\n").map(l => l.trim()).filter(Boolean);
}

function saveCodes(username, codes) {
  fs.writeFileSync(codesFile(username), codes.join("\n") + "\n", "utf-8");
}

function consumeCode(username) {
  const codes = loadCodes(username);
  if (!codes.length) return -1;
  saveCodes(username, codes.slice(1));
  const remaining = codes.length - 1;
  console.log(`  [codes] Used. Remaining: ${remaining}`);
  return remaining;
}

function initCodes(username) {
  if (!loadCodes(username).length) {
    throw new Error(
      `No backup codes for '${username}'. Create file codes/${slug(username)}.txt (one code per line).`
    );
  }
}

// -- Browser ------------------------------------------------------------------

async function getDriver(username) {
  const headless = process.env.HEADLESS !== "false";  // default: headless
  const browser = await puppeteer.launch({
    headless: headless ? "new" : false,
    userDataDir: profileDir(username),
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--window-size=1280,900",
    ],
    defaultViewport: { width: 1280, height: 900 },
    protocolTimeout: 300000,
  });
  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());
  page.setDefaultTimeout(120000);
  page.setDefaultNavigationTimeout(120000);
  return { browser, page };
}

async function find(page, selector, timeout = 5000) {
  try {
    await page.waitForSelector(selector, { timeout });
    return await page.$(selector);
  } catch {
    return null;
  }
}

// -- Session management -------------------------------------------------------

function getSession(username) {
  const session = sessionCache.get(username);
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    console.log(`  [session] Expired for ${username}, clearing`);
    sessionCache.delete(username);
    return null;
  }
  return session;
}

function setCookieHeader(cookies) {
  return cookies.map(c => `${c.name}=${c.value}`).join("; ");
}

async function createSession(username, password, backupCode, keepOpen = false) {
  return withSessionLock(username, () => _createSession(username, password, backupCode, keepOpen));
}

async function _createSession(username, password, backupCode, keepOpen = false) {
  console.log(`  [session] Creating session for ${username}...`);
  const { browser, page } = await getDriver(username);
  let success = false;
  try {
    const code = backupCode || loadCodes(username)[0];
    if (!code) {
      throw new Error(`No backup code provided and none found in codes file for ${username}`);
    }

    const used2fa = await login(page, username, password, code);

    let remaining;
    if (used2fa) {
      if (backupCode) {
        remaining = -1;
        console.log(`  [codes] Backup code used (provided via API)`);
      } else {
        remaining = consumeCode(username);
      }
    } else {
      remaining = backupCode ? -1 : loadCodes(username).length;
      console.log(`  [codes] remember_device active, 2FA not needed`);
    }

    if (!backupCode && remaining >= 0 && remaining < LOW_CODES_LIMIT) {
      await refreshBackupCodes(page, username, password);
      await page.goto(PORTAL_URL, { waitUntil: "domcontentloaded" });
      await sleep(1000);
    }

    const cookies = await page.cookies(PORTAL_URL);
    const userAgent = await page.evaluate(() => navigator.userAgent);

    const session = {
      cookies,
      cookieHeader: setCookieHeader(cookies),
      userAgent,
      createdAt: Date.now(),
      username,
    };

    sessionCache.set(username, session);
    console.log(`  [session] Cached ${cookies.length} cookies for ${username}`);
    success = true;

    if (keepOpen) {
      return { session, remaining, used2fa, browser, page };
    }
    return { session, remaining, used2fa };
  } finally {
    if (!keepOpen || !success) {
      try {
        await sleep(500);
        await browser.close();
      } catch { /* browser may already be closed */ }
    }
  }
}

function destroySession(username) {
  const had = sessionCache.has(username);
  sessionCache.delete(username);
  return had;
}

function getSessionStatus(username) {
  const session = getSession(username);
  if (!session) return { active: false };
  return {
    active: true,
    createdAt: new Date(session.createdAt).toISOString(),
    expiresAt: new Date(session.createdAt + SESSION_TTL_MS).toISOString(),
    cookieCount: session.cookies.length,
  };
}

// -- HTTP fetch with session --------------------------------------------------

async function fetchWithSession(username, url) {
  const session = getSession(username);
  if (!session) throw new Error(`No active session for ${username}. Login first.`);

  // SSRF protection: only allow requests to the FMCSA portal
  const parsed = new URL(url);
  if (!parsed.hostname.endsWith("fmcsa.dot.gov")) {
    throw new Error(`Blocked: fetchWithSession only allows requests to fmcsa.dot.gov, got ${parsed.hostname}`);
  }

  const resp = await fetch(url, {
    headers: {
      Cookie: session.cookieHeader,
      "User-Agent": session.userAgent,
      Accept: "*/*",
    },
    redirect: "manual",
  });

  const location = resp.headers.get("location") || "";
  if (
    resp.status === 302 &&
    (location.includes("login.gov") || location.includes("/Account/Login") || location.includes("/login"))
  ) {
    sessionCache.delete(username);
    throw new Error(`Session expired for ${username} (redirected to login)`);
  }

  if (!resp.ok && resp.status !== 302) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }

  return resp;
}

// -- Login.gov auth -----------------------------------------------------------

async function do2fa(page, backupCode) {
  console.log(`  [2fa] ${page.url()}`);

  if (!page.url().includes("backup_code")) {
    await page.goto("https://secure.login.gov/login/two_factor/backup_code", {
      waitUntil: "load",
    });
    await sleep(500);
    console.log(`  [2fa] -> ${page.url()}`);
  }

  const inputExists =
    (await find(page, "input[name='backup_code']", 8000)) ||
    (await find(page, "input[type='text']", 3000));
  if (!inputExists) throw new Error("Backup code input field not found");

  await page.evaluate(code => {
    const input =
      document.querySelector("input[name='backup_code']") ||
      document.querySelector("input[type='text']");
    if (!input) throw new Error("Backup code input not found in DOM");
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, "value"
    ).set;
    setter.call(input, code);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const btn =
      document.querySelector("button[type='submit']") ||
      document.querySelector("input[type='submit']");
    if (btn) btn.click();
  }, backupCode.trim());

  console.log(`  [2fa] Code entered, waiting for redirect...`);
  try {
    await page.waitForFunction(
      () => !window.location.href.includes("two_factor") && !window.location.href.includes("backup_code"),
      { timeout: 15000 }
    );
  } catch { /* timeout is acceptable, we check URL next */ }
  await sleep(500);
  console.log(`  [2fa] -> ${page.url()}`);
}

async function login(page, username, password, backupCode) {
  console.log(`  [login] ${username}`);
  await page.goto(PORTAL_URL, { waitUntil: "load" });
  await sleep(500);

  let used2fa = false;
  console.log(`  [login] URL: ${page.url()}`);

  // Portal landing page -- click "Sign in" to redirect to Login.gov
  if (page.url().includes("portal.fmcsa.dot.gov")) {
    console.log("  [login] On portal page, looking for Sign in button...");

    const clicked = await page.evaluate(() => {
      const candidates = [
        ...document.querySelectorAll("a"),
        ...document.querySelectorAll("button"),
      ];
      for (const el of candidates) {
        const text = el.textContent.trim().toLowerCase();
        if ((text.includes("sign in") || text.includes("log in") || text.includes("login")) && el.offsetParent !== null) {
          el.click();
          return el.textContent.trim();
        }
      }
      return null;
    });

    if (clicked) console.log(`  [login] Clicked: "${clicked}"`);

    try {
      await page.waitForFunction(
        () => window.location.href.includes("login.gov") || window.location.href.includes("secure.login.gov"),
        { timeout: 15000 }
      );
    } catch { /* may already be redirected */ }
    await sleep(500);
    console.log(`  [login] -> ${page.url()}`);
  }

  // Login.gov -- email + password
  if (page.url().includes("login.gov") && !page.url().includes("two_factor")) {
    console.log("  [login] On Login.gov, filling credentials...");
    const emailExists = await find(page, "#user_email", 10000);
    if (!emailExists) throw new Error("Login.gov form fields not found");

    await page.evaluate((u, p) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value"
      ).set;
      const email = document.querySelector("#user_email");
      const pwd = document.querySelector("input[name='user[password]']");
      if (!email || !pwd) throw new Error("Form fields not found in DOM");

      setter.call(email, "");
      email.dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(email, u);
      email.dispatchEvent(new Event("input", { bubbles: true }));
      email.dispatchEvent(new Event("change", { bubbles: true }));

      setter.call(pwd, "");
      pwd.dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(pwd, p);
      pwd.dispatchEvent(new Event("input", { bubbles: true }));
      pwd.dispatchEvent(new Event("change", { bubbles: true }));
    }, username, password);

    await page.evaluate(() => {
      const btn =
        document.querySelector('button[type="submit"]') ||
        document.querySelector("input[type='submit']");
      if (btn) btn.click();
    });
    console.log("  [login] Submit clicked");

    try {
      await page.waitForFunction(
        loginUrl => !window.location.href.startsWith(loginUrl),
        { timeout: 30000 },
        LOGIN_URL + "/"
      );
    } catch { /* timeout acceptable */ }
    await sleep(500);
    console.log(`  [login] -> ${page.url()}`);
  }

  // 2FA
  if (page.url().includes("two_factor")) {
    await do2fa(page, backupCode);
    used2fa = true;
  }

  // Wait for portal redirect
  try {
    await page.waitForFunction(
      () => window.location.href.includes("portal.fmcsa.dot.gov") && !window.location.href.includes("/login"),
      { timeout: 30000 }
    );
  } catch {
    throw new Error(`Failed to reach portal. URL: ${page.url()}`);
  }
  await sleep(500);

  // Terms of Use (if shown)
  if (page.url().includes("/Account/Inactive") || page.url().includes("/terms")) {
    console.log("  [login] Accepting Terms of Use...");
    await sleep(2000);
    await page.evaluate(() => {
      document.querySelectorAll("input[type='checkbox']").forEach(cb => {
        if (!cb.checked) cb.click();
      });
      window.scrollTo(0, document.body.scrollHeight);
    });
    await sleep(500);
    await page.evaluate(() => {
      const els = [
        ...document.querySelectorAll("button"),
        ...document.querySelectorAll("input[type='submit']"),
      ];
      const visible = els.find(el => el.offsetParent !== null);
      if (visible) visible.click();
    });
    await sleep(2000);
  }

  console.log(`  [login] OK -> ${page.url()}`);
  return used2fa;
}

// -- Refresh backup codes -----------------------------------------------------

async function refreshBackupCodes(page, username, password) {
  console.log(`\n  [codes] Running low (< ${LOW_CODES_LIMIT}). Regenerating for ${username}...`);

  const nextCode = loadCodes(username)[0];

  await page.goto(`${LOGIN_URL}/backup_code_regenerate`, {
    waitUntil: "domcontentloaded",
  });
  await sleep(2000);
  console.log(`  [codes] -> ${page.url()}`);

  // Step-up 2FA
  if (page.url().includes("two_factor")) {
    await do2fa(page, nextCode);
    consumeCode(username);
    await sleep(2000);
    console.log(`  [codes] -> ${page.url()}`);
  }

  // Password re-entry (if required)
  const pwdExists = await find(page, "input[type='password']", 3000);
  if (pwdExists) {
    const submitted = await page.evaluate(pwd => {
      const el = document.querySelector("input[type='password']");
      if (!el || el.offsetParent === null) return false;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value"
      ).set;
      setter.call(el, pwd);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      const btn = document.querySelector("button[type='submit']");
      if (btn) { btn.click(); return true; }
      return false;
    }, password);
    if (submitted) await sleep(3000);
  }

  // Extract codes from page
  let html = await page.content();
  let newCodes = [...new Set(html.match(CODE_RE) || [])];

  // Try clicking buttons if codes not found
  if (!newCodes.length) {
    const fragments = ["new codes", "backup code", "get code", "continue", "regenerate"];
    for (const fragment of fragments) {
      const clicked = await page.evaluate(frag => {
        const els = [
          ...document.querySelectorAll("button"),
          ...document.querySelectorAll("a.usa-button"),
          ...document.querySelectorAll("input[type='submit']"),
        ];
        const el = els.find(
          e => e.textContent.trim().toLowerCase().includes(frag) && e.offsetParent !== null
        );
        if (el) { el.click(); return el.textContent.trim(); }
        return null;
      }, fragment);

      if (clicked) {
        console.log(`  [codes] Clicking: '${clicked}'`);
        await sleep(3000);
        html = await page.content();
        newCodes = [...new Set(html.match(CODE_RE) || [])];
        if (newCodes.length) break;
      }
    }
  }

  if (newCodes.length) {
    saveCodes(username, newCodes);
    console.log(`  [codes] Got ${newCodes.length} new codes -> codes/${slug(username)}.txt`);
  } else {
    console.log(`  [codes] ERROR: Could not retrieve new codes for ${username}`);
  }
}

// -- Exports ------------------------------------------------------------------

module.exports = {
  createSession,
  destroySession,
  getSession,
  getSessionStatus,
  fetchWithSession,
  loadPasswords,
  getPassword,
  getDriver,
  login,
  loadCodes,
  consumeCode,
  refreshBackupCodes,
  initCodes,
  slug,
  PORTAL_URL,
  PASSWORDS_FILE,
  CODES_DIR,
  LOW_CODES_LIMIT,
};
