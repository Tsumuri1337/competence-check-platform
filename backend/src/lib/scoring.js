const db = require("../db");
const { programBySlug } = require("./programs");

// Итоговый балл попытки — одно число 0–100, его разложение и проверка
// порогов программы.
//
// Балл детерминирован и объясним: каждый балл можно показать, откуда он
// взялся. AI в нём не участвует, кроме одного случая: пока эксперт не
// оценил практическое задание, для предварительного балла используется
// AI-оценка полноты ответа. Результат экзамена по предварительному баллу
// не выносится.
//
// Компоненты (максимум):
//   theory     60 — тест с весом по сложности вопроса (сложный — до 2×)
//   practical  40 — оценка эксперта (или временно AI-оценка полноты)
// Экзамен сдан, если выполнены все три порога программы (pass в
// content/programs.json): итог, взвешенный процент теории и средняя оценка
// практики. Отдельные пороги нужны, чтобы сильная теория не закрывала
// провал практики и наоборот.
const WEIGHTS = { theory: 60, practical: 40 };

// Сложность вопроса d ∈ [0, 1]. Априорно — по уровню квалификации трудовой
// функции, к которой относится вопрос (5 → 0, 8 → 1). По мере накопления
// ответов других участников — смесь с эмпирической долей ошибок
// (байесовское сглаживание: при PRIOR_STRENGTH ответах вес данных и
// априорной оценки равен).
const MIN_LEVEL = 5;
const MAX_LEVEL = 8;
const PRIOR_STRENGTH = 20;
const DEFAULT_LEVEL = 6;

// Ответ быстрее RAPID_GUESS_MS — «мгновенное угадывание». На балл не
// влияет; если таких ответов больше RAPID_GUESS_FLAG_SHARE, эксперт видит
// предупреждение перед вынесением результата.
const RAPID_GUESS_MS = 3000;
const RAPID_GUESS_FLAG_SHARE = 0.1;

function round1(x) {
  return Math.round(x * 10) / 10;
}

function difficultyOf(level, othersTotal, othersCorrect) {
  const prior = (Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, level || DEFAULT_LEVEL)) - MIN_LEVEL) / (MAX_LEVEL - MIN_LEVEL);
  const errors = othersTotal - othersCorrect;
  return (prior * PRIOR_STRENGTH + errors) / (PRIOR_STRENGTH + othersTotal);
}

// Подписи для отчёта (на вес не влияют — он непрерывный).
function band(d) {
  if (d < 0.25) return "easy";
  if (d < 0.75) return "medium";
  return "hard";
}

async function theory(assessment) {
  const assignment = assessment.quiz_assignment || [];
  if (!assessment.quiz_submitted_at) return { component: null, pace: null };
  const questionIds = assignment.map((a) => a.questionId);
  const { rows } = await db.query(
    `SELECT q.id, gf.qualification_level AS level, qr.is_correct, qr.time_ms,
       (SELECT count(*) FROM quiz_responses o WHERE o.question_id = q.id AND o.assessment_id <> $2)::int AS others_total,
       (SELECT count(*) FROM quiz_responses o WHERE o.question_id = q.id AND o.assessment_id <> $2 AND o.is_correct)::int AS others_correct
     FROM quiz_questions q
     LEFT JOIN labor_functions lf ON lf.id = q.labor_function_id
     LEFT JOIN generalized_functions gf ON gf.id = lf.generalized_function_id
     LEFT JOIN quiz_responses qr ON qr.question_id = q.id AND qr.assessment_id = $2
     WHERE q.id = ANY($1)`,
    [questionIds, assessment.id]
  );
  const questions = rows.map((r) => {
    const difficulty = difficultyOf(r.level, r.others_total, r.others_correct);
    return { difficulty, band: band(difficulty), answered: r.is_correct !== null, correct: r.is_correct === true, timeMs: r.time_ms };
  });

  // Неотвеченный вопрос из выборки считается неверным: иначе выгодно
  // пропускать сложные вопросы.
  let weighted = 0;
  let weightTotal = 0;
  const bands = { easy: { correct: 0, total: 0 }, medium: { correct: 0, total: 0 }, hard: { correct: 0, total: 0 } };
  for (const q of questions) {
    const w = 1 + q.difficulty;
    weightTotal += w;
    if (q.correct) weighted += w;
    bands[q.band].total += 1;
    if (q.correct) bands[q.band].correct += 1;
  }
  const correct = questions.filter((q) => q.correct).length;
  const ratio = weightTotal ? weighted / weightTotal : 0;
  const component = {
    key: "theory",
    title: "Теория",
    max: WEIGHTS.theory,
    points: round1(WEIGHTS.theory * ratio),
    details: {
      correct,
      total: questions.length,
      rawPercent: questions.length ? Math.round((correct / questions.length) * 100) : 0,
      weightedPercent: Math.round(ratio * 100),
      byDifficulty: bands,
    },
  };

  const timed = questions.filter((q) => q.answered && Number.isFinite(q.timeMs));
  let pace = null;
  if (timed.length) {
    const rapid = timed.filter((q) => q.timeMs < RAPID_GUESS_MS);
    const sorted = timed.map((q) => q.timeMs).sort((a, b) => a - b);
    pace = {
      timedAnswers: timed.length,
      rapidGuesses: rapid.length,
      rapidGuessesCorrect: rapid.filter((q) => q.correct).length,
      medianSeconds: Math.round(sorted[Math.floor(sorted.length / 2)] / 1000),
      totalMinutes: Math.round(sorted.reduce((s, t) => s + t, 0) / 60000),
    };
  }
  return { component, pace };
}

