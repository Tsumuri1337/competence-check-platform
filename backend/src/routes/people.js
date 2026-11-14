const db = require("../db");
const { encrypt, decrypt, emailBlindIndex } = require("../lib/pii");
const { hashPassword, verifyPassword, generateSessionToken, hashToken, validatePasswordStrength, MAX_PASSWORD_LENGTH } = require("../lib/auth");
const { setSessionCookie, clearSessionCookie, PERSON_SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } = require("../lib/cookies");
const { recentFailures, WINDOW_MINUTES, MAX_FAILS_PER_EMAIL, MAX_FAILS_PER_IP } = require("./auth");
const { programBySlug, publicProgram } = require("../lib/programs");
const { certificateView } = require("../lib/issuedCertificates");
const { stageOf, deadlineOf, failIfOverdue } = require("../lib/attempts");

// Учётные записи участников — тех, кто готовится и сдаёт экзамен.
// Та же модель, что у экспертов (routes/auth.js): scrypt-хэш пароля,
// httpOnly-кука со случайным токеном, на сервере — только sha256 токена,
// блокировка перебора через login_attempts (ключ 'person-email:...').

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DUMMY_HASH = hashPassword("dummy-password-for-timing-equalization");

async function resolvePersonFromSession(req) {
  const token = req.cookies && req.cookies[PERSON_SESSION_COOKIE];
  if (!token) return null;
  const { rows } = await db.query(
    `SELECT p.* FROM person_sessions s JOIN people p ON p.id = s.person_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)]
  );
  return rows[0] || null;
}

async function requirePerson(req, res) {
  const person = await resolvePersonFromSession(req);
  if (!person) {
    res.status(401).json({ error: "Требуется вход в личный кабинет" });
    return null;
  }
  return person;
}

async function createSession(res, personId) {
  await db.query("DELETE FROM person_sessions WHERE expires_at < now()");
  const token = generateSessionToken();
  await db.query("INSERT INTO person_sessions (person_id, token_hash, expires_at) VALUES ($1, $2, $3)", [
    personId,
    hashToken(token),
    new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000),
  ]);
  setSessionCookie(res, token, PERSON_SESSION_COOKIE);
}

// POST /api/people/register  body: { fullName, email, password, consent }
// ФИО попадёт в сертификат — поэтому оно обязательно и задаётся при регистрации.
async function register(req, res) {
  const { fullName, email, password, consent } = req.body || {};
  const problems = [];
  if (!fullName || typeof fullName !== "string" || fullName.trim().length < 3) problems.push("укажите ФИО — оно будет напечатано в сертификате");
  if (!email || typeof email !== "string" || !EMAIL_RE.test(email.trim())) problems.push("некорректный email");
  if (consent !== true) problems.push("нужно согласие на обработку персональных данных и проверку сертификата по номеру");
  const weakness = validatePasswordStrength(password);
  if (weakness) problems.push(weakness.toLowerCase());
  if (problems.length) {
    res.status(400).json({ error: problems.join("; ") });
    return;
  }

  const emailHash = emailBlindIndex(email);
  const existing = await db.query("SELECT id FROM people WHERE email_hash = $1", [emailHash]);
  if (existing.rows[0]) {
    res.status(409).json({ error: "Этот email уже зарегистрирован — войдите в личный кабинет" });
    return;
  }

  const inserted = await db.query(
    `INSERT INTO people (full_name, email, email_hash, password_hash, consent_at)
     VALUES ($1, $2, $3, $4, now()) RETURNING id`,
    [encrypt(fullName.trim().slice(0, 200)), encrypt(email.trim()), emailHash, hashPassword(password)]
  );
  const personId = inserted.rows[0].id;
  await createSession(res, personId);
  res.status(201).json({ id: personId, fullName: fullName.trim(), email: email.trim() });
}

// POST /api/people/login  body: { email, password }
async function login(req, res) {
  const { email, password } = req.body || {};
  if (!email || !password || typeof email !== "string" || typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH) {
    res.status(400).json({ error: "email и пароль обязательны" });
    return;
  }
  const emailKey = `person-email:${email.trim().toLowerCase()}`;
  const ipKey = `ip:${req.ip}`;
  const [emailFails, ipFails] = await Promise.all([recentFailures(emailKey), recentFailures(ipKey)]);
  if (emailFails >= MAX_FAILS_PER_EMAIL || ipFails >= MAX_FAILS_PER_IP) {
    res.set("Retry-After", String(WINDOW_MINUTES * 60));
    res.status(429).json({ error: `Слишком много неудачных попыток входа. Повторите через ${WINDOW_MINUTES} минут.` });
    return;
  }

  const { rows } = await db.query("SELECT id, password_hash FROM people WHERE email_hash = $1", [emailBlindIndex(email)]);
  const person = rows[0];
  const ok = verifyPassword(password, person && person.password_hash ? person.password_hash : DUMMY_HASH) && Boolean(person && person.password_hash);
  if (!ok) {
    await db.query("INSERT INTO login_attempts (key) VALUES ($1), ($2)", [emailKey, ipKey]);
    res.status(401).json({ error: "Неверный email или пароль" });
    return;
  }
  await db.query("DELETE FROM login_attempts WHERE key = $1", [emailKey]);
  await createSession(res, person.id);
  res.json({ id: person.id });
}

// POST /api/people/logout
async function logout(req, res) {
  const token = req.cookies && req.cookies[PERSON_SESSION_COOKIE];
  if (token) await db.query("DELETE FROM person_sessions WHERE token_hash = $1", [hashToken(token)]);
  clearSessionCookie(res, PERSON_SESSION_COOKIE);
  res.json({ ok: true });
}

function attemptView(a) {
  const program = programBySlug.get(a.program_slug);
  return {
    id: a.id,
    program: program ? publicProgram(program) : null,
    stage: stageOf(a),
    result: a.result,
    resultReason: a.result_reason,
    finalScore: a.final_score,
    createdAt: a.created_at,
    finalizedAt: a.finalized_at,
    deadline: deadlineOf(a),
    certificateNumber: a.certificate_number || null,
  };
}

async function listAttempts(personId) {
  const select = `SELECT a.*, c.number AS certificate_number FROM assessments a
     LEFT JOIN issued_certificates c ON c.assessment_id = a.id
     WHERE a.person_id = $1 ORDER BY a.created_at DESC`;
  let { rows } = await db.query(select, [personId]);
  // Попытки с истёкшим таймером закрываются при первом же обращении.
  let changed = false;
  for (const a of rows) if (await failIfOverdue(a)) changed = true;
  if (changed) ({ rows } = await db.query(select, [personId]));
  return rows.map(attemptView);
}

// GET /api/people/me — профиль, попытки и сертификаты участника.
async function me(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const [attempts, certificates] = await Promise.all([
    listAttempts(person.id),
    db.query("SELECT * FROM issued_certificates WHERE person_id = $1 ORDER BY issued_at DESC", [person.id]),
  ]);
  res.json({
    id: person.id,
    fullName: decrypt(person.full_name),
    email: decrypt(person.email),
    attempts,
    certificates: certificates.rows.map(certificateView),
  });
}

module.exports = { register, login, logout, me, resolvePersonFromSession, requirePerson, attemptView };
