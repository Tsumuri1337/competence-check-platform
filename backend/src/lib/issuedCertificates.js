const crypto = require("crypto");
const { decrypt } = require("./pii");
const { platform, programBySlug, publicProgram } = require("./programs");

// Выданные сертификаты: номер, выдача за успешную попытку, публичный вид.
//
// Номер — <префикс>-<код программы без дефиса>-<8 случайных символов>,
// например PRM-CNSA-7K3F9QXD. Случайная часть — 40 бит из алфавита без
// похожих знаков (нет I, L, O, U), поэтому номер нельзя подобрать перебором
// и удобно продиктовать. Знание номера — единственное, что нужно для
// проверки: так проверяет подлинность любой работодатель без учётной записи.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function randomPart(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

function generateNumber(program) {
  return `${platform.certificatePrefix}-${program.code.replace(/[^A-Z0-9]/gi, "").toUpperCase()}-${randomPart()}`;
}

// Номер в том виде, как его хранит БД: без пробелов, в верхнем регистре,
// с исправлением типичных опечаток (O→0, I/L→1).
function normalizeNumber(input) {
  const parts = String(input || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .split("-");
  if (parts.length < 3) return parts.join("-");
  const tail = parts.pop().replace(/O/g, "0").replace(/[IL]/g, "1");
  return [...parts, tail].join("-");
}

// Выдаёт сертификат за попытку (в транзакции вызывающего). Повторный вызов
// для той же попытки возвращает уже выданный.
async function issueCertificate(client, { assessmentId, personId, program, holderNameEncrypted, score }) {
  const existing = await client.query("SELECT number FROM issued_certificates WHERE assessment_id = $1", [assessmentId]);
  if (existing.rows[0]) return existing.rows[0].number;
  const expiresAt = new Date();
  expiresAt.setFullYear(expiresAt.getFullYear() + program.validityYears);
  for (let attempt = 0; attempt < 5; attempt++) {
    const number = generateNumber(program);
    const inserted = await client.query(
      `INSERT INTO issued_certificates (number, assessment_id, person_id, program_slug, holder_name, score, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (number) DO NOTHING RETURNING number`,
      [number, assessmentId, personId, program.slug, holderNameEncrypted, score, expiresAt]
    );
    if (inserted.rows[0]) return number;
  }
  throw new Error("Не удалось подобрать свободный номер сертификата");
}

function statusOf(row, now = new Date()) {
  if (row.revoked_at) return "revoked";
  if (new Date(row.expires_at) <= now) return "expired";
  return "valid";
}

function certificateView(row) {
  const program = programBySlug.get(row.program_slug);
  return {
    number: row.number,
    status: statusOf(row),
    holderName: decrypt(row.holder_name),
    program: program ? publicProgram(program) : { slug: row.program_slug },
    score: row.score,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    issuer: platform.name,
  };
}

module.exports = { issueCertificate, certificateView, statusOf, normalizeNumber, generateNumber };
