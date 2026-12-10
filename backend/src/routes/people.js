const db = require("../db");
const { encrypt, decrypt, emailBlindIndex, ipHash } = require("../lib/pii");
const { normalizeCode, formatCode } = require("../lib/participantCodes");
const { hashPassword, verifyPassword, generateSessionToken, hashToken, validatePasswordStrength, MAX_PASSWORD_LENGTH } = require("../lib/auth");
const { setSessionCookie, clearSessionCookie, PERSON_SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } = require("../lib/cookies");
const { recentFailures, WINDOW_MINUTES, MAX_FAILS_PER_EMAIL, MAX_FAILS_PER_IP } = require("./auth");
const { programBySlug, publicProgram } = require("../lib/programs");
const { certificateView } = require("../lib/issuedCertificates");
const { stageOf, deadlineOf, failIfOverdue } = require("../lib/attempts");
const { validateProfile, profileView } = require("../lib/profile");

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

// Ограничения по адресу. Неудачные попытки ввести код считаются в
// login_attempts (ключ 'code-ip:<hmac>'), регистрации по кодам — в
// signup_ip_log. Сам IP нигде не хранится. Лимит регистраций можно
// поменять переменной SIGNUPS_PER_IP_HOUR (например, для большой аудитории
// за одним NAT).
const MAX_CODE_FAILS_PER_IP = 20;
function signupsPerIpHour() {
  const v = process.env.SIGNUPS_PER_IP_HOUR;
  return v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : 40;
}

async function codeAttemptsBlocked(req, res) {
  if ((await recentFailures(`code-ip:${ipHash(req.ip)}`)) < MAX_CODE_FAILS_PER_IP) return false;
  res.set("Retry-After", String(WINDOW_MINUTES * 60));
  res.status(429).json({ error: `Слишком много неверных кодов. Повторите через ${WINDOW_MINUTES} минут.` });
  return true;
}

async function signupsBlocked(req, res) {
  await db.query("DELETE FROM signup_ip_log WHERE at < now() - interval '1 day'");
  const { rows } = await db.query("SELECT count(*)::int AS n FROM signup_ip_log WHERE ip_hash = $1 AND at > now() - interval '1 hour'", [ipHash(req.ip)]);
  if (rows[0].n < signupsPerIpHour()) return false;
  res.set("Retry-After", "3600");
  res.status(429).json({ error: "С этого адреса уже зарегистрировалось много участников. Повторите через час." });
  return true;
}

async function findCode(input) {
  const code = normalizeCode(input);
  if (!code) return null;
  const { rows } = await db.query(
    `SELECT c.id, c.code, c.person_id, c.used_at, c.invite_id, i.label, i.active
     FROM participant_codes c JOIN invites i ON i.id = c.invite_id WHERE c.code = $1`,
    [code]
  );
  return rows[0] || null;
}

// POST /api/people/code  body: { code }
// Вход по личному коду. Новый код: { state: "new", label } — дальше форма
// профиля. Уже использованный: участник входит в свою учётную запись,
// { state: "returning" }.
async function enterCode(req, res) {
  if (await codeAttemptsBlocked(req, res)) return;
  const found = await findCode((req.body || {}).code);
  if (!found || (!found.used_at && !found.active)) {
    await db.query("INSERT INTO login_attempts (key) VALUES ($1)", [`code-ip:${ipHash(req.ip)}`]);
    res.status(404).json({ error: "Код не найден или больше не действует. Проверьте, как он написан." });
    return;
  }
  if (found.person_id) {
    await createSession(res, found.person_id);
    res.json({ state: "returning" });
    return;
  }
  if (found.used_at) {
    res.status(410).json({ error: "Этот код уже использован." });
    return;
  }
  res.json({ state: "new", label: found.label, code: formatCode(found.code) });
}

