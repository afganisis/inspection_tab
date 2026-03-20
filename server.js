/**
 * FMCSA Portal API Server
 *
 * Endpoints:
 *   POST   /api/session       — Create session (login via Puppeteer + Login.gov)
 *   GET    /api/session        — Check session status
 *   DELETE /api/session        — Destroy session
 *   GET    /api/portal/data    — Extract inspections, crashes, alerts
 *   GET    /api/codes/:user    — Check remaining backup codes
 *   GET    /api/health         — Health check
 *
 * Start:  node server.js
 * Docs:   http://localhost:4001/docs
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const swaggerUi = require("swagger-ui-express");
const rateLimit = require("express-rate-limit");

const {
  createSession,
  destroySession,
  getSessionStatus,
  loadPasswords,
  getPassword,
  loadCodes,
} = require("./fmcsa");

const { main: extractAll } = require("./extract-all");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "100kb" }));

// -- Security headers --------------------------------------------------------

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:"
  );
  res.removeHeader("X-Powered-By");
  next();
});

// -- Response time header ----------------------------------------------------

app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  const origJson = res.json.bind(res);
  res.json = function (body) {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    res.setHeader("X-Response-Time", `${ms.toFixed(1)}ms`);
    return origJson(body);
  };
  next();
});

// -- Configuration -----------------------------------------------------------

const API_KEY = process.env.API_KEY || "";
const HOST = process.env.HOST || "127.0.0.1";
const PORT = process.env.PORT || 4001;
const DATA_FILE = path.join(__dirname, "portal_data.json");

if (!API_KEY) {
  console.warn("WARNING: API_KEY is not set. All /api endpoints are unprotected.");
  console.warn("  Set API_KEY environment variable before running in production.");
}

if (HOST === "0.0.0.0" && !process.env.BEHIND_HTTPS_PROXY) {
  console.warn("WARNING: Server binding to 0.0.0.0 without HTTPS.");
  console.warn("  Set BEHIND_HTTPS_PROXY=true if using a TLS reverse proxy.");
}

// -- Rate limiters -----------------------------------------------------------

const sessionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: "Too many session requests, try again in 15 minutes" },
});

const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: "Too many requests, slow down" },
});

// -- API Key middleware ------------------------------------------------------

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
  const key = req.headers["x-api-key"];
  if (!key || typeof key !== "string") {
    return res.status(401).json({ error: "Missing API key -- provide x-api-key header" });
  }
  const keyBuf = Buffer.from(key);
  const expectedBuf = Buffer.from(API_KEY);
  if (keyBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(keyBuf, expectedBuf)) {
    return res.status(401).json({ error: "Invalid API key" });
  }
  next();
}

// Health check is unauthenticated (for monitoring/load balancers)
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

app.use("/api", requireApiKey);

// -- Swagger UI --------------------------------------------------------------

const swaggerDoc = JSON.parse(
  fs.readFileSync(path.join(__dirname, "swagger.json"), "utf-8")
);
app.use("/docs", swaggerUi.serve, swaggerUi.setup(swaggerDoc));

// -- Error response helper ---------------------------------------------------

function sendError(res, e) {
  const status = e.status || 500;
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: e.message });
  }
  console.error("[server] Internal error:", e.message);
  res.status(500).json({ error: "Internal server error" });
}

// -- Session endpoints -------------------------------------------------------

app.post("/api/session", sessionLimiter, async (req, res) => {
  const { username, password, backupCode } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "Required fields: username, password. Optional: backupCode" });
  }
  if (typeof username !== "string" || typeof password !== "string" || username.length > 254 || password.length > 500) {
    return res.status(400).json({ error: "Invalid username or password format" });
  }
  if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(username)) {
    return res.status(400).json({ error: "Username must be a valid email address" });
  }
  try {
    const { session, remaining, used2fa } = await createSession(username, password, backupCode);
    res.json({
      message: "Session created",
      username,
      used2fa,
      expiresAt: new Date(session.createdAt + 30 * 60 * 1000).toISOString(),
      cookieCount: session.cookies.length,
      backupCodesRemaining: remaining,
    });
  } catch (e) {
    sendError(res, e);
  }
});

app.get("/api/session", (req, res) => {
  const username = req.query.username;
  if (!username) return res.status(400).json({ error: "Query param required: ?username=user@email.com" });
  res.json(getSessionStatus(username));
});

app.delete("/api/session", (req, res) => {
  const username = req.query.username;
  if (!username) return res.status(400).json({ error: "Query param required: ?username=user@email.com" });
  const had = destroySession(username);
  res.json({ message: had ? "Session destroyed" : "No active session" });
});

// -- Backup codes ------------------------------------------------------------

app.get("/api/codes/:username", sessionLimiter, (req, res) => {
  const username = decodeURIComponent(req.params.username);
  // Validate username looks like an email to prevent path traversal
  if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(username)) {
    return res.status(400).json({ error: "Invalid username format" });
  }
  const codes = loadCodes(username);
  res.json({ username, remaining: codes.length, low: codes.length < 3 });
});

// -- Helper: read cached data ------------------------------------------------

function readCachedData() {
  if (!fs.existsSync(DATA_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  } catch {
    console.error("[server] Failed to parse portal_data.json");
    return null;
  }
}

// -- Individual data endpoints (POST) ----------------------------------------

app.post("/api/inspections", generalLimiter, (req, res) => {
  const data = readCachedData();
  if (!data) return res.status(404).json({ error: "No data. Run GET /api/portal/data?refresh=true first." });
  res.json({
    dot: data.dot,
    company: data.company,
    lastExtraction: data.timestamp,
    count: data.inspections.length,
    oosCount: data.inspections.filter(i => i.status === "OOS").length,
    inspections: data.inspections,
  });
});

app.post("/api/crashes", generalLimiter, (req, res) => {
  const data = readCachedData();
  if (!data) return res.status(404).json({ error: "No data. Run GET /api/portal/data?refresh=true first." });
  res.json({
    dot: data.dot,
    company: data.company,
    lastExtraction: data.timestamp,
    count: data.crashes.length,
    crashes: data.crashes,
  });
});

app.post("/api/alerts", generalLimiter, (req, res) => {
  const data = readCachedData();
  if (!data) return res.status(404).json({ error: "No data. Run GET /api/portal/data?refresh=true first." });
  res.json({
    dot: data.dot,
    company: data.company,
    lastExtraction: data.timestamp,
    count: data.alerts.length,
    alerts: data.alerts,
  });
});

// -- Portal data extraction --------------------------------------------------

let extractionRunning = false;

async function handlePortalData(req, res) {
  const { refresh } = req.query;

  // If not refreshing, return cached data from portal_data.json
  if (!refresh) {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
        return res.json(data);
      }
    } catch { /* fall through to extraction */ }
  }

  // Run extraction
  if (extractionRunning) {
    return res.status(409).json({ error: "Extraction already in progress, try again later" });
  }

  extractionRunning = true;
  try {
    await extractAll();
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
    res.json(data);
  } catch (e) {
    sendError(res, e);
  } finally {
    extractionRunning = false;
  }
}

