const crypto = require("crypto");
const db = require("../db");
const { requireExpert } = require("./experts");
const { OPTIONS, AGE_BANDS, label, ageBand, publicOptions } = require("../lib/profile");
const { generateCode, formatCode } = require("../lib/participantCodes");
const { decrypt } = require("../lib/pii");

// Исследование: группы участников, их личные коды и обезличенная статистика диагностики.
//
// В статистику попадают только участники, давшие согласие на использование
// результатов в исследовании. Имена и email сюда не попадают никогда —
// ни в сводку, ни в выгрузку: строки выгрузки нумеруются по порядку, а не
// идентификаторами из базы.

// Группы с меньшим числом участников показываются без средних: по двум-трём
// результатам выводов не сделать, а один результат легко сопоставить с человеком.
const MIN_GROUP = 3;

// GET /api/profile-options — значения полей профиля для форм.
function profileOptions(req, res) {
  res.json(publicOptions());
}

// GET /api/research/invites — группы с числом кодов, участников и прошедших диагностику.
async function listInvites(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const { rows } = await db.query(
    `SELECT i.id, i.label, i.active, i.created_at,
       (SELECT count(*)::int FROM participant_codes c WHERE c.invite_id = i.id) AS codes,
       count(p.id)::int AS registered,
       count(d.id) FILTER (WHERE d.submitted_at IS NOT NULL)::int AS completed
     FROM invites i
     LEFT JOIN people p ON p.invite_id = i.id
     LEFT JOIN diagnostic_attempts d ON d.person_id = p.id
     GROUP BY i.id ORDER BY i.created_at DESC`
  );
  res.json(rows);
}

// POST /api/research/invites  body: { label } — новая группа участников.
async function createInvite(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const name = typeof (req.body || {}).label === "string" ? req.body.label.trim() : "";
  if (name.length < 2) {
    res.status(400).json({ error: "Укажите название группы, например «БИТ-221»" });
    return;
  }
  const code = crypto.randomBytes(9).toString("base64url");
  const { rows } = await db.query("INSERT INTO invites (code, label, created_by) VALUES ($1, $2, $3) RETURNING *", [
    code,
    name.slice(0, 100),
    expert.id,
  ]);
  res.status(201).json(rows[0]);
}

// POST /api/research/invites/:id/active  body: { active } — включить или выключить
// группу. В выключенной группе новые коды не принимаются; кто уже
// зарегистрировался, по своему коду войти может.
async function setInviteActive(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const { rowCount } = await db.query("UPDATE invites SET active = $1 WHERE id = $2", [req.body && req.body.active === true, Number(req.params.id)]);
  if (!rowCount) {
    res.status(404).json({ error: "Группа не найдена" });
    return;
  }
  res.json({ ok: true });
}

const MAX_CODES_PER_REQUEST = 200;

// GET /api/research/invites/:id/codes — коды группы и их состояние.
// Кому выдан код, система не знает, пока участник сам не укажет имя.
async function listCodes(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const { rows } = await db.query(
    `SELECT c.code, c.used_at, d.submitted_at, d.percent, p.full_name, p.hide_name
     FROM participant_codes c
     LEFT JOIN people p ON p.id = c.person_id
     LEFT JOIN diagnostic_attempts d ON d.person_id = c.person_id
     WHERE c.invite_id = $1 ORDER BY c.id`,
    [Number(req.params.id)]
  );
  // Имя и результат видны организатору только у тех, кто сам решил указать имя.
  res.json(
    rows.map((r) => {
      const named = r.full_name && !r.hide_name;
      return {
        code: formatCode(r.code),
        state: r.submitted_at ? "done" : r.used_at ? "used" : "free",
        name: named ? decrypt(r.full_name) : null,
        percent: named && r.submitted_at ? r.percent : null,
      };
    })
  );
}

// POST /api/research/invites/:id/codes  body: { count } — выпустить новые коды.
async function createCodes(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const count = Number((req.body || {}).count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_CODES_PER_REQUEST) {
    res.status(400).json({ error: `Количество кодов: от 1 до ${MAX_CODES_PER_REQUEST}` });
    return;
  }
  const invite = await db.query("SELECT id FROM invites WHERE id = $1", [Number(req.params.id)]);
  if (!invite.rows[0]) {
    res.status(404).json({ error: "Группа не найдена" });
    return;
  }
  const created = [];
  while (created.length < count) {
    const { rows } = await db.query(
      "INSERT INTO participant_codes (invite_id, code) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code",
      [invite.rows[0].id, generateCode()]
    );
    if (rows[0]) created.push(formatCode(rows[0].code));
  }
  res.status(201).json({ codes: created });
}

// Строки исследования: участники с согласием и пройденной диагностикой.
async function researchRows(inviteId) {
  const args = [];
  let filter = "";
  if (inviteId) {
    args.push(inviteId);
    filter = `AND p.invite_id = $${args.length}`;
  }
  const { rows } = await db.query(
    `SELECT p.gender, p.age, p.status, p.study_year, p.education_level, p.education_field, p.ib_experience,
       p.learning_sources, p.has_certifications, i.label AS invite_label,
       d.percent, d.correct, d.total, d.breakdown, d.submitted_at,
       (SELECT sum(r.time_ms) FROM diagnostic_responses r WHERE r.attempt_id = d.id)::bigint AS total_ms
     FROM people p
     JOIN diagnostic_attempts d ON d.person_id = p.id AND d.submitted_at IS NOT NULL
     LEFT JOIN invites i ON i.id = p.invite_id
     WHERE p.research_consent_at IS NOT NULL ${filter}
     ORDER BY d.submitted_at`,
    args
  );
  return rows;
}

