const db = require("../db");
const { programBySlug } = require("./programs");
const { computeScore } = require("./scoring");
const { issueCertificate } = require("./issuedCertificates");

// Жизненный цикл попытки экзамена и вынесение результата.
//
// Этапы (stageOf): theory -> practical -> review -> done.
// Результат выносится один раз и больше не меняется:
//   - автоматически «не сдан», если теория ниже порога (отправлять практику
//     эксперту незачем) или вышло время теоретической части;
//   - экспертом — после того как он оценил все практические задания
//     (routes/experts.js: finalizeAttempt). Сертификат выдаётся в той же
//     транзакции, что и запись результата.

// Запас на сетевую задержку при автоматической отправке по таймеру.
const SUBMIT_GRACE_MS = 60 * 1000;

function deadlineOf(assessment) {
  const program = programBySlug.get(assessment.program_slug);
  if (!program || !assessment.quiz_started_at) return null;
  return new Date(new Date(assessment.quiz_started_at).getTime() + program.exam.timeLimitMinutes * 60 * 1000);
}

function isOverdue(assessment, now = Date.now()) {
  const deadline = deadlineOf(assessment);
  return Boolean(deadline) && !assessment.quiz_submitted_at && now > deadline.getTime() + SUBMIT_GRACE_MS;
}

function stageOf(assessment) {
  if (assessment.result) return "done";
  if (!assessment.quiz_submitted_at) return "theory";
  if (assessment.status !== "completed") return "practical";
  return "review";
}

const REASONS = {
  timeout: "Время теоретической части истекло, ответы не были отправлены",
  theory: "Теоретическая часть ниже проходного порога",
  practical: "Практическая часть ниже проходного порога",
  total: "Итоговый балл ниже проходного",
};

// Записывает результат попытки; при «сдан» выдаёт сертификат. Возвращает
// { result, finalScore, certificateNumber } или null, если результат уже есть.
async function writeResult(assessmentId, { result, reason, finalScore, expertId = null }) {
  return db.transaction(async (client) => {
    const locked = await client.query(
      `SELECT a.id, a.person_id, a.program_slug, a.result, p.full_name
       FROM assessments a JOIN people p ON p.id = a.person_id WHERE a.id = $1 FOR UPDATE OF a`,
      [assessmentId]
    );
    const a = locked.rows[0];
    if (!a || a.result) return null;
    await client.query(
      `UPDATE assessments SET result = $1, result_reason = $2, final_score = $3, finalized_at = now(), finalized_by = $4, status = 'completed'
       WHERE id = $5`,
      [result, reason || null, finalScore, expertId, assessmentId]
    );
    let certificateNumber = null;
    if (result === "passed") {
      certificateNumber = await issueCertificate(client, {
        assessmentId,
        personId: a.person_id,
        program: programBySlug.get(a.program_slug),
        holderNameEncrypted: a.full_name,
        score: finalScore,
      });
    }
    return { result, finalScore, certificateNumber };
  });
}

// Время вышло, а ответы так и не отправлены — попытка не сдана.
async function failIfOverdue(assessment) {
  if (assessment.result || !isOverdue(assessment)) return false;
  await writeResult(assessment.id, { result: "failed", reason: REASONS.timeout, finalScore: 0 });
  return true;
}

// После отправки теории: ниже порога — попытка сразу не сдана.
async function failIfTheoryBelowThreshold(assessmentId) {
  const score = await computeScore(assessmentId);
  if (!score || score.checks.theory.ok !== false) return null;
  return writeResult(assessmentId, { result: "failed", reason: REASONS.theory, finalScore: score.total });
}

class FinalizeError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Вынесение результата экспертом. Требует окончательного балла: теория
// отправлена, все практические задания отправлены и оценены экспертом.
async function finalizeByExpert(assessmentId, expertId) {
  const { rows } = await db.query("SELECT id, result FROM assessments WHERE id = $1", [assessmentId]);
  if (!rows[0]) throw new FinalizeError("Попытка не найдена", 404);
  if (rows[0].result) throw new FinalizeError("Результат по этой попытке уже вынесен", 409);
  const score = await computeScore(assessmentId);
  if (score.provisional || !score.outcome) {
    throw new FinalizeError(`Результат пока нельзя вынести: ${score.provisionalReasons.join("; ")}`, 409);
  }
  const reason =
    score.outcome === "passed" ? null : score.checks.practical.ok === false ? REASONS.practical : score.checks.total.ok === false ? REASONS.total : REASONS.theory;
  const written = await writeResult(assessmentId, { result: score.outcome, reason, finalScore: score.total, expertId });
  if (!written) throw new FinalizeError("Результат по этой попытке уже вынесен", 409);
  return written;
}

module.exports = { deadlineOf, isOverdue, stageOf, failIfOverdue, failIfTheoryBelowThreshold, finalizeByExpert, FinalizeError, SUBMIT_GRACE_MS };
