const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const { v4: uuidv4 } = require("uuid");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

const PENALTIES = {
  TAB_SWITCH: 10, WINDOW_BLUR_APP_SWITCH: 12, MULTIPLE_FACES: 25, NO_FACE_DETECTED: 8,
  LOOKING_AWAY_FROM_SCREEN: 5, PHONE_DETECTED: 30, VOICE_DETECTED: 10,
  DEVTOOLS_SHORTCUT_ATTEMPT: 20, MULTIPLE_MONITORS_DETECTED: 15, AI_PASTE_BURST: 15
};

async function initDB() {
  const adminEmail = (process.env.ADMIN_EMAIL || "admin@examguard.com").trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || "ExamGuard@2026";
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tenants (api_key TEXT PRIMARY KEY, name TEXT NOT NULL, credits_remaining INTEGER NOT NULL DEFAULT 500);
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS admin_email TEXT;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS admin_password TEXT;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS admin_token TEXT;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS proctor_rules JSONB DEFAULT NULL;
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY, tenant_key TEXT REFERENCES tenants(api_key),
      candidate_name TEXT, candidate_email TEXT, exam_id TEXT,
      started_at TIMESTAMPTZ DEFAULT NOW(), ended_at TIMESTAMPTZ,
      status TEXT DEFAULT 'IN_PROGRESS', trust_score INTEGER DEFAULT 100
    );
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reviewer_verdict TEXT DEFAULT 'PENDING';
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reviewer_note TEXT DEFAULT '';
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_type TEXT NOT NULL, penalty INTEGER NOT NULL, metadata JSONB DEFAULT '{}',
      snapshot TEXT, timestamp TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(
    `INSERT INTO tenants (api_key, name, credits_remaining, admin_email, admin_password)
     VALUES ('pk_live_demo_12345', 'Acme EdTech', 500, $1, $2)
     ON CONFLICT (api_key) DO UPDATE SET admin_email = EXCLUDED.admin_email, admin_password = EXCLUDED.admin_password`,
    [adminEmail, adminPassword]
  );
  console.log("PostgreSQL tables verified & admin controls ready.");
}

async function authenticateTenant(req, res, next) {
  try {
    const apiKey = req.headers["x-api-key"];
    if (!apiKey) return res.status(401).json({ error: "Missing API Key" });
    const { rows } = await pool.query("SELECT * FROM tenants WHERE api_key = $1", [apiKey]);
    if (!rows[0]) return res.status(401).json({ error: "Invalid API Key" });
    if (rows[0].credits_remaining <= 0) return res.status(402).json({ error: "Out of exam credits" });
    req.tenant = rows[0]; req.apiKey = apiKey; next();
  } catch (err) { res.status(500).json({ error: "Database error" }); }
}

async function authenticateAdmin(req, res, next) {
  try {
    const h = req.headers["authorization"] || "";
    const token = h.startsWith("Bearer ") ? h.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: "Unauthorized" });
    const { rows } = await pool.query("SELECT * FROM tenants WHERE admin_token = $1", [token]);
    if (!rows[0]) return res.status(401).json({ error: "Session expired" });
    req.tenant = rows[0]; req.apiKey = rows[0].api_key; next();
  } catch (err) { res.status(500).json({ error: "Auth error" }); }
}

app.get("/", (req, res) => res.json({ status: "ExamGuard PostgreSQL API Live" }));

app.post("/v1/admin/login", async (req, res) => {
  try {
    const email = (req.body.email || "").trim().toLowerCase();
    const { rows } = await pool.query("SELECT * FROM tenants WHERE admin_email = $1 AND admin_password = $2", [email, req.body.password || ""]);
    if (!rows[0]) return res.status(401).json({ error: "Invalid admin email or password" });
    const token = "adm_" + uuidv4().replace(/-/g, "");
    await pool.query("UPDATE tenants SET admin_token = $1 WHERE api_key = $2", [token, rows[0].api_key]);
    res.json({ token, tenant: rows[0].name, credits: rows[0].credits_remaining });
  } catch (err) { res.status(500).json({ error: "Login failed" }); }
});

app.post("/v1/admin/logout", authenticateAdmin, async (req, res) => {
  await pool.query("UPDATE tenants SET admin_token = NULL WHERE api_key = $1", [req.apiKey]);
  res.json({ ok: true });
});

