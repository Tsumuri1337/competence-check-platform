const db = require("../db");
const { requirePerson, attemptView } = require("./people");
const { programBySlug, programScope } = require("../lib/programs");
const { computeScore } = require("../lib/scoring");
const { statusOf } = require("../lib/issuedCertificates");
const { deadlineOf, isOverdue, stageOf, failIfOverdue, failIfTheoryBelowThreshold } = require("../lib/attempts");
const { latestAiSummary, participantView } = require("../lib/aiSummary");

// Попытка экзамена со стороны участника: старт, теория (тест с лимитом
// времени), практические задания, результат.
//
// Каждая попытка получает свою случайную выборку из экзаменационного пула
// программы — она делается один раз и сохраняется в assessments
// (quiz_assignment / task_assignment), чтобы обновление страницы показывало
// тот же набор в том же порядке.

function shuffle(array) {
  const result = array.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// Стратифицированная выборка: по кругу берём по одному элементу из каждой
// группы (трудовой функции), пока не наберём size. Так в экзамен попадают
// все трудовые функции программы, а не случайный перекос в одну.
function stratifiedSample(groups, size) {
  const queues = shuffle([...groups.values()].map((ids) => shuffle(ids)));
  const picked = [];
  while (picked.length < size && queues.some((q) => q.length)) {
    for (const q of queues) {
      if (picked.length >= size) break;
      if (q.length) picked.push(q.pop());
    }
  }
  return shuffle(picked);
}

function groupByLaborFunction(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.labor_function_id)) groups.set(r.labor_function_id, []);
    groups.get(r.labor_function_id).push(r.id);
  }
  return groups;
}

const ATTEMPT_COLUMNS =
  "id, person_id, program_slug, status, created_at, quiz_assignment, task_assignment, quiz_started_at, quiz_submitted_at, result, result_reason, final_score, finalized_at";

// Попытка принадлежит вошедшему участнику. Чужая попытка отвечает 404 (а не
// 403), чтобы не подтверждать её существование. Попытка с истёкшим
// таймером закрывается здесь же, до любого действия с ней.
async function loadOwnedAttempt(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return null;
  const load = () => db.query(`SELECT ${ATTEMPT_COLUMNS} FROM assessments WHERE id = $1`, [Number(req.params.id)]);
  let attempt = (await load()).rows[0];
  if (!attempt || attempt.person_id !== person.id) {
    res.status(404).json({ error: "Попытка не найдена" });
    return null;
  }
  if (await failIfOverdue(attempt)) attempt = (await load()).rows[0];
  return attempt;
}

async function ensureQuizAssignment(attempt, program) {
  if (attempt.quiz_assignment) return attempt;
  const scope = await programScope(program);
  const { rows } = await db.query(
    "SELECT id, labor_function_id FROM quiz_questions WHERE pool = 'exam' AND labor_function_id = ANY($1)",
    [scope.laborFunctionIds]
  );
  const questionIds = stratifiedSample(groupByLaborFunction(rows), program.exam.questions);
  const assignment = questionIds.map((questionId) => ({ questionId, optionOrder: shuffle([0, 1, 2, 3]) }));
  // Условие quiz_assignment IS NULL — два одновременных запроса не выдадут
  // две разные выборки и не сдвинут старт таймера.
  await db.query(
    "UPDATE assessments SET quiz_assignment = $1, quiz_started_at = now() WHERE id = $2 AND quiz_assignment IS NULL",
    [JSON.stringify(assignment), attempt.id]
  );
  const { rows: fresh } = await db.query(`SELECT ${ATTEMPT_COLUMNS} FROM assessments WHERE id = $1`, [attempt.id]);
  return fresh[0];
}

async function ensureTaskAssignment(attempt, program) {
  if (attempt.task_assignment) return attempt.task_assignment;
  const scope = await programScope(program);
  const { rows } = await db.query("SELECT id, labor_function_id FROM practical_tasks WHERE labor_function_id = ANY($1)", [
    scope.laborFunctionIds,
  ]);
  const assignment = stratifiedSample(groupByLaborFunction(rows), program.exam.practicalTasks);
  await db.query("UPDATE assessments SET task_assignment = $1 WHERE id = $2 AND task_assignment IS NULL", [
    JSON.stringify(assignment),
    attempt.id,
  ]);
  const { rows: fresh } = await db.query("SELECT task_assignment FROM assessments WHERE id = $1", [attempt.id]);
  return fresh[0].task_assignment;
}

