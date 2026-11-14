const db = require("../db");
const { requirePerson } = require("./people");
const { programBySlug, programScope } = require("../lib/programs");

// Тренировка: вопросы из открытого пула ('practice') с немедленным
// разбором ответа. В экзамен эти вопросы не попадают (см. schema.sql,
// quiz_questions.pool), поэтому показывать верный ответ можно.
// По ответам считается готовность участника по темам программы.

const MAX_SESSION = 20;
// Тема считается освоенной при такой доле верных ответов (по последнему
// ответу на каждый вопрос) и хотя бы MIN_ANSWERED отвеченных вопросах.
const READY_SHARE = 0.75;
const MIN_ANSWERED = 3;

function shuffle(array) {
  const result = array.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

async function loadProgram(req, res) {
  const program = programBySlug.get(req.params.slug);
  if (!program) {
    res.status(404).json({ error: "Программа сертификации не найдена" });
    return null;
  }
  return program;
}

// Последний ответ участника на каждый тренировочный вопрос программы.
const LATEST_ANSWERS = `
  SELECT DISTINCT ON (pa.question_id) pa.question_id, pa.is_correct
  FROM practice_answers pa
  WHERE pa.person_id = $1
  ORDER BY pa.question_id, pa.at DESC, pa.id DESC`;

// GET /api/practice/:slug — темы программы: сколько тренировочных вопросов,
// на сколько участник ответил и сколько из них верно; общая готовность.
async function overview(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const program = await loadProgram(req, res);
  if (!program) return;
  const scope = await programScope(program);

  const [topics, totals] = await Promise.all([
    db.query(
      `WITH latest AS (${LATEST_ANSWERS})
       SELECT t.slug, t.title, t.category_title, count(*)::int AS questions,
         count(l.question_id)::int AS answered, count(l.question_id) FILTER (WHERE l.is_correct)::int AS correct
       FROM quiz_questions q
       JOIN quiz_question_topics qt ON qt.quiz_question_id = q.id
       JOIN topics t ON t.id = qt.topic_id
       LEFT JOIN latest l ON l.question_id = q.id
       WHERE q.pool = 'practice' AND q.labor_function_id = ANY($2)
       GROUP BY t.slug, t.title, t.category_title, t.sort_order
       ORDER BY t.sort_order`,
      [person.id, scope.laborFunctionIds]
    ),
    db.query(
      `WITH latest AS (${LATEST_ANSWERS})
       SELECT count(*)::int AS questions, count(l.question_id)::int AS answered,
         count(l.question_id) FILTER (WHERE l.is_correct)::int AS correct
       FROM quiz_questions q LEFT JOIN latest l ON l.question_id = q.id
       WHERE q.pool = 'practice' AND q.labor_function_id = ANY($2)`,
      [person.id, scope.laborFunctionIds]
    ),
  ]);

  const total = totals.rows[0];
  res.json({
    program: { slug: program.slug, code: program.code, title: program.title },
    questions: total.questions,
    answered: total.answered,
    correct: total.correct,
    // Готовность — доля тренировочного банка, на которую участник сейчас отвечает верно.
    readinessPercent: total.questions ? Math.round((total.correct / total.questions) * 100) : 0,
    topics: topics.rows.map((t) => ({
      ...t,
      state: t.answered < Math.min(MIN_ANSWERED, t.questions) ? "new" : t.correct / t.answered >= READY_SHARE ? "ready" : "weak",
    })),
  });
}

// GET /api/practice/:slug/questions?topic=&count= — подборка для сессии.
// Сначала вопросы, на которые участник ещё не отвечал или ответил неверно.
async function questions(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const program = await loadProgram(req, res);
  if (!program) return;
  const scope = await programScope(program);
  const count = Math.max(1, Math.min(MAX_SESSION, Number(req.query.count) || 10));
  const topic = req.query.topic ? String(req.query.topic) : null;

  const { rows } = await db.query(
    `WITH latest AS (${LATEST_ANSWERS})
     SELECT q.id, q.text, q.options, l.is_correct AS last_correct, lf.code AS lf_code, lf.title AS lf_title
     FROM quiz_questions q
     LEFT JOIN labor_functions lf ON lf.id = q.labor_function_id
     LEFT JOIN latest l ON l.question_id = q.id
     WHERE q.pool = 'practice' AND q.labor_function_id = ANY($2)
       AND ($3::text IS NULL OR EXISTS (
         SELECT 1 FROM quiz_question_topics qt JOIN topics t ON t.id = qt.topic_id
         WHERE qt.quiz_question_id = q.id AND t.slug = $3))`,
    [person.id, scope.laborFunctionIds, topic]
  );
  const priority = (r) => (r.last_correct === null ? 0 : r.last_correct === false ? 1 : 2);
  const picked = shuffle(rows)
    .sort((a, b) => priority(a) - priority(b))
    .slice(0, count);
  res.json(
    shuffle(picked).map((q) => {
      const order = shuffle(q.options.map((_, i) => i));
      // optionOrder нужен, чтобы сервер перевёл выбранный индекс в исходный.
      return { id: q.id, text: q.text, options: order.map((i) => q.options[i]), optionOrder: order, laborFunction: q.lf_code ? `${q.lf_code} ${q.lf_title}` : null };
    })
  );
}

// POST /api/practice/answers  body: { questionId, selectedIndex, optionOrder }
// Сохраняет ответ и сразу возвращает разбор: верно ли и какой вариант верный
// (индекс — в том порядке, в каком варианты были показаны).
async function answer(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const { questionId, selectedIndex, optionOrder } = req.body || {};
  const { rows } = await db.query("SELECT id, options, correct_index FROM quiz_questions WHERE id = $1 AND pool = 'practice'", [
    Number(questionId),
  ]);
  const q = rows[0];
  if (!q) {
    res.status(404).json({ error: "Тренировочный вопрос не найден" });
    return;
  }
  const n = q.options.length;
  const order =
    Array.isArray(optionOrder) && optionOrder.length === n && [...optionOrder].sort().every((v, i) => v === i) ? optionOrder : q.options.map((_, i) => i);
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= n) {
    res.status(400).json({ error: "selectedIndex вне диапазона вариантов" });
    return;
  }
  const isCorrect = order[selectedIndex] === q.correct_index;
  await db.query("INSERT INTO practice_answers (person_id, question_id, is_correct) VALUES ($1, $2, $3)", [person.id, q.id, isCorrect]);
  res.json({ correct: isCorrect, correctIndex: order.indexOf(q.correct_index) });
}

module.exports = { overview, questions, answer };
