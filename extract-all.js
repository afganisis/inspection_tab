/**
 * FMCSA Portal — Extract inspections, crashes, and alerts.
 *
 * Flow: login (reuse browser) -> already on portal home -> expand accordion panes ->
 *       patch Dojo grid store URLs to 2_Y (24 months) -> extract data -> save JSON.
 *
 * Usage: node extract-all.js
 */

const fs = require("fs");
const path = require("path");
const { createSession, loadPasswords, getPassword, PORTAL_URL } = require("./fmcsa");

const USERNAME = "slimslogisticsllc@gmail.com";
const SCRIPT_DIR = __dirname;
const NS = "ns_Z7_JIK4I382OGI860QS3RRO151081_";
const ALERT_NS = "ns_Z7_JIK4I382OGI860QS3RRO151001_";
const TIME_RANGE = "2_Y";
const OUTPUT_FILE = path.join(SCRIPT_DIR, "portal_data.json");

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function elapsed(start) { return ((Date.now() - start) / 1000).toFixed(1); }

/**
 * Extract all items from a Dojo DataGrid by patching its store URL
 * to use the given time range, then polling until data is available.
 */
function extractGrid(ns, gridId, timeRange) {
  return async function (page) {
    return page.evaluate((ns, gridId, timeRange) => {
      const grid = dijit.byId(ns + gridId);
      if (!grid || !grid.store) return { error: `${gridId} not found`, items: [] };

      const oldUrl = grid.store.url;
      const newUrl = oldUrl.replace(/nod=[^,&]*/, `nod=${timeRange}`);
      grid.store.url = newUrl;

      return new Promise(resolve => {
        grid.store.close();
        const newStore = new dojo.data.ItemFileReadStore({ url: newUrl });
        grid.setStore(newStore);

        // Poll every 500ms until store has items or max 8 seconds
        let attempts = 0;
        const maxAttempts = 16;
        const poll = () => {
          attempts++;
          const items = [];
          try {
            grid.store.fetch({
              onComplete(fetched) {
                fetched.forEach(item => {
                  const obj = {};
                  for (const a of grid.store.getAttributes(item)) {
                    obj[a] = grid.store.getValue(item, a);
                  }
                  items.push(obj);
                });
              },
            });
          } catch (e) { /* grid may be empty */ }

          if (items.length > 0 || attempts >= maxAttempts) {
            resolve({ count: items.length, items });
          } else {
            setTimeout(poll, 500);
          }
        };
        // Start first poll after 500ms to give store time to begin loading
        setTimeout(poll, 500);
      });
    }, ns, gridId, timeRange);
  };
}