// POST /api/assessments  body: { programSlug } — начать попытку экзамена.
// Одна активная попытка на программу; после несданной — пауза
// retakeCooldownDays; пока действует сертификат программы, пересдача не нужна.
async function startAssessment(req, res) {
  const person = await requirePerson(req, res);
  if (!person) return;
  const { programSlug } = req.body || {};
  const program = programBySlug.get(programSlug);
  if (!program) {
    res.status(404).json({ error: "Программа сертификации не найдена" });
    return;
  }
  if (program.status !== "active") {
    res.status(409).json({ error: "Экзамен по этой программе ещё не открыт" });
    return;
  }
  // Имя напечатают в сертификате — анонимно сдать экзамен на сертификат нельзя.
  if (!person.full_name) {
    res.status(409).json({ error: "Для экзамена на сертификат укажите ФИО в кабинете — оно будет напечатано в сертификате", needName: true });
    return;
  }
  const scope = await programScope(program);
  if (!scope.standardId) {
    res.status(500).json({ error: "Справочник профстандартов не загружен — выполните npm run seed" });
    return;
  }

  const { rows: previous } = await db.query(
    `SELECT ${ATTEMPT_COLUMNS} FROM assessments WHERE person_id = $1 AND program_slug = $2 ORDER BY created_at DESC`,
    [person.id, program.slug]
  );
  for (const a of previous) await failIfOverdue(a);
  const active = previous.find((a) => !a.result && !isOverdue(a));
  if (active) {
    res.status(409).json({ error: "У вас уже есть незавершённая попытка по этой программе", assessmentId: active.id });
    return;
  }
  const certs = await db.query("SELECT * FROM issued_certificates WHERE person_id = $1 AND program_slug = $2", [person.id, program.slug]);
  if (certs.rows.some((c) => statusOf(c) === "valid")) {
    res.status(409).json({ error: "У вас уже есть действующий сертификат этой программы" });
    return;
  }
  const lastFailed = await db.query(
    "SELECT finalized_at FROM assessments WHERE person_id = $1 AND program_slug = $2 AND result = 'failed' ORDER BY finalized_at DESC LIMIT 1",
    [person.id, program.slug]
  );
  if (lastFailed.rows[0] && program.retakeCooldownDays > 0) {
    const retakeAt = new Date(new Date(lastFailed.rows[0].finalized_at).getTime() + program.retakeCooldownDays * 24 * 60 * 60 * 1000);
    if (retakeAt > new Date()) {
      res.status(409).json({ error: `Пересдача будет доступна ${retakeAt.toLocaleDateString("ru-RU")}`, retakeAt });
      return;
    }
  }

  const { rows } = await db.query(
    "INSERT INTO assessments (person_id, standard_id, program_slug) VALUES ($1, $2, $3) RETURNING id",
    [person.id, scope.standardId, program.slug]
  );
  res.status(201).json({ assessmentId: rows[0].id, stage: "theory" });
}

// GET /api/assessments/:id — состояние своей попытки (ПДн здесь не отдаются).
async function getAssessment(req, res) {
  const attempt = await loadOwnedAttempt(req, res);
  if (!attempt) return;
  const cert = await db.query("SELECT number FROM issued_certificates WHERE assessment_id = $1", [attempt.id]);
  res.json(attemptView({ ...attempt, certificate_number: cert.rows[0] ? cert.rows[0].number : null }));
}

