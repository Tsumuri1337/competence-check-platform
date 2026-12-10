const db = require("../db");
const { logAccess } = require("../lib/accessLog");
const { resolveReviewerFromSession } = require("./auth");
const { decrypt } = require("../lib/pii");
const { displayName } = require("./people");
const { programBySlug, publicProgram } = require("../lib/programs");
const { computeScore } = require("../lib/scoring");
const { stageOf, failIfOverdue, finalizeByExpert, FinalizeError } = require("../lib/attempts");
const { certificateView } = require("../lib/issuedCertificates");
const { generateAiSummary, buildManualPrompt, importManualSummary, latestAiSummary, AiSummaryError } = require("../lib/aiSummary");

// Кабинет эксперта: очередь попыток, отчёт по попытке, оценка практических
// заданий, вынесение результата (и вместе с ним выдача сертификата), отзыв
// сертификата, AI-разбор.

async function requireExpert(req, res) {
  const expert = await resolveReviewerFromSession(req);
  if (!expert) {
    res.status(401).json({ error: "Требуется вход (сессия истекла или отсутствует)" });
    return null;
  }
  return expert;
}

// GET /api/assessments?stage=&programSlug= — все попытки, новые сверху.
// stage: theory | practical | review | done.
async function listAssessments(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;

  const select = `
    SELECT a.id, a.status, a.program_slug, a.created_at, a.quiz_started_at, a.quiz_submitted_at, a.result, a.result_reason,
      a.final_score, a.finalized_at, a.person_id, p.full_name, p.hide_name, p.email, c.number AS certificate_number,
      (SELECT count(*)::int FROM practical_submissions ps WHERE ps.assessment_id = a.id AND ps.reviewer_score IS NULL) AS ungraded
    FROM assessments a
    JOIN people p ON p.id = a.person_id
    LEFT JOIN issued_certificates c ON c.assessment_id = a.id
    ORDER BY a.created_at DESC`;
  let { rows } = await db.query(select);
  let changed = false;
  for (const a of rows) if (await failIfOverdue(a)) changed = true;
  if (changed) ({ rows } = await db.query(select));

  const { stage, programSlug } = req.query;
  const filtered = rows.filter((a) => (!stage || stageOf(a) === stage) && (!programSlug || a.program_slug === programSlug));
  // Балл в списке — чтобы видеть картину, не открывая каждый отчёт.
  const scores = await Promise.all(filtered.map((a) => (a.result ? null : computeScore(a.id))));
  res.json(
    filtered.map((a, i) => {
      const program = programBySlug.get(a.program_slug);
      return {
        id: a.id,
        stage: stageOf(a),
        result: a.result,
        resultReason: a.result_reason,
        createdAt: a.created_at,
        finalizedAt: a.finalized_at,
        fullName: displayName(a),
        email: a.hide_name ? null : decrypt(a.email),
        program: program ? { slug: program.slug, code: program.code, title: program.title } : null,
        ungraded: a.ungraded,
        certificateNumber: a.certificate_number,
        score: a.result ? a.final_score : scores[i] ? scores[i].total : null,
        scoreProvisional: a.result ? false : scores[i] ? scores[i].provisional : true,
      };
    })
  );
}