app.post("/v1/sessions", authenticateTenant, async (req, res) => {
  try {
    const { candidateName, candidateEmail, examId } = req.body;
    const sessionId = "sess_" + uuidv4().slice(0, 8);
    const creditRes = await pool.query("UPDATE tenants SET credits_remaining = credits_remaining - 1 WHERE api_key = $1 RETURNING credits_remaining", [req.apiKey]);
    await pool.query(
      "INSERT INTO sessions (session_id, tenant_key, candidate_name, candidate_email, exam_id, status, trust_score) VALUES ($1, $2, $3, $4, $5, 'IN_PROGRESS', 100)",
      [sessionId, req.apiKey, candidateName || "Candidate", candidateEmail || "", examId || "EXAM-01"]
    );
    const activeRules = buildTenantRules(req.tenant.proctor_rules);
    res.json({ sessionId, trustScore: 100, creditsRemaining: creditRes.rows[0].credits_remaining, rules: activeRules });
  } catch (err) { res.status(500).json({ error: "Failed to create session" }); }
});

app.post("/v1/sessions/:sessionId/events", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { eventType, metadata, snapshotBase64 } = req.body;

    const tenantRes = await pool.query(
      "SELECT t.proctor_rules FROM sessions s JOIN tenants t ON s.tenant_key = t.api_key WHERE s.session_id = $1",
      [sessionId]
    );
    if (!tenantRes.rows[0]) return res.status(404).json({ error: "Session not found" });

    const rules = buildTenantRules(tenantRes.rows[0].proctor_rules);
    const rule = rules[eventType] || { enabled: true, penalty: PENALTIES[eventType] || 5 };
    if (!rule.enabled) return res.json({ ok: true, ignored: true });

    const penalty = Number(rule.penalty) || 0;
    const sessionRes = await pool.query(
      "UPDATE sessions SET trust_score = GREATEST(0, trust_score - $1) WHERE session_id = $2 RETURNING trust_score, status",
      [penalty, sessionId]
    );

    await pool.query(
      "INSERT INTO events (id, session_id, event_type, penalty, metadata, snapshot) VALUES ($1, $2, $3, $4, $5, $6)",
      [uuidv4().slice(0, 8), sessionId, eventType, penalty, JSON.stringify(metadata || {}), snapshotBase64 || null]
    );
    res.json({ ok: true, updatedTrustScore: sessionRes.rows[0].trust_score, terminated: sessionRes.rows[0].status === "TERMINATED" });
  } catch (err) { res.status(500).json({ error: "Failed to record event" }); }
});


app.post("/v1/sessions/:sessionId/complete", async (req, res) => {
  try {
    const { rows } = await pool.query("UPDATE sessions SET status = 'COMPLETED', ended_at = NOW() WHERE session_id = $1 RETURNING session_id, trust_score", [req.params.sessionId]);
    if (!rows[0]) return res.status(404).json({ error: "Session not found" });
    res.json({ sessionId: rows[0].session_id, finalTrustScore: rows[0].trust_score });
  } catch (err) { res.status(500).json({ error: "Failed to complete session" }); }
});

app.get("/v1/sessions/:sessionId/status", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT status, reviewer_note FROM sessions WHERE session_id = $1", [req.params.sessionId]);
    if (!rows[0]) return res.status(404).json({ error: "Not found" });
    res.json({ terminated: rows[0].status === "TERMINATED", note: rows[0].reviewer_note || "" });
  } catch (err) { res.status(500).json({ error: "Status check failed" }); }
});