// GET /api/assessments/:id/quiz — вопросы теоретической части без верных
// ответов, с вариантами в перемешанном для этой попытки порядке. Первый
// запрос запускает таймер.
async function getQuiz(req, res) {
  let attempt = await loadOwnedAttempt(req, res);
  if (!attempt) return;
  if (stageOf(attempt) !== "theory") {
    res.status(409).json({ error: "Теоретическая часть этой попытки уже завершена" });
    return;
  }
  const program = programBySlug.get(attempt.program_slug);
  attempt = await ensureQuizAssignment(attempt, program);
  const assignment = attempt.quiz_assignment;

  const { rows } = await db.query("SELECT id, text, options FROM quiz_questions WHERE id = ANY($1)", [
    assignment.map((a) => a.questionId),
  ]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  res.json({
    questions: assignment.map(({ questionId, optionOrder }) => {
      const q = byId.get(questionId);
      return { id: q.id, text: q.text, options: optionOrder.map((i) => q.options[i]) };
    }),
    startedAt: attempt.quiz_started_at,
    deadline: deadlineOf(attempt),
    timeLimitMinutes: program.exam.timeLimitMinutes,
    serverTime: new Date(),
  });
}

// Время ответа приходит от клиента (сколько вопрос был на экране), поэтому
// сервер его ограничивает: не больше MAX_ANSWER_MS на вопрос, а сумма — не
// больше реально прошедшего с выдачи теста (иначе пропорционально ужимается).
const MAX_ANSWER_MS = 10 * 60 * 1000;

function sanitizeTimes(responses, startedAt) {
  const times = responses.map((r) =>
    Number.isFinite(r.timeMs) && r.timeMs >= 0 ? Math.min(Math.round(r.timeMs), MAX_ANSWER_MS) : null
  );
  const known = times.filter((t) => t !== null);
  if (!known.length || !startedAt) return times;
  const elapsed = Date.now() - new Date(startedAt).getTime() + 5000;
  const sum = known.reduce((a, b) => a + b, 0);
  if (sum <= elapsed) return times;
  const k = elapsed / sum;
  return times.map((t) => (t === null ? null : Math.round(t * k)));
}

// POST /api/assessments/:id/quiz-responses
// body: { responses: [{ questionId, selectedIndex, timeMs? }] } — selectedIndex
// относится к перемешанному порядку вариантов и переводится в исходный.
// Отправить ответы можно один раз. Пустой массив допустим (время вышло, а
// участник ни на что не ответил): неотвеченные вопросы считаются неверными.
async function submitQuizResponses(req, res) {
  const assessmentId = Number(req.params.id);
  const { responses } = req.body || {};
  if (!Array.isArray(responses)) {
    res.status(400).json({ error: "responses обязателен и должен быть массивом" });
    return;
  }

  const attempt = await loadOwnedAttempt(req, res);
  if (!attempt) return;
  if (attempt.result) {
    res.status(409).json({ error: attempt.result_reason || "Попытка уже завершена" });
    return;
  }
  if (attempt.quiz_submitted_at) {
    res.status(409).json({ error: "Ответы теста уже отправлены — изменить их нельзя" });
    return;
  }
  if (!attempt.quiz_assignment) {
    res.status(409).json({ error: "Тест ещё не начат" });
    return;
  }
  const times = sanitizeTimes(responses, attempt.quiz_started_at);
  const optionOrderByQuestion = new Map(attempt.quiz_assignment.map((a) => [a.questionId, a.optionOrder]));

  const submitted = await db.transaction(async (client) => {
    // Блокировка строки — две одновременные отправки не пройдут обе.
    const locked = await client.query("SELECT quiz_submitted_at FROM assessments WHERE id = $1 FOR UPDATE", [assessmentId]);
    if (locked.rows[0].quiz_submitted_at) return null;
    let correctCount = 0;
    for (const [i, r] of responses.entries()) {
      const optionOrder = optionOrderByQuestion.get(r.questionId);
      if (!optionOrder) continue; // вопрос не входит в выборку этой попытки
      const canonicalIndex = optionOrder[r.selectedIndex];
      if (canonicalIndex === undefined) continue;
      const qResult = await client.query("SELECT correct_index FROM quiz_questions WHERE id = $1", [r.questionId]);
      const question = qResult.rows[0];
      if (!question) continue;
      const isCorrect = question.correct_index === canonicalIndex;
      if (isCorrect) correctCount += 1;
      await client.query(
        `INSERT INTO quiz_responses (assessment_id, question_id, selected_index, is_correct, time_ms)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (assessment_id, question_id) DO UPDATE SET selected_index = $3, is_correct = $4, time_ms = $5`,
        [assessmentId, r.questionId, canonicalIndex, isCorrect, times[i]]
      );
    }
    await client.query("UPDATE assessments SET quiz_submitted_at = now() WHERE id = $1", [assessmentId]);
    return { correctCount };
  });
  if (!submitted) {
    res.status(409).json({ error: "Ответы теста уже отправлены — изменить их нельзя" });
    return;
  }

  const failed = await failIfTheoryBelowThreshold(assessmentId);
  const score = await computeScore(assessmentId);
  res.json({
    assessmentId,
    correctCount: submitted.correctCount,
    total: attempt.quiz_assignment.length,
    theoryPercent: score.checks.theory.value,
    requiredPercent: score.checks.theory.required,
    theoryPassed: !failed,
    stage: failed ? "done" : "practical",
  });
}

// GET /api/assessments/:id/practical-task — практические задания попытки и
// уже сохранённые ответы (чтобы продолжить после обновления страницы).
async function getPracticalTask(req, res) {
  const attempt = await loadOwnedAttempt(req, res);
  if (!attempt) return;
  if (stageOf(attempt) === "theory") {
    res.status(409).json({ error: "Сначала завершите теоретическую часть" });
    return;
  }
  if (attempt.result === "failed" && !attempt.task_assignment) {
    res.status(409).json({ error: attempt.result_reason || "Попытка завершена" });
    return;
  }
  const taskIds = await ensureTaskAssignment(attempt, programBySlug.get(attempt.program_slug));

  const [tasks, submissions] = await Promise.all([
    db.query("SELECT id, prompt FROM practical_tasks WHERE id = ANY($1)", [taskIds]),
    db.query("SELECT task_id, submission_text, reviewer_score FROM practical_submissions WHERE assessment_id = $1", [attempt.id]),
  ]);
  const byId = new Map(tasks.rows.map((r) => [r.id, r]));
  const submitted = new Map(submissions.rows.map((s) => [s.task_id, s]));
  res.json(
    taskIds.map((id) => ({
      id,
      prompt: byId.get(id).prompt,
      submissionText: submitted.has(id) ? submitted.get(id).submission_text : null,
      locked: submitted.has(id) && submitted.get(id).reviewer_score !== null,
    }))
  );
}

// POST /api/assessments/:id/practical-submission  body: { taskId, submissionText }
// Когда ответы есть на все задания попытки, она уходит на проверку эксперту.
// До оценки экспертом ответ можно переотправить.
async function submitPracticalSubmission(req, res) {
  const assessmentId = Number(req.params.id);
  const { taskId, submissionText } = req.body || {};
  if (!taskId || typeof submissionText !== "string" || !submissionText.trim()) {
    res.status(400).json({ error: "taskId и submissionText обязательны" });
    return;
  }
  if (submissionText.length > 20000) {
    res.status(400).json({ error: "Ответ слишком длинный (максимум 20 000 знаков)" });
    return;
  }

  const attempt = await loadOwnedAttempt(req, res);
  if (!attempt) return;
  if (attempt.result) {
    res.status(409).json({ error: "Попытка завершена — изменить ответы нельзя" });
    return;
  }
  if (stageOf(attempt) === "theory") {
    res.status(409).json({ error: "Сначала завершите теоретическую часть" });
    return;
  }
  const assignedTaskIds = await ensureTaskAssignment(attempt, programBySlug.get(attempt.program_slug));
  if (!assignedTaskIds.includes(Number(taskId))) {
    res.status(400).json({ error: "Это задание не входит в вашу попытку" });
    return;
  }
  const reviewed = await db.query(
    "SELECT 1 FROM practical_submissions WHERE assessment_id = $1 AND task_id = $2 AND reviewer_score IS NOT NULL",
    [assessmentId, taskId]
  );
  if (reviewed.rows[0]) {
    res.status(409).json({ error: "Ответ уже оценён экспертом — изменить его нельзя" });
    return;
  }

  const saved = await db.transaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO practical_submissions (assessment_id, task_id, submission_text)
       VALUES ($1, $2, $3)
       ON CONFLICT (assessment_id, task_id) DO UPDATE SET submission_text = $3, submitted_at = now()
       RETURNING id`,
      [assessmentId, taskId, submissionText]
    );
    const count = await client.query(
      "SELECT count(*)::int AS n FROM practical_submissions WHERE assessment_id = $1 AND task_id = ANY($2)",
      [assessmentId, assignedTaskIds]
    );
    const complete = count.rows[0].n >= assignedTaskIds.length;
    if (complete) await client.query("UPDATE assessments SET status = 'completed' WHERE id = $1", [assessmentId]);
    return { submissionId: inserted.rows[0].id, complete };
  });

  res.status(201).json({ submissionId: saved.submissionId, stage: saved.complete ? "review" : "practical" });
}

// GET /api/assessments/:id/result — результат для участника: балл и его
// разложение, пороги, результат по темам, оценки и комментарии эксперта,
// AI-разбор (после вынесения результата), номер сертификата.
async function getResult(req, res) {
  const attempt = await loadOwnedAttempt(req, res);
  if (!attempt) return;
  if (stageOf(attempt) === "theory") {
    res.status(409).json({ error: "Результат появится после теоретической части" });
    return;
  }
  const [score, topics, tasks, cert, ai] = await Promise.all([
    computeScore(attempt.id),
    db.query(
      `SELECT t.slug, t.title, t.category_title, count(*)::int AS total, count(qr.id) FILTER (WHERE qr.is_correct)::int AS correct
       FROM jsonb_array_elements($2::jsonb) AS item
       JOIN quiz_question_topics qt ON qt.quiz_question_id = (item->>'questionId')::int
       JOIN topics t ON t.id = qt.topic_id
       LEFT JOIN quiz_responses qr ON qr.question_id = qt.quiz_question_id AND qr.assessment_id = $1
       GROUP BY t.slug, t.title, t.category_title, t.sort_order
       ORDER BY t.sort_order`,
      [attempt.id, JSON.stringify(attempt.quiz_assignment || [])]
    ),
    db.query(
      `SELECT pt.id AS task_id, pt.prompt, ps.submission_text, ps.reviewer_score, ps.reviewer_notes
       FROM practical_tasks pt LEFT JOIN practical_submissions ps ON ps.task_id = pt.id AND ps.assessment_id = $1
       WHERE pt.id = ANY($2) ORDER BY pt.id`,
      [attempt.id, attempt.task_assignment || []]
    ),
    db.query("SELECT number FROM issued_certificates WHERE assessment_id = $1", [attempt.id]),
    attempt.result ? latestAiSummary(attempt.id) : null,
  ]);
  // До вынесения результата участник видит только теорию: предварительный
  // балл практики (в т.ч. по AI-оценке) — рабочая информация эксперта.
  // Признаки угадывания участнику не показываются никогда.
  const visibleScore = attempt.result
    ? { ...score, flags: undefined }
    : { ...score, flags: undefined, total: null, components: score.components.filter((c) => c.key === "theory") };
  res.json({
    attempt: attemptView({ ...attempt, certificate_number: cert.rows[0] ? cert.rows[0].number : null }),
    score: visibleScore,
    topicBreakdown: topics.rows,
    practical: tasks.rows.map((t) => ({
      taskId: t.task_id,
      prompt: t.prompt,
      submissionText: t.submission_text,
      // Оценка и комментарий эксперта видны участнику только после вынесения результата.
      score: attempt.result ? t.reviewer_score : null,
      notes: attempt.result ? t.reviewer_notes : null,
    })),
    feedback: ai ? participantView(ai) : null,
  });
}

module.exports = {
  startAssessment,
  getAssessment,
  getQuiz,
  submitQuizResponses,
  getPracticalTask,
  submitPracticalSubmission,
  getResult,
  stratifiedSample,
};