const pct = (b) => (b && b.total ? (b.correct / b.total) * 100 : null);
const mean = (vals) => {
  const v = vals.filter((x) => x !== null && x !== undefined);
  return v.length ? Math.round((v.reduce((s, x) => s + x, 0) / v.length) * 10) / 10 : null;
};

// Средние по группе: общий процент, по стандартам, по уровням квалификации.
function summarize(rows, standards) {
  const n = rows.length;
  if (n < MIN_GROUP) return { n, hidden: true };
  return {
    n,
    percent: mean(rows.map((r) => r.percent)),
    byStandard: Object.fromEntries(standards.map((s) => [s, mean(rows.map((r) => pct(r.breakdown.byStandard[s])))])),
    byLevel: Object.fromEntries(["5", "6", "7", "8"].map((l) => [l, mean(rows.map((r) => pct(r.breakdown.byLevel[l])))])),
  };
}

// Разбивки для сравнения групп.
const DIMENSIONS = [
  ["status", "По статусу", (r) => r.status, OPTIONS.status],
  ["educationField", "По направлению образования", (r) => r.education_field, OPTIONS.educationField],
  ["educationLevel", "По уровню образования", (r) => r.education_level, OPTIONS.educationLevel],
  ["ibExperience", "По опыту работы в ИБ", (r) => r.ib_experience, OPTIONS.ibExperience],
  ["gender", "По полу", (r) => r.gender, OPTIONS.gender],
  ["ageBand", "По возрасту", (r) => ageBand(r.age), AGE_BANDS.map(([, , t]) => [t, t])],
  ["hasCertifications", "Есть сторонние сертификаты", (r) => (r.has_certifications === null ? "unknown" : r.has_certifications ? "yes" : "no"), [["yes", "Да"], ["no", "Нет"], ["unknown", "Не указано"]]],
  ["studyYear", "Студенты по курсам", (r) => (r.status === "student" ? String(r.study_year) : null), [1, 2, 3, 4, 5, 6].map((y) => [String(y), `${y} курс`])],
];

// GET /api/research/summary?invite=<id>
async function summary(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const inviteId = req.query.invite ? Number(req.query.invite) : null;
  const [rows, standards, registered] = await Promise.all([
    researchRows(inviteId),
    db.query("SELECT code, title FROM standards ORDER BY code"),
    db.query(
      `SELECT count(*)::int AS registered,
         count(*) FILTER (WHERE research_consent_at IS NOT NULL)::int AS consented,
         count(d.id) FILTER (WHERE d.submitted_at IS NULL)::int AS in_progress
       FROM people p LEFT JOIN diagnostic_attempts d ON d.person_id = p.id
       ${inviteId ? "WHERE p.invite_id = $1" : ""}`,
      inviteId ? [inviteId] : []
    ),
  ]);
  const codes = standards.rows.map((s) => s.code);
  res.json({
    minGroup: MIN_GROUP,
    standards: standards.rows,
    funnel: { ...registered.rows[0], completed: rows.length },
    overall: summarize(rows, codes),
    dimensions: DIMENSIONS.map(([key, title, pick, options]) => ({
      key,
      title,
      groups: options
        .map(([value, groupTitle]) => ({ value, title: groupTitle, ...summarize(rows.filter((r) => pick(r) === value), codes) }))
        .filter((g) => g.n > 0),
    })),
  });
}

function csvCell(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// GET /api/research/export.csv — обезличенная выгрузка для анализа (Excel:
// разделитель «;», кодировка UTF-8 с BOM).
async function exportCsv(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const [rows, standards] = await Promise.all([researchRows(null), db.query("SELECT code FROM standards ORDER BY code")]);
  const codes = standards.rows.map((s) => s.code);
  const header = [
    "№", "Приглашение", "Пол", "Возраст", "Возрастная группа", "Статус", "Курс", "Уровень образования", "Направление образования",
    "Опыт в ИБ", "Источники знаний", "Сторонние сертификаты", "Верно", "Всего", "Процент",
    ...codes.map((c) => `% ${c}`), "% ур. 5", "% ур. 6", "% ур. 7", "% ур. 8", "Время, мин", "Дата",
  ];
  const lines = [header.map(csvCell).join(";")];
  rows.forEach((r, i) => {
    const lvl = (l) => { const v = pct(r.breakdown.byLevel[l]); return v === null ? "" : Math.round(v); };
    lines.push(
      [
        i + 1,
        r.invite_label || "",
        label("gender", r.gender),
        r.age,
        ageBand(r.age),
        label("status", r.status),
        r.study_year || "",
        label("educationLevel", r.education_level),
        label("educationField", r.education_field),
        label("ibExperience", r.ib_experience),
        (r.learning_sources || []).map((s) => label("learningSources", s)).join(", "),
        r.has_certifications === null ? "" : r.has_certifications ? "да" : "нет",
        r.correct,
        r.total,
        r.percent,
        ...codes.map((c) => { const v = pct(r.breakdown.byStandard[c]); return v === null ? "" : Math.round(v); }),
        lvl("5"), lvl("6"), lvl("7"), lvl("8"),
        r.total_ms ? Math.round(Number(r.total_ms) / 60000) : "",
        new Date(r.submitted_at).toISOString().slice(0, 10),
      ]
        .map(csvCell)
        .join(";")
    );
  });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="research.csv"');
  res.send("﻿" + lines.join("\r\n"));
}

module.exports = { profileOptions, listInvites, createInvite, setInviteActive, listCodes, createCodes, summary, exportCsv, MIN_GROUP };
