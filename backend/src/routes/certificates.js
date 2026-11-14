const db = require("../db");
const { logAccess } = require("../lib/accessLog");
const { requireExpert } = require("./experts");
const { certificateView, normalizeNumber } = require("../lib/issuedCertificates");

// Публичная проверка сертификата по номеру и отзыв сертификата экспертом.

// Номер — секрет достаточной длины (40 бит), но перебор всё равно
// ограничиваем: не больше VERIFY_LIMIT запросов с одного IP за минуту.
const VERIFY_LIMIT = 30;
const VERIFY_WINDOW_MS = 60 * 1000;
const verifyHits = new Map(); // ip -> [timestamps]

function rateLimited(ip) {
  const now = Date.now();
  const hits = (verifyHits.get(ip) || []).filter((t) => now - t < VERIFY_WINDOW_MS);
  hits.push(now);
  verifyHits.set(ip, hits);
  if (verifyHits.size > 10000) verifyHits.clear();
  return hits.length > VERIFY_LIMIT;
}

// GET /api/certificates/:number — без входа: кому выдан, по какой
// программе, когда, действует ли. Email и баллы по частям не раскрываются.
async function verifyCertificate(req, res) {
  if (rateLimited(req.ip)) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "Слишком много запросов — повторите через минуту" });
    return;
  }
  const number = normalizeNumber(req.params.number);
  const { rows } = await db.query("SELECT * FROM issued_certificates WHERE number = $1", [number]);
  if (!rows[0]) {
    res.status(404).json({ error: "Сертификат с таким номером не найден", number });
    return;
  }
  res.json(certificateView(rows[0]));
}

// POST /api/certificates/:number/revoke  body: { reason } — отзыв экспертом
// (например, выявлено нарушение правил экзамена). Запись остаётся и при
// проверке показывается как отозванная.
async function revokeCertificate(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const { reason } = req.body || {};
  if (typeof reason !== "string" || reason.trim().length < 5) {
    res.status(400).json({ error: "Укажите причину отзыва (не короче 5 знаков)" });
    return;
  }
  const number = normalizeNumber(req.params.number);
  const { rows } = await db.query(
    `UPDATE issued_certificates SET revoked_at = now(), revoked_reason = $1, revoked_by = $2
     WHERE number = $3 AND revoked_at IS NULL RETURNING *`,
    [reason.trim().slice(0, 500), expert.id, number]
  );
  if (!rows[0]) {
    res.status(404).json({ error: "Действующий сертификат с таким номером не найден" });
    return;
  }
  await logAccess(expert.id, rows[0].assessment_id, "revoke_certificate");
  res.json(certificateView(rows[0]));
}

module.exports = { verifyCertificate, revokeCertificate };