async function main() {
  const t0 = Date.now();
  const passwords = loadPasswords();
  const password = getPassword(USERNAME, passwords);

  // Step 1: Login — reuse the same browser session (keepOpen=true)
  console.log("=== Login ===");
  const tLogin = Date.now();
  const { browser, page } = await createSession(USERNAME, password, undefined, true);
  console.log(`  Done (${elapsed(tLogin)}s)\n`);

  // Ensure browser cleanup on any failure
  let browserRef = browser;
  const closeBrowser = async () => {
    if (browserRef) {
      try { await browserRef.close(); } catch { /* already closed */ }
      browserRef = null;
    }
  };

  try {

  // Step 2: We're already on the portal home page after login — just wait for it to settle
  console.log("=== Home Page ===");
  const tHome = Date.now();
  page.setDefaultTimeout(30000);

  // If not already on the portal home, navigate there
  if (!page.url().includes("portal.fmcsa.dot.gov") || page.url().includes("/login") || page.url().includes("/Account")) {
    await page.goto(PORTAL_URL, { waitUntil: "networkidle2", timeout: 60000 });
  } else {
    // Already on portal — wait for page to stabilize
    try {
      await page.waitForFunction(() => typeof dijit !== 'undefined', { timeout: 10000 });
    } catch { /* dijit may already be loaded */ }
  }
  await sleep(1500);

  // Close any error dialogs
  await page.evaluate(() => {
    document.querySelectorAll("button, input[type='button']").forEach(b => {
      if ((b.value || b.textContent || "").trim() === "Close") b.click();
    });
  });
  console.log(`  Done (${elapsed(tHome)}s)\n`);

  const result = {
    timestamp: new Date().toISOString(),
    dot: "3684896",
    company: "SLIMS LOGISTICS LLC",
    inspections: [],
    crashes: [],
    alerts: [],
  };

  // Step 3: Extract inspections
  console.log("=== Inspections ===");
  const tInsp = Date.now();

  await page.evaluate(() => {
    const t = document.getElementById("dijit_layout_ContentPane_8_button_title");
    if (t) t.click();
  });
  await sleep(1000);

  const inspResult = await extractGrid(NS, "inspectionGrid", TIME_RANGE)(page);
  result.inspections = inspResult.items || [];
  console.log(`  Home grid: ${inspResult.count} records (${elapsed(tInsp)}s)`);

  // Open full report popup to get ALL fields (vin, plate, inspectionLevel, oos, postDate, hm)
  // ALSO expand crash accordion in parallel while inspection popup loads
  let inspPopupP = null;
  if (inspResult.count > 0) {
    console.log("  Opening full report for details...");
    inspPopupP = new Promise(resolve => {
      const t = setTimeout(() => resolve(null), 12000);
      browser.once("targetcreated", async (target) => {
        clearTimeout(t);
        resolve(target.type() === "page" ? await target.page() : null);
      });
    });

    await page.evaluate((ns) => {
      const fn = window[ns + "viewInspectionFullReport"];
      if (fn) fn();
    }, NS);
  }

  // Step 4: Extract crashes — start WHILE inspection popup is loading
  console.log("=== Crashes ===");
  const tCrash = Date.now();

  await page.evaluate(() => {
    const t = document.getElementById("dijit_layout_ContentPane_7_button_title");
    if (t) t.click();
  });
  await sleep(1000);

  const crashResult = await extractGrid(NS, "crashGrid", TIME_RANGE)(page);
  result.crashes = crashResult.items || [];
  console.log(`  Home grid: ${crashResult.count} records (${elapsed(tCrash)}s)`);

  // Now handle inspection popup (it's been loading in parallel)
  if (inspPopupP) {
    const popup = await inspPopupP;
    if (popup) {
      popup.setDefaultTimeout(60000);
      await sleep(5000); // heavy Dojo page (reduced from 8s)

      const fullItems = await popup.evaluate(() => {
        const items = [];
        if (typeof dijit !== "undefined" && dijit.registry) {
          dijit.registry.forEach(function(w) {
            if (w.declaredClass?.includes("DataGrid") && w.store) {
              try { w.store.fetch({ onComplete(f) {
                f.forEach(function(item) {
                  const obj = {};
                  for (const a of w.store.getAttributes(item)) obj[a] = w.store.getValue(item, a);
                  items.push(obj);
                });
              }}); } catch {}
            }
          });
        }
        return items;
      });

      console.log(`  Inspection full report: ${fullItems.length} records`);
      if (fullItems.length > 0 && Object.keys(fullItems[0]).length > Object.keys(result.inspections[0] || {}).length) {
        result.inspections = fullItems;
        console.log(`  Fields: ${Object.keys(fullItems[0]).join(", ")}`);
      }
      await popup.close();
    }
  }
  console.log(`  Inspections done (${elapsed(tInsp)}s)\n`);

  // Open full crash report for all fields — skip if 0 crashes
  if (crashResult.count > 0) {
    console.log("  Opening full crash report...");
    const crashPopupP = new Promise(resolve => {
      const t = setTimeout(() => resolve(null), 12000);
      browser.once("targetcreated", async (target) => {
        clearTimeout(t);
        resolve(target.type() === "page" ? await target.page() : null);
      });
    });

    await page.evaluate((ns) => {
      const fn = window[ns + "viewCrashFullReport"];
      if (fn) fn();
    }, NS);

    const crashPopup = await crashPopupP;
    if (crashPopup) {
      crashPopup.setDefaultTimeout(60000);
      await sleep(5000); // reduced from 8s

      const fullCrashes = await crashPopup.evaluate(() => {
        const items = [];
        if (typeof dijit !== "undefined" && dijit.registry) {
          dijit.registry.forEach(function(w) {
            if (w.declaredClass?.includes("DataGrid") && w.store) {
              try { w.store.fetch({ onComplete(f) {
                f.forEach(function(item) {
                  const obj = {};
                  for (const a of w.store.getAttributes(item)) obj[a] = w.store.getValue(item, a);
                  items.push(obj);
                });
              }}); } catch {}
            }
          });
        }
        return items;
      });

      console.log(`  Full report: ${fullCrashes.length} records`);
      if (fullCrashes.length > 0) {
        result.crashes = fullCrashes;
        console.log(`  Fields: ${Object.keys(fullCrashes[0]).join(", ")}`);
      }
      await crashPopup.close();
    }
  } else {
    console.log("  Skipping crash popup (0 crashes)");
  }
  console.log(`  Crashes done (${elapsed(tCrash)}s)\n`);

  // Step 5: Extract alerts
  console.log("=== Alerts ===");
  const tAlert = Date.now();

  const alertItems = await page.evaluate((alertNs) => {
    const grid = dijit.byId(alertNs + "usdotAlert");
    if (!grid || !grid.store) return [];
    const items = [];
    try {
      grid.store.fetch({
        onComplete(fetched) {
          fetched.forEach(item => {
            const obj = {};
            for (const a of grid.store.getAttributes(item)) {
              obj[a] = grid.store.getValue(item, a);
            }
            items.push(obj);
          });
        },
      });
    } catch (e) { /* grid may be empty */ }
    return items;
  }, ALERT_NS);

  result.alerts = alertItems;
  console.log(`  Records: ${result.alerts.length} (${elapsed(tAlert)}s)\n`);

  // Step 6: Save results
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(result, null, 2), "utf-8");

  console.log("=== Summary ===");
  console.log(`  Inspections: ${result.inspections.length}`);
  console.log(`  Crashes:     ${result.crashes.length}`);
  console.log(`  Alerts:      ${result.alerts.length}`);
  console.log(`  Saved:       ${OUTPUT_FILE}`);
  console.log(`  Total time:  ${elapsed(t0)}s`);

  // Cleanup
  const finalPages = await browser.pages();
  for (let i = 1; i < finalPages.length; i++) await finalPages[i].close();
  await sleep(500);
  await browser.close();
  browserRef = null;

  } catch (e) {
    await closeBrowser();
    throw e;
  }
}

module.exports = { main };

if (require.main === module) {
  main().catch(e => { console.error("FATAL:", e.message); process.exit(1); });
}