// POST /api/people/register
// body: { email, password, consent, fullName?, hideName?, participantCode?, researchConsent?,
//         gender, age, status, studyYear?, educationLevel, educationField, ibExperience,
//         hasCertifications? }
// С личным кодом это участие в исследовании: email и пароль не нужны, вместо
// ФИО необязательное имя, нужно только согласие на использование обезличенных
// ответов. Код при этом расходуется. Без кода это обычная регистрация для
// сертификата: email, пароль и согласие на обработку ПДн. Пол, возраст и
// профиль обязательны в обоих случаях.
async function register(req, res) {
  const body = req.body || {};
  const { fullName, email, password, consent, hideName, researchConsent, participantCode, inviteCode } = body;
  const research = participantCode !== undefined && participantCode !== null && participantCode !== "";
  const { problems, profile } = validateProfile(body);
  const name = typeof fullName === "string" ? fullName.trim() : "";
  if (inviteCode && !research) problems.push("для участия в исследовании нужен личный код");
  if (research) {
    // Имя участник указывает по желанию (hideName: false); тогда его видит
    // организатор рядом с кодом. В статистику и выгрузку оно не попадает.
    if (hideName === false && name.length < 2) problems.unshift("укажите имя или выберите «Анонимно»");
    if (researchConsent !== true) problems.push("нужно согласие на участие в исследовании");
  } else {
    if (name && name.length < 3) problems.unshift("ФИО слишком короткое, или оставьте поле пустым");
    if (!email || typeof email !== "string" || !EMAIL_RE.test(email.trim())) problems.unshift("некорректный email");
    const weakness = validatePasswordStrength(password);
    if (weakness) problems.push(weakness.toLowerCase());
    if (consent !== true) problems.push("нужно согласие на обработку персональных данных");
  }
  if (problems.length) {
    res.status(400).json({ error: problems.join("; ") });
    return;
  }

  if (research) {
    if (await codeAttemptsBlocked(req, res)) return;
    if (await signupsBlocked(req, res)) return;
  }
  const emailHash = research ? null : emailBlindIndex(email);
  if (emailHash) {
    const existing = await db.query("SELECT id FROM people WHERE email_hash = $1", [emailHash]);
    if (existing.rows[0]) {
      res.status(409).json({ error: "Этот email уже зарегистрирован, войдите в личный кабинет" });
      return;
    }
  }

  const storedName = research && hideName !== false ? "" : name;
  const values = (inviteId) => [
    storedName ? encrypt(storedName.slice(0, 200)) : null,
    research ? null : encrypt(email.trim()),
    emailHash,
    research ? null : hashPassword(password),
    research ? hideName !== false : hideName === true, // в исследовании по умолчанию анонимно
    researchConsent === true ? new Date() : null,
    inviteId,
    profile.gender,
    profile.age,
    profile.status,
    profile.study_year,
    profile.education_level,
    profile.education_field,
    profile.ib_experience,
    profile.learning_sources,
    profile.has_certifications,
  ];
  const INSERT = `INSERT INTO people (full_name, email, email_hash, password_hash, consent_at, hide_name, research_consent_at, invite_id,
       gender, age, status, study_year, education_level, education_field, ib_experience, learning_sources, has_certifications)
     VALUES ($1, $2, $3, $4, now(), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`;

  let personId;
  if (research) {
    // Код расходуется в той же транзакции, что создаёт участника: два
    // одновременных запроса с одним кодом не создадут двух учётных записей.
    personId = await db.transaction(async (client) => {
      const claimed = await client.query(
        `UPDATE participant_codes c SET used_at = now() FROM invites i
         WHERE c.code = $1 AND c.used_at IS NULL AND i.id = c.invite_id AND i.active
         RETURNING c.id, c.invite_id`,
        [normalizeCode(participantCode)]
      );
      if (!claimed.rows[0]) return null;
      const { rows } = await client.query(INSERT, values(claimed.rows[0].invite_id));
      await client.query("UPDATE participant_codes SET person_id = $1 WHERE id = $2", [rows[0].id, claimed.rows[0].id]);
      await client.query("INSERT INTO signup_ip_log (ip_hash) VALUES ($1)", [ipHash(req.ip)]);
      return rows[0].id;
    });
    if (!personId) {
      await db.query("INSERT INTO login_attempts (key) VALUES ($1)", [`code-ip:${ipHash(req.ip)}`]);
      res.status(409).json({ error: "Код не найден или уже использован" });
      return;
    }
  } else {
    personId = (await db.query(INSERT, values(null))).rows[0].id;
  }
  await createSession(res, personId);
  res.status(201).json({ id: personId, fullName: storedName || null, email: research ? null : email.trim(), research });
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

// GET /api/people/me — профиль, попытки, сертификаты и диагностика участника.
async function me(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const [attempts, certificates, diagnostic, code] = await Promise.all([
    listAttempts(person.id),
    db.query("SELECT * FROM issued_certificates WHERE person_id = $1 ORDER BY issued_at DESC", [person.id]),
    db.query("SELECT started_at, submitted_at, percent FROM diagnostic_attempts WHERE person_id = $1", [person.id]),
    db.query("SELECT code FROM participant_codes WHERE person_id = $1", [person.id]),
  ]);
  const d = diagnostic.rows[0];
  res.json({
    id: person.id,
    fullName: person.full_name ? decrypt(person.full_name) : null,
    hideName: person.hide_name,
    email: decrypt(person.email),
    profile: profileView(person),
    research: Boolean(person.research_consent_at),
    participantCode: code.rows[0] ? formatCode(code.rows[0].code) : null,
    diagnostic: d ? { state: d.submitted_at ? "done" : "in_progress", percent: d.percent, submittedAt: d.submitted_at } : { state: "none" },
    attempts,
    certificates: certificates.rows.map(certificateView),
  });
}

// PATCH /api/people/me  body: { fullName?, hideName? } — имя можно добавить
// позже (оно нужно для сертификата) и в любой момент скрыть.
async function updateMe(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const { fullName, hideName } = req.body || {};
  const sets = [];
  const args = [];
  if (fullName !== undefined) {
    const name = typeof fullName === "string" ? fullName.trim() : "";
    if (name && name.length < 3) {
      res.status(400).json({ error: "ФИО слишком короткое" });
      return;
    }
    if (!name) {
      const open = await db.query("SELECT 1 FROM assessments WHERE person_id = $1 AND result IS NULL LIMIT 1", [person.id]);
      if (open.rows[0]) {
        res.status(409).json({ error: "Пока идёт экзамен на сертификат, ФИО удалить нельзя" });
        return;
      }
    }
    // ФИО в уже выданном сертификате не меняется — оно записано в момент выдачи.
    args.push(name ? encrypt(name.slice(0, 200)) : null);
    sets.push(`full_name = $${args.length}`);
  }
  if (hideName !== undefined) {
    args.push(hideName === true);
    sets.push(`hide_name = $${args.length}`);
  }
  if (!sets.length) {
    res.status(400).json({ error: "Нечего изменять" });
    return;
  }
  args.push(person.id);
  await db.query(`UPDATE people SET ${sets.join(", ")} WHERE id = $${args.length}`, args);
  res.json({ ok: true });
}

// Как участник показывается эксперту: имя — только если оно есть и не скрыто.
function displayName(row) {
  if (row.full_name && !row.hide_name) return decrypt(row.full_name);
  return `Участник №${row.person_id || row.id}`;
}

module.exports = { register, enterCode, login, logout, me, updateMe, displayName, resolvePersonFromSession, requirePerson, attemptView };