async function practical(assessment, aiFullness) {
  const assigned = assessment.task_assignment || [];
  if (!assigned.length) return null;
  const { rows } = await db.query(
    "SELECT task_id, reviewer_score FROM practical_submissions WHERE assessment_id = $1 AND task_id = ANY($2)",
    [assessment.id, assigned]
  );
  const byTask = new Map(rows.map((r) => [r.task_id, r]));
  const tasks = assigned.map((taskId) => {
    const s = byTask.get(taskId);
    if (!s) return { taskId, source: "not_submitted", score: 0 };
    if (s.reviewer_score !== null) return { taskId, source: "expert", score: s.reviewer_score };
    if (aiFullness.has(taskId)) return { taskId, source: "ai", score: aiFullness.get(taskId) };
    return { taskId, source: "pending", score: null };
  });
  const scored = tasks.filter((t) => t.score !== null);
  // Пока участник не дошёл до практики, «не отправлено» — это не ноль, а отсутствие данных.
  if (!rows.length || !scored.length) return { pending: true, tasks };
  const avg = scored.reduce((s, t) => s + t.score, 0) / scored.length;
  return {
    key: "practical",
    title: "Практические задания",
    max: WEIGHTS.practical,
    points: round1((WEIGHTS.practical * avg) / 100),
    details: { averageScore: Math.round(avg), tasks },
    pending: tasks.some((t) => t.source === "pending" || t.source === "ai"),
  };
}

async function latestAiFullness(assessmentId) {
  const { rows } = await db.query(
    "SELECT content FROM ai_summaries WHERE assessment_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
    [assessmentId]
  );
  const map = new Map();
  for (const p of (rows[0] && rows[0].content.practicalAssessments) || []) map.set(p.taskId, p.fullness);
  return map;
}

async function computeScore(assessmentId) {
  const { rows } = await db.query(
    "SELECT id, program_slug, status, quiz_assignment, task_assignment, quiz_submitted_at FROM assessments WHERE id = $1",
    [assessmentId]
  );
  const assessment = rows[0];
  if (!assessment) return null;
  const program = programBySlug.get(assessment.program_slug);
  const pass = program ? program.pass : { total: 70, theoryPercent: 60, practicalScore: 50 };

  const aiFullness = await latestAiFullness(assessmentId);
  const [{ component: theoryPart, pace }, practicalPart] = await Promise.all([theory(assessment), practical(assessment, aiFullness)]);

  const flags = [];
  const reasons = [];
  if (!theoryPart) reasons.push("теоретическая часть ещё не отправлена");
  const practicalTasks = practicalPart ? practicalPart.tasks || practicalPart.details.tasks : [];
  if (!practicalPart || practicalPart.pending) {
    reasons.push(
      practicalTasks.some((t) => t.source === "ai")
        ? "практика оценена AI, а не экспертом"
        : practicalTasks.every((t) => t.source === "not_submitted")
          ? "практические задания ещё не отправлены"
          : "практика ещё не оценена экспертом"
    );
  }
  if (pace && pace.rapidGuesses / pace.timedAnswers > RAPID_GUESS_FLAG_SHARE) {
    flags.push(
      `${pace.rapidGuesses} ответ(ов) дано быстрее ${RAPID_GUESS_MS / 1000} с — возможное угадывание (из них верных: ${pace.rapidGuessesCorrect})`
    );
  }

  // Компонент без данных не обнуляет итог, а исключается: балл
  // пересчитывается на оставшийся максимум и помечается предварительным.
  const components = [theoryPart, practicalPart && practicalPart.points !== undefined ? practicalPart : null].filter(Boolean);
  const earned = components.reduce((s, c) => s + c.points, 0);
  const possible = components.reduce((s, c) => s + c.max, 0);
  const total = theoryPart ? Math.round((earned / possible) * 100) : null;
  const provisional = reasons.length > 0;

  const theoryPercent = theoryPart ? theoryPart.details.weightedPercent : null;
  const practicalScore = practicalPart && practicalPart.details ? practicalPart.details.averageScore : null;
  const checks = {
    theory: { required: pass.theoryPercent, value: theoryPercent, ok: theoryPercent === null ? null : theoryPercent >= pass.theoryPercent },
    practical: {
      required: pass.practicalScore,
      value: practicalScore,
      ok: practicalScore === null || provisional ? null : practicalScore >= pass.practicalScore,
    },
    total: { required: pass.total, value: total, ok: total === null || provisional ? null : total >= pass.total },
  };
  // Итог экзамена по текущим данным: теория ниже порога — «не сдан» сразу;
  // иначе вердикт возможен только по окончательному (не предварительному) баллу.
  let outcome = null;
  if (checks.theory.ok === false) outcome = "failed";
  else if (!provisional) outcome = checks.practical.ok && checks.total.ok ? "passed" : "failed";

  return {
    total,
    scale: 100,
    provisional,
    provisionalReasons: reasons,
    components,
    checks,
    outcome,
    pace,
    flags,
    method: {
      weights: WEIGHTS,
      pass,
      difficulty: `по уровню квалификации трудовой функции (${MIN_LEVEL}–${MAX_LEVEL}), уточняется по доле ошибок других участников (сглаживание ${PRIOR_STRENGTH} ответов)`,
      rapidGuessSeconds: RAPID_GUESS_MS / 1000,
    },
  };
}

module.exports = { computeScore, difficultyOf, WEIGHTS };
