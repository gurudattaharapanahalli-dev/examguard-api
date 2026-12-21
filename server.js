const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const { v4: uuidv4 } = require("uuid");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

// Connect to Neon PostgreSQL using Render's DATABASE_URL environment variable
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const PENALTIES = {
  TAB_SWITCH: 10,
  WINDOW_BLUR_APP_SWITCH: 12,
  MULTIPLE_FACES: 25,
  NO_FACE_DETECTED: 8,
  LOOKING_AWAY_FROM_SCREEN: 5,
  PHONE_DETECTED: 30,
  DEVTOOLS_SHORTCUT_ATTEMPT: 20,
  MULTIPLE_MONITORS_DETECTED: 15,
  AI_PASTE_BURST: 15
};

// Auto-create database tables & seed demo tenant on startup
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tenants (
      api_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      credits_remaining INTEGER NOT NULL DEFAULT 500
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      tenant_key TEXT REFERENCES tenants(api_key),
      candidate_name TEXT,
      candidate_email TEXT,
      exam_id TEXT,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      status TEXT DEFAULT 'IN_PROGRESS',
      trust_score INTEGER DEFAULT 100
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      penalty INTEGER NOT NULL,
      metadata JSONB DEFAULT '{}',
      snapshot TEXT,
      timestamp TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO tenants (api_key, name, credits_remaining)
    VALUES ('pk_live_demo_12345', 'Acme EdTech', 500)
    ON CONFLICT (api_key) DO NOTHING;
  `);
  console.log("PostgreSQL tables verified & demo tenant ready.");
}

// Middleware: Validate Customer API Key from PostgreSQL
async function authenticateTenant(req, res, next) {
  try {
    const apiKey = req.headers["x-api-key"];
    if (!apiKey) return res.status(401).json({ error: "Missing API Key" });

    const { rows } = await pool.query("SELECT * FROM tenants WHERE api_key = $1", [apiKey]);
    const tenant = rows[0];
    if (!tenant) return res.status(401).json({ error: "Invalid API Key" });
    if (tenant.credits_remaining <= 0) return res.status(402).json({ error: "Out of exam credits" });

    req.tenant = tenant;
    req.apiKey = apiKey;
    next();
  } catch (err) {
    console.error("Auth DB error:", err);
    res.status(500).json({ error: "Database connection error" });
  }
}

// Health check route
app.get("/", (req, res) => res.json({ status: "ExamGuard PostgreSQL API Live" }));

// 1. Create a Proctoring Session & Deduct 1 Credit
app.post("/v1/sessions", authenticateTenant, async (req, res) => {
  try {
    const { candidateName, candidateEmail, examId } = req.body;
    const sessionId = "sess_" + uuidv4().slice(0, 8);

    const creditRes = await pool.query(
      "UPDATE tenants SET credits_remaining = credits_remaining - 1 WHERE api_key = $1 RETURNING credits_remaining",
      [req.apiKey]
    );

    await pool.query(
      `INSERT INTO sessions (session_id, tenant_key, candidate_name, candidate_email, exam_id, status, trust_score)
       VALUES ($1, $2, $3, $4, $5, 'IN_PROGRESS', 100)`,
      [sessionId, req.apiKey, candidateName || "Candidate", candidateEmail || "", examId || "EXAM-01"]
    );

    res.json({
      sessionId,
      trustScore: 100,
      creditsRemaining: creditRes.rows[0].credits_remaining
    });
  } catch (err) {
    console.error("Create session error:", err);
    res.status(500).json({ error: "Failed to create session" });
  }
});

// 2. Ingest Violation Event + Snapshot
app.post("/v1/sessions/:sessionId/events", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { eventType, metadata, snapshotBase64 } = req.body;
    const penalty = PENALTIES[eventType] || 5;

    const sessionRes = await pool.query(
      "UPDATE sessions SET trust_score = GREATEST(0, trust_score - $1) WHERE session_id = $2 RETURNING trust_score",
      [penalty, sessionId]
    );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: "Session not found" });
    }

    const eventId = uuidv4().slice(0, 8);
    await pool.query(
      `INSERT INTO events (id, session_id, event_type, penalty, metadata, snapshot)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [eventId, sessionId, eventType, penalty, JSON.stringify(metadata || {}), snapshotBase64 || null]
    );

    res.json({ ok: true, updatedTrustScore: sessionRes.rows[0].trust_score });
  } catch (err) {
    console.error("Event ingest error:", err);
    res.status(500).json({ error: "Failed to record event" });
  }
});

// 3. Complete Session
app.post("/v1/sessions/:sessionId/complete", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { rows } = await pool.query(
      `UPDATE sessions SET status = 'COMPLETED', ended_at = NOW()
       WHERE session_id = $1 RETURNING session_id, trust_score`,
      [sessionId]
    );

    if (rows.length === 0) return res.status(404).json({ error: "Session not found" });
    res.json({ sessionId: rows[0].session_id, finalTrustScore: rows[0].trust_score });
  } catch (err) {
    console.error("Complete session error:", err);
    res.status(500).json({ error: "Failed to complete session" });
  }
});

// 4. Fetch Admin Report for a Tenant
app.get("/v1/admin/sessions", authenticateTenant, async (req, res) => {
  try {
    const sessionsRes = await pool.query(
      "SELECT * FROM sessions WHERE tenant_key = $1 ORDER BY started_at ASC",
      [req.apiKey]
    );
    const eventsRes = await pool.query(
      `SELECT e.* FROM events e
       JOIN sessions s ON e.session_id = s.session_id
       WHERE s.tenant_key = $1 ORDER BY e.timestamp ASC`,
      [req.apiKey]
    );

    const eventsBySession = {};
    for (const ev of eventsRes.rows) {
      if (!eventsBySession[ev.session_id]) eventsBySession[ev.session_id] = [];
      eventsBySession[ev.session_id].push({
        id: ev.id,
        eventType: ev.event_type,
        penalty: ev.penalty,
        metadata: ev.metadata,
        snapshot: ev.snapshot,
        timestamp: ev.timestamp
      });
    }

    const formattedSessions = sessionsRes.rows.map((s) => ({
      sessionId: s.session_id,
      tenantKey: s.tenant_key,
      candidateName: s.candidate_name,
      candidateEmail: s.candidate_email,
      examId: s.exam_id,
      startedAt: s.started_at,
      endedAt: s.ended_at,
      status: s.status,
      trustScore: s.trust_score,
      events: eventsBySession[s.session_id] || []
    }));

    res.json({
      tenant: req.tenant.name,
      credits: req.tenant.credits_remaining,
      sessions: formattedSessions
    });
  } catch (err) {
    console.error("Admin fetch error:", err);
    res.status(500).json({ error: "Failed to load sessions" });
  }
});

const PORT = process.env.PORT || 8000;
initDB()
  .then(() => {
    app.listen(PORT, () => console.log(`ExamGuard Commercial API (PostgreSQL) running on port ${PORT}`));
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