app.get("/v1/admin/sessions", authenticateAdmin, async (req, res) => {
  try {
    const sessionsRes = await pool.query("SELECT * FROM sessions WHERE tenant_key = $1 ORDER BY started_at ASC", [req.apiKey]);
    const eventsRes = await pool.query("SELECT e.* FROM events e JOIN sessions s ON e.session_id = s.session_id WHERE s.tenant_key = $1 ORDER BY e.timestamp ASC", [req.apiKey]);
    const bySession = {};
    for (const ev of eventsRes.rows) {
      if (!bySession[ev.session_id]) bySession[ev.session_id] = [];
      bySession[ev.session_id].push({ id: ev.id, eventType: ev.event_type, penalty: ev.penalty, metadata: ev.metadata, snapshot: ev.snapshot, timestamp: ev.timestamp });
    }
    res.json({
      tenant: req.tenant.name,
      credits: req.tenant.credits_remaining,
      sessions: sessionsRes.rows.map(s => ({
        sessionId: s.session_id, tenantKey: s.tenant_key, candidateName: s.candidate_name,
        candidateEmail: s.candidate_email, examId: s.exam_id, startedAt: s.started_at,
        endedAt: s.ended_at, status: s.status, trustScore: s.trust_score,
        verdict: s.reviewer_verdict || "PENDING", reviewerNote: s.reviewer_note || "",
        events: bySession[s.session_id] || []
      }))
    });
  } catch (err) { res.status(500).json({ error: "Failed to load sessions" }); }
});

app.patch("/v1/admin/sessions/:sessionId/verdict", authenticateAdmin, async (req, res) => {
  try {
    const { verdict, reviewerNote } = req.body;
    if (!["APPROVED", "DISQUALIFIED", "FORCE_TERMINATED"].includes(verdict)) return res.status(400).json({ error: "Invalid verdict" });
    const newStatus = verdict === "FORCE_TERMINATED" ? "TERMINATED" : null;
    const { rows } = await pool.query(
      "UPDATE sessions SET reviewer_verdict = $1, reviewer_note = $2, status = COALESCE($3, status), ended_at = CASE WHEN $3 = 'TERMINATED' THEN NOW() ELSE ended_at END WHERE session_id = $4 AND tenant_key = $5 RETURNING session_id",
      [verdict, reviewerNote || "", newStatus, req.params.sessionId, req.apiKey]
    );
    if (!rows[0]) return res.status(404).json({ error: "Session not found" });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: "Failed to update verdict" }); }
});

app.delete("/v1/admin/sessions/:sessionId/events/:eventId", authenticateAdmin, async (req, res) => {
  try {
    const evRes = await pool.query("DELETE FROM events e USING sessions s WHERE e.id = $1 AND e.session_id = $2 AND s.session_id = e.session_id AND s.tenant_key = $3 RETURNING e.penalty", [req.params.eventId, req.params.sessionId, req.apiKey]);
    if (!evRes.rows[0]) return res.status(404).json({ error: "Flag not found" });
    await pool.query("UPDATE sessions SET trust_score = LEAST(100, trust_score + $1) WHERE session_id = $2", [evRes.rows[0].penalty, req.params.sessionId]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: "Failed to dismiss flag" }); }
});

app.delete("/v1/admin/sessions/:sessionId", authenticateAdmin, async (req, res) => {
  try {
    const { rowCount } = await pool.query("DELETE FROM sessions WHERE session_id = $1 AND tenant_key = $2", [req.params.sessionId, req.apiKey]);
if (!rowCount) return res.status(404).json({ error: "Session not found" });
res.json({ ok: true });
} catch (err) { res.status(500).json({ error: "Failed to delete session" }); }
});

function buildTenantRules(savedRules) {
  const merged = {};
  for (const [key, defaultPts] of Object.entries(PENALTIES)) {
    const custom = savedRules && savedRules[key];
    merged[key] = {
      enabled: custom && typeof custom.enabled === "boolean" ? custom.enabled : true,
      penalty: custom && custom.penalty !== undefined ? Number(custom.penalty) : defaultPts
    };
  }
  return merged;
}

app.get("/v1/admin/rules", authenticateAdmin, (req, res) => {
  res.json({ rules: buildTenantRules(req.tenant.proctor_rules) });
});

app.put("/v1/admin/rules", authenticateAdmin, async (req, res) => {
  try {
    const rules = buildTenantRules(req.body.rules);
    await pool.query("UPDATE tenants SET proctor_rules = $1 WHERE api_key = $2", [JSON.stringify(rules), req.apiKey]);
    res.json({ ok: true, rules });
  } catch (err) { res.status(500).json({ error: "Failed to save rules" }); }
});

const PORT = process.env.PORT || 8000;
initDB().then(() => app.listen(PORT, () => console.log(`ExamGuard API running on port ${PORT}`))).catch(err => { console.error(err); process.exit(1); });
