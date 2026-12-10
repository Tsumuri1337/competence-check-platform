const db = require("../db");
const { requirePerson } = require("./people");
const { stratifiedSample } = require("./assessments");

// Диагностика для исследования: короткий тест по всем пяти профстандартам,
// проверяется автоматически, результат виден сразу. Не экзамен: сертификат
// за неё не выдаётся, порогов нет.
//
// Состав: по PER_STANDARD вопросов на стандарт из тренировочного пула,
// стратифицированно по обобщённым трудовым функциям — так в выборку
// попадают функции разных уровней квалификации. Экзаменационный пул не
// используется, чтобы диагностика не раскрывала экзаменационные вопросы.
// Одна попытка на участника: исследованию нужен первый, «чистый» результат.

const PER_STANDARD = 6;
const MAX_ANSWER_MS = 10 * 60 * 1000;

function shuffle(array) {
  const result = array.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

async function drawAssignment() {
  const { rows } = await db.query(
    `SELECT q.id, s.code AS standard, gf.id AS gf_id
     FROM quiz_questions q
     JOIN labor_functions lf ON lf.id = q.labor_function_id
     JOIN generalized_functions gf ON gf.id = lf.generalized_function_id
     JOIN standards s ON s.id = gf.standard_id
     WHERE q.pool = 'practice'`
  );
  const byStandard = new Map();
  for (const r of rows) {
    if (!byStandard.has(r.standard)) byStandard.set(r.standard, new Map());
    const groups = byStandard.get(r.standard);
    if (!groups.has(r.gf_id)) groups.set(r.gf_id, []);
    groups.get(r.gf_id).push(r.id);
  }
  const ids = [];
  for (const groups of byStandard.values()) ids.push(...stratifiedSample(groups, PER_STANDARD));
  return shuffle(ids).map((questionId) => ({ questionId, optionOrder: shuffle([0, 1, 2, 3]) }));
}

async function loadAttempt(personId) {
  const { rows } = await db.query("SELECT * FROM diagnostic_attempts WHERE person_id = $1", [personId]);
  return rows[0] || null;
}

async function questionsFor(assignment) {
  const { rows } = await db.query(
    `SELECT q.id, q.text, q.options, s.code AS standard_code
     FROM quiz_questions q JOIN standards s ON s.id = q.standard_id WHERE q.id = ANY($1)`,
    [assignment.map((a) => a.questionId)]
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return assignment.map(({ questionId, optionOrder }) => {
    const q = byId.get(questionId);
    return { id: q.id, text: q.text, options: optionOrder.map((i) => q.options[i]), standard: q.standard_code };
  });
}

// GET /api/diagnostic — состояние: none | in_progress (с вопросами) | done.
async function getDiagnostic(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const attempt = await loadAttempt(person.id);
  if (!attempt) {
    res.json({ state: "none", questions: PER_STANDARD * 5 });
    return;
  }
  if (attempt.submitted_at) {
    res.json({ state: "done" });
    return;
  }
  res.json({ state: "in_progress", startedAt: attempt.started_at, questions: await questionsFor(attempt.assignment) });
}

// POST /api/diagnostic — начать (или вернуть уже начатую).
async function startDiagnostic(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  if (!person.gender || !person.age) {
    res.status(409).json({ error: "Сначала заполните профиль: пол и возраст нужны для исследования" });
    return;
  }
  let attempt = await loadAttempt(person.id);
  if (!attempt) {
    await db.query("INSERT INTO diagnostic_attempts (person_id, assignment) VALUES ($1, $2) ON CONFLICT (person_id) DO NOTHING", [
      person.id,
      JSON.stringify(await drawAssignment()),
    ]);
    attempt = await loadAttempt(person.id);
  }
  if (attempt.submitted_at) {
    res.status(409).json({ error: "Диагностика уже пройдена", state: "done" });
    return;
  }
  res.status(201).json({ state: "in_progress", startedAt: attempt.started_at, questions: await questionsFor(attempt.assignment) });
}

// POST /api/diagnostic/responses  body: { responses: [{ questionId, selectedIndex, timeMs? }] }
// Пропущенный вопрос считается неверным. Отправить можно один раз.
async function submitDiagnostic(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const { responses } = req.body || {};
  if (!Array.isArray(responses)) {
    res.status(400).json({ error: "responses обязателен и должен быть массивом" });
    return;
  }
  const attempt = await loadAttempt(person.id);
  if (!attempt) {
    res.status(409).json({ error: "Диагностика не начата" });
    return;
  }
  if (attempt.submitted_at) {
    res.status(409).json({ error: "Диагностика уже пройдена" });
    return;
  }

  const given = new Map();
  for (const r of responses) if (r && Number.isInteger(r.questionId)) given.set(r.questionId, r);
  const { rows } = await db.query(
    `SELECT q.id, q.correct_index, s.code AS standard, gf.qualification_level AS level
     FROM quiz_questions q
     JOIN labor_functions lf ON lf.id = q.labor_function_id
     JOIN generalized_functions gf ON gf.id = lf.generalized_function_id
     JOIN standards s ON s.id = gf.standard_id
     WHERE q.id = ANY($1)`,
    [attempt.assignment.map((a) => a.questionId)]
  );
  const meta = new Map(rows.map((r) => [r.id, r]));

  const byStandard = {};
  const byLevel = {};
  const add = (bucket, key, ok) => {
    bucket[key] = bucket[key] || { correct: 0, total: 0 };
    bucket[key].total += 1;
    if (ok) bucket[key].correct += 1;
  };
  const records = [];
  let correct = 0;
  for (const { questionId, optionOrder } of attempt.assignment) {
    const m = meta.get(questionId);
    const r = given.get(questionId);
    const shown = r && Number.isInteger(r.selectedIndex) && r.selectedIndex >= 0 && r.selectedIndex < optionOrder.length ? r.selectedIndex : null;
    const canonical = shown === null ? null : optionOrder[shown];
    const ok = canonical !== null && canonical === m.correct_index;
    if (ok) correct += 1;
    add(byStandard, m.standard, ok);
    add(byLevel, String(m.level), ok);
    const t = r && Number.isFinite(r.timeMs) && r.timeMs >= 0 ? Math.min(Math.round(r.timeMs), MAX_ANSWER_MS) : null;
    records.push([questionId, canonical, ok, t]);
  }
  const total = attempt.assignment.length;
  const percent = Math.round((correct / total) * 100);

  const done = await db.transaction(async (client) => {
    const locked = await client.query("SELECT submitted_at FROM diagnostic_attempts WHERE id = $1 FOR UPDATE", [attempt.id]);
    if (locked.rows[0].submitted_at) return false;
    for (const [questionId, selected, ok, t] of records) {
      await client.query(
        "INSERT INTO diagnostic_responses (attempt_id, question_id, selected_index, is_correct, time_ms) VALUES ($1, $2, $3, $4, $5)",
        [attempt.id, questionId, selected, ok, t]
      );
    }
    await client.query(
      "UPDATE diagnostic_attempts SET submitted_at = now(), correct = $1, total = $2, percent = $3, breakdown = $4 WHERE id = $5",
      [correct, total, percent, JSON.stringify({ byStandard, byLevel }), attempt.id]
    );
    return true;
  });
  if (!done) {
    res.status(409).json({ error: "Диагностика уже пройдена" });
    return;
  }
  res.json({ correct, total, percent });
}

const pct = (b) => (b && b.total ? Math.round((b.correct / b.total) * 100) : null);

// GET /api/diagnostic/result — свой результат по стандартам и уровням
// квалификации рядом со средним по всем участникам.
async function getDiagnosticResult(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const attempt = await loadAttempt(person.id);
  if (!attempt || !attempt.submitted_at) {
    res.status(409).json({ error: "Диагностика ещё не пройдена" });
    return;
  }
  const [standards, all] = await Promise.all([
    db.query("SELECT code, title FROM standards ORDER BY code"),
    db.query("SELECT percent, breakdown FROM diagnostic_attempts WHERE submitted_at IS NOT NULL"),
  ]);
  const average = (pick) => {
    const vals = all.rows.map(pick).filter((v) => v !== null && v !== undefined);
    return vals.length ? Math.round(vals.reduce((s, v) => s + v, 0) / vals.length) : null;
  };
  const mine = attempt.breakdown;
  res.json({
    correct: attempt.correct,
    total: attempt.total,
    percent: attempt.percent,
    submittedAt: attempt.submitted_at,
    participants: all.rows.length,
    averagePercent: average((r) => r.percent),
    byStandard: standards.rows.map((s) => ({
      code: s.code,
      title: s.title,
      correct: (mine.byStandard[s.code] || {}).correct || 0,
      total: (mine.byStandard[s.code] || {}).total || 0,
      percent: pct(mine.byStandard[s.code]),
      averagePercent: average((r) => pct(r.breakdown.byStandard[s.code])),
    })),
    byLevel: Object.keys(mine.byLevel)
      .sort()
      .map((level) => ({ level: Number(level), ...mine.byLevel[level], percent: pct(mine.byLevel[level]) })),
  });
}

module.exports = { getDiagnostic, startDiagnostic, submitDiagnostic, getDiagnosticResult, PER_STANDARD };
