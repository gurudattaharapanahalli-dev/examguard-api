const express = require("express");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

const TENANTS = {
  "pk_live_demo_12345": { name: "Acme EdTech", creditsRemaining: 500 }
};
const SESSIONS = {};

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

function authenticateTenant(req, res, next) {
  const apiKey = req.headers["x-api-key"];
  const tenant = TENANTS[apiKey];
  if (!tenant) return res.status(401).json({ error: "Invalid API Key" });
  if (tenant.creditsRemaining <= 0) return res.status(402).json({ error: "Out of exam credits" });
  req.tenant = tenant;
  req.apiKey = apiKey;
  next();
}

app.post("/v1/sessions", authenticateTenant, (req, res) => {
  const { candidateName, candidateEmail, examId } = req.body;
  const sessionId = "sess_" + uuidv4().slice(0, 8);
  req.tenant.creditsRemaining -= 1;

  SESSIONS[sessionId] = {
    sessionId,
    tenantKey: req.apiKey,
    candidateName,
    candidateEmail,
    examId,
    startedAt: new Date().toISOString(),
    status: "IN_PROGRESS",
    trustScore: 100,
    events: []
  };

  res.json({ sessionId, trustScore: 100, creditsRemaining: req.tenant.creditsRemaining });
});

app.post("/v1/sessions/:sessionId/events", (req, res) => {
  const session = SESSIONS[req.params.sessionId];
  if (!session) return res.status(404).json({ error: "Session not found" });

  const { eventType, metadata, snapshotBase64 } = req.body;
  const penalty = PENALTIES[eventType] || 5;
  session.trustScore = Math.max(0, session.trustScore - penalty);

  session.events.push({
    id: uuidv4().slice(0, 6),
    eventType,
    penalty,
    metadata: metadata || {},
    snapshot: snapshotBase64 || null,
    timestamp: new Date().toISOString()
  });

  res.json({ ok: true, updatedTrustScore: session.trustScore });
});

app.post("/v1/sessions/:sessionId/complete", (req, res) => {
  const session = SESSIONS[req.params.sessionId];
  if (!session) return res.status(404).json({ error: "Session not found" });
  session.status = "COMPLETED";
  session.endedAt = new Date().toISOString();
  res.json({ sessionId: session.sessionId, finalTrustScore: session.trustScore });
});

app.get("/v1/admin/sessions", authenticateTenant, (req, res) => {
  const list = Object.values(SESSIONS).filter((s) => s.tenantKey === req.apiKey);
  res.json({ tenant: req.tenant.name, credits: req.tenant.creditsRemaining, sessions: list });
});

const PORT = process.env.PORT || 8000;
app.listen(PORT, () => console.log(`ExamGuard Commercial API running on port ${PORT}`));