app.get("/api/portal/data", generalLimiter, handlePortalData);

// -- Portal data by DOT number (future multi-company support) ----------------

app.get("/api/portal/data/:dotNumber", generalLimiter, (req, res) => {
  const { dotNumber } = req.params;
  if (dotNumber !== "3684896") {
    return res.status(404).json({ error: `DOT number ${dotNumber} not found. Currently only 3684896 is supported.` });
  }
  return handlePortalData(req, res);
});

// -- Portal summary ----------------------------------------------------------

app.get("/api/portal/summary", generalLimiter, (req, res) => {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      return res.status(404).json({ error: "No extraction data available. Run GET /api/portal/data?refresh=true first." });
    }
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
    const inspections = data.inspections || [];
    const crashes = data.crashes || [];

    const oosCount = inspections.filter(i => i.status === "OOS").length;

    res.json({
      dot: data.dot,
      company: data.company,
      lastExtraction: data.timestamp,
      inspectionCount: inspections.length,
      crashCount: crashes.length,
      alertCount: (data.alerts || []).length,
      oosCount,
      oosRate: inspections.length > 0
        ? `${((oosCount / inspections.length) * 100).toFixed(1)}%`
        : "0.0%",
    });
  } catch (e) {
    sendError(res, e);
  }
});

// -- 404 catch-all -----------------------------------------------------------

app.use((req, res) => {
  res.status(404).json({
    error: "Not found",
    message: `No route matches ${req.method} ${req.path}`,
    docs: "/docs",
  });
});

// -- Error handlers ----------------------------------------------------------

process.on("uncaughtException", err => {
  console.error("[server] Uncaught exception:", err.message);
  process.exit(1);
});

process.on("unhandledRejection", reason => {
  console.error("[server] Unhandled rejection:", reason);
  process.exit(1);
});

// -- Start -------------------------------------------------------------------

const server = app.listen(PORT, HOST, () => {
  console.log(`API server: http://${HOST}:${PORT}`);
  console.log(`Swagger UI: http://${HOST}:${PORT}/docs`);
});

function gracefulShutdown(signal) {
  console.log(`[server] ${signal} received, shutting down...`);
  server.close(() => {
    console.log("[server] HTTP server closed");
    process.exit(0);
  });
  setTimeout(() => {
    console.error("[server] Forced shutdown after timeout");
    process.exit(1);
  }, 10000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