// GET /api/assessments/:id/report — отчёт по попытке: участник, балл и
// пороги, результат теста по темам, практические ответы с рубриками,
// сертификат, AI-разбор.
async function getAssessmentReport(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;

  const assessmentId = Number(req.params.id);
  const { rows } = await db.query(
    `SELECT a.*, p.full_name, p.hide_name, p.email FROM assessments a JOIN people p ON p.id = a.person_id WHERE a.id = $1`,
    [assessmentId]
  );
  let attempt = rows[0];
  if (!attempt) {
    res.status(404).json({ error: "Попытка не найдена" });
    return;
  }
  if (await failIfOverdue(attempt)) {
    attempt = (await db.query(`SELECT a.*, p.full_name, p.hide_name, p.email FROM assessments a JOIN people p ON p.id = a.person_id WHERE a.id = $1`, [assessmentId])).rows[0];
  }
  const program = programBySlug.get(attempt.program_slug);

  const [quiz, submissions, topicBreakdown, score, aiSummary, certificate] = await Promise.all([
    db.query(
      `SELECT qq.id AS question_id, qq.text, qr.is_correct, qr.time_ms
       FROM jsonb_array_elements($2::jsonb) AS item
       JOIN quiz_questions qq ON qq.id = (item->>'questionId')::int
       LEFT JOIN quiz_responses qr ON qr.question_id = qq.id AND qr.assessment_id = $1
       ORDER BY qq.id`,
      [assessmentId, JSON.stringify(attempt.quiz_assignment || [])]
    ),
    db.query(
      `SELECT ps.id, ps.task_id, ps.submission_text, ps.submitted_at, ps.reviewer_score, ps.reviewer_notes, ps.reviewed_at,
         pt.prompt, pt.rubric, lf.code AS labor_function_code, lf.title AS labor_function_title
       FROM practical_submissions ps
       JOIN practical_tasks pt ON pt.id = ps.task_id
       LEFT JOIN labor_functions lf ON lf.id = pt.labor_function_id
       WHERE ps.assessment_id = $1 ORDER BY pt.id`,
      [assessmentId]
    ),
    db.query(
      `SELECT t.slug, t.title, t.category_title, count(*)::int AS total, count(qr.id) FILTER (WHERE qr.is_correct)::int AS correct
       FROM jsonb_array_elements($2::jsonb) AS item
       JOIN quiz_question_topics qt ON qt.quiz_question_id = (item->>'questionId')::int
       JOIN topics t ON t.id = qt.topic_id
       LEFT JOIN quiz_responses qr ON qr.question_id = qt.quiz_question_id AND qr.assessment_id = $1
       GROUP BY t.slug, t.title, t.category_title, t.sort_order
       ORDER BY t.sort_order`,
      [assessmentId, JSON.stringify(attempt.quiz_assignment || [])]
    ),
    computeScore(assessmentId),
    latestAiSummary(assessmentId),
    db.query("SELECT * FROM issued_certificates WHERE assessment_id = $1", [assessmentId]),
  ]);

  await logAccess(expert.id, assessmentId, "view_report");

  const stage = stageOf(attempt);
  res.json({
    attempt: {
      id: attempt.id,
      stage,
      result: attempt.result,
      resultReason: attempt.result_reason,
      finalScore: attempt.final_score,
      createdAt: attempt.created_at,
      quizSubmittedAt: attempt.quiz_submitted_at,
      finalizedAt: attempt.finalized_at,
      fullName: displayName(attempt),
      email: attempt.hide_name ? null : decrypt(attempt.email),
      program: program ? publicProgram(program) : null,
    },
    quiz: {
      submitted: Boolean(attempt.quiz_submitted_at),
      questions: quiz.rows.map((q) => ({ id: q.question_id, text: q.text, answered: q.is_correct !== null, correct: q.is_correct === true, timeMs: q.time_ms })),
    },
    practicalSubmissions: submissions.rows,
    assignedTasks: (attempt.task_assignment || []).length,
    topicBreakdown: topicBreakdown.rows,
    score,
    // Результат можно вынести, когда балл окончательный и результата ещё нет.
    canFinalize: stage === "review" && !score.provisional,
    aiSummary,
    certificate: certificate.rows[0] ? certificateView(certificate.rows[0]) : null,
  });
}

// POST /api/assessments/:assessmentId/practical-submissions/:submissionId/score
// body: { score, notes } — оценку можно менять, пока результат не вынесен.
async function scorePracticalSubmission(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;

  const submissionId = Number(req.params.submissionId);
  const { score, notes } = req.body || {};
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) {
    res.status(400).json({ error: "score должен быть числом от 0 до 100" });
    return;
  }

  const { rows } = await db.query(
    `SELECT ps.id, ps.assessment_id, a.result FROM practical_submissions ps JOIN assessments a ON a.id = ps.assessment_id
     WHERE ps.id = $1 AND ps.assessment_id = $2`,
    [submissionId, Number(req.params.assessmentId)]
  );
  if (!rows[0]) {
    res.status(404).json({ error: "Ответ на задание не найден" });
    return;
  }
  if (rows[0].result) {
    res.status(409).json({ error: "Результат по попытке уже вынесен — оценку изменить нельзя" });
    return;
  }

  await db.query(
    "UPDATE practical_submissions SET reviewer_id = $1, reviewer_score = $2, reviewer_notes = $3, reviewed_at = now() WHERE id = $4",
    [expert.id, Math.round(score), notes ? String(notes).slice(0, 4000) : null, submissionId]
  );
  await logAccess(expert.id, rows[0].assessment_id, "score_submission");

  res.json({ submissionId, score: Math.round(score), notes: notes || null, attemptScore: await computeScore(rows[0].assessment_id) });
}

// POST /api/assessments/:id/finalize — эксперт выносит результат попытки по
// окончательному баллу. «Сдан» выдаёт сертификат. Действие необратимо.
async function finalizeAttempt(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const assessmentId = Number(req.params.id);
  try {
    const written = await finalizeByExpert(assessmentId, expert.id);
    await logAccess(expert.id, assessmentId, written.result === "passed" ? "finalize_passed" : "finalize_failed");
    res.json(written);
  } catch (e) {
    if (e instanceof FinalizeError) {
      res.status(e.status).json({ error: e.message });
      return;
    }
    throw e;
  }
}

function handleAiError(e, res) {
  if (e instanceof AiSummaryError) {
    res.status(e.status).json({ error: e.message });
    return;
  }
  throw e;
}

// POST /api/assessments/:id/ai-summary — сформировать AI-разбор попытки
// (Claude; до минуты). Каждый вызов — платный запрос к API, поэтому только
// по кнопке эксперта, а не автоматически.
async function createAiSummary(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const assessmentId = Number(req.params.id);
  try {
    const summary = await generateAiSummary(assessmentId, expert.id);
    await logAccess(expert.id, assessmentId, "ai_summary");
    res.status(201).json({ aiSummary: summary, score: await computeScore(assessmentId) });
  } catch (e) {
    handleAiError(e, res);
  }
}

// GET /api/assessments/:id/ai-summary/prompt — готовый обезличенный запрос
// для ручного режима (эксперт копирует его в свой чат-ассистент).
async function getAiSummaryPrompt(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const assessmentId = Number(req.params.id);
  try {
    const { prompt, taskIds } = await buildManualPrompt(assessmentId);
    await logAccess(expert.id, assessmentId, "ai_summary_prompt");
    res.json({ prompt, taskIds });
  } catch (e) {
    handleAiError(e, res);
  }
}

// POST /api/assessments/:id/ai-summary/import  body: { text, source? } —
// ответ чат-ассистента, вставленный экспертом.
async function importAiSummary(req, res) {
  const expert = await requireExpert(req, res);
  if (!expert) return;
  const assessmentId = Number(req.params.id);
  const { text, source } = req.body || {};
  try {
    const summary = await importManualSummary(assessmentId, expert.id, text, source);
    await logAccess(expert.id, assessmentId, "ai_summary_import");
    res.status(201).json({ aiSummary: summary, score: await computeScore(assessmentId) });
  } catch (e) {
    handleAiError(e, res);
  }
}

module.exports = {
  requireExpert,
  listAssessments,
  getAssessmentReport,
  scorePracticalSubmission,
  finalizeAttempt,
  createAiSummary,
  getAiSummaryPrompt,
  importAiSummary,
};
