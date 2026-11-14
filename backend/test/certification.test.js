const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PROGRAM,
  startTestServer,
  uniqueEmail,
  loginExpert,
  registerPerson,
  startAssessment,
  takeQuiz,
  submitTasks,
  gradeAll,
  cleanupPerson,
  json,
  pool,
} = require("../test-support/helpers");
const { programBySlug } = require("../src/lib/programs");
const { normalizeNumber, generateNumber } = require("../src/lib/issuedCertificates");

// Вынесение результата экзамена и жизненный цикл сертификата.

let server, baseUrl, expertCookie;
const emails = [];
const program = programBySlug.get(PROGRAM);

test.before(async () => {
  ({ server, baseUrl } = await startTestServer());
  ({ cookie: expertCookie } = await loginExpert(baseUrl));
});

test.after(async () => {
  for (const e of emails) await cleanupPerson(e);
  await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { Cookie: expertCookie } });
  server.close();
  await pool.end();
});

async function newParticipant(prefix, fullName) {
  const email = uniqueEmail(prefix);
  emails.push(email);
  const { cookie } = await registerPerson(baseUrl, { email, fullName });
  return { email, cookie, assessmentId: await startAssessment(baseUrl, cookie) };
}

const get = (path, cookie) => fetch(`${baseUrl}${path}`, cookie ? { headers: { Cookie: cookie } } : undefined);
const finalize = (id, cookie = expertCookie) => fetch(`${baseUrl}/api/assessments/${id}/finalize`, json(cookie, {}));

test("certificate numbers: prefix + program code + 8 unambiguous characters; lookup tolerates case, spaces and O/0, I/1 typos", () => {
  const number = generateNumber(program);
  assert.match(number, /^PRM-CNSA-[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(normalizeNumber(" prm-cnsa-o0il1abc "), "PRM-CNSA-00111ABC");
  assert.notEqual(generateNumber(program), number);
});

test("passing path: theory -> practical -> expert grades -> expert finalizes -> certificate issued and publicly verifiable", async () => {
  const fullName = "Сертификатова Анна Петровна";
  const { email, cookie, assessmentId } = await newParticipant("cert-pass", fullName);
  await takeQuiz(baseUrl, cookie, assessmentId);
  const submissions = await submitTasks(baseUrl, cookie, assessmentId);

  // Пока практика не оценена, результат вынести нельзя.
  const early = await finalize(assessmentId);
  assert.equal(early.status, 409);
  assert.match((await early.json()).error, /не оценена экспертом/);
  // И вынести его может только эксперт.
  assert.equal((await finalize(assessmentId, cookie)).status, 401);

  await gradeAll(baseUrl, expertCookie, assessmentId, submissions, 80);
  const report = await get(`/api/assessments/${assessmentId}/report`, expertCookie).then((r) => r.json());
  assert.equal(report.canFinalize, true);
  assert.equal(report.score.total, 92); // 60 за теорию + 40 × 0.8
  assert.equal(report.score.outcome, "passed");

  const res = await finalize(assessmentId);
  assert.equal(res.status, 200);
  const done = await res.json();
  assert.equal(done.result, "passed");
  assert.equal(done.finalScore, 92);
  assert.match(done.certificateNumber, /^PRM-CNSA-/);

  // Результат окончательный: ни повторно вынести, ни изменить оценку или ответ.
  assert.equal((await finalize(assessmentId)).status, 409);
  const rescore = await fetch(
    `${baseUrl}/api/assessments/${assessmentId}/practical-submissions/${submissions[0].submissionId}/score`,
    json(expertCookie, { score: 10 })
  );
  assert.equal(rescore.status, 409);
  const resubmit = await fetch(
    `${baseUrl}/api/assessments/${assessmentId}/practical-submission`,
    json(cookie, { taskId: submissions[0].taskId, submissionText: "новый ответ" })
  );
  assert.equal(resubmit.status, 409);

  // Публичная проверка — без входа, по номеру в любом регистре.
  const verify = await get(`/api/certificates/${done.certificateNumber.toLowerCase()}`);
  assert.equal(verify.status, 200);
  const cert = await verify.json();
  assert.equal(cert.status, "valid");
  assert.equal(cert.holderName, fullName);
  assert.equal(cert.program.code, "CNS-A");
  assert.equal(cert.score, 92);
  assert.equal(new Date(cert.expiresAt).getFullYear() - new Date(cert.issuedAt).getFullYear(), program.validityYears);
  assert.ok(!JSON.stringify(cert).includes(email), "public verification must not expose the email");
  // ФИО в сертификате хранится зашифрованным.
  const stored = await pool.query("SELECT holder_name FROM issued_certificates WHERE number = $1", [done.certificateNumber]);
  assert.ok(stored.rows[0].holder_name.startsWith("enc:v1:"));

  // Участник видит сертификат в кабинете и итог с оценками эксперта.
  const me = await get("/api/people/me", cookie).then((r) => r.json());
  assert.equal(me.certificates[0].number, done.certificateNumber);
  assert.equal(me.attempts[0].result, "passed");
  assert.equal(me.attempts[0].certificateNumber, done.certificateNumber);
  const result = await get(`/api/assessments/${assessmentId}/result`, cookie).then((r) => r.json());
  assert.equal(result.score.total, 92);
  assert.ok(result.practical.every((p) => p.score === 80));

  // Пока сертификат действует, новая попытка по той же программе не нужна.
  const again = await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: PROGRAM }));
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /действующий сертификат/);

  // Отзыв: только эксперт, с причиной; при проверке сертификат виден как отозванный.
  const revokeUrl = `${baseUrl}/api/certificates/${done.certificateNumber}/revoke`;
  assert.equal((await fetch(revokeUrl, json(cookie, { reason: "сам себе" }))).status, 401);
  assert.equal((await fetch(revokeUrl, json(expertCookie, { reason: "" }))).status, 400);
  const revoked = await fetch(revokeUrl, json(expertCookie, { reason: "Выявлено нарушение правил экзамена" }));
  assert.equal(revoked.status, 200);
  const after = await get(`/api/certificates/${done.certificateNumber}`).then((r) => r.json());
  assert.equal(after.status, "revoked");
  assert.equal(after.revokedReason, "Выявлено нарушение правил экзамена");
  assert.equal((await fetch(revokeUrl, json(expertCookie, { reason: "повторно отзываю" }))).status, 404);
});

test("an unknown certificate number is a 404, not an error", async () => {
  const res = await get("/api/certificates/PRM-CNSA-00000000");
  assert.equal(res.status, 404);
});

test("theory below the threshold fails the attempt at once; a retake waits for the cooldown", async () => {
  const { cookie, assessmentId } = await newParticipant("cert-theory-fail");
  // Верно только каждый второй вопрос — 50% при пороге 60%.
  const res = await takeQuiz(baseUrl, cookie, assessmentId, { pickCorrect: (q, i) => i % 2 === 0 });
  const data = await res.json();
  assert.equal(data.theoryPassed, false);
  assert.equal(data.stage, "done");
  assert.ok(data.theoryPercent < data.requiredPercent);

  const status = await get(`/api/assessments/${assessmentId}`, cookie).then((r) => r.json());
  assert.equal(status.result, "failed");
  assert.match(status.resultReason, /Теоретическая часть/);
  assert.equal((await get(`/api/assessments/${assessmentId}/practical-task`, cookie)).status, 409);

  const cert = await pool.query("SELECT 1 FROM issued_certificates WHERE assessment_id = $1", [assessmentId]);
  assert.equal(cert.rowCount, 0);

  const retake = await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: PROGRAM }));
  assert.equal(retake.status, 409);
  assert.ok((await retake.json()).retakeAt);
  // Когда пауза прошла, пересдача доступна.
  await pool.query("UPDATE assessments SET finalized_at = now() - make_interval(days => $1) WHERE id = $2", [program.retakeCooldownDays + 1, assessmentId]);
  assert.equal((await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: PROGRAM }))).status, 201);
});

test("strong theory does not cover for weak practice: no certificate", async () => {
  const { cookie, assessmentId } = await newParticipant("cert-practice-fail");
  await takeQuiz(baseUrl, cookie, assessmentId);
  const submissions = await submitTasks(baseUrl, cookie, assessmentId);
  await gradeAll(baseUrl, expertCookie, assessmentId, submissions, 30);

  const report = await get(`/api/assessments/${assessmentId}/report`, expertCookie).then((r) => r.json());
  assert.equal(report.score.total, 72); // выше проходных 70 ...
  assert.equal(report.score.checks.total.ok, true);
  assert.equal(report.score.checks.practical.ok, false); // ... но практика ниже своего порога
  assert.equal(report.score.outcome, "failed");

  const done = await finalize(assessmentId).then((r) => r.json());
  assert.equal(done.result, "failed");
  assert.equal(done.certificateNumber, null);
  const status = await get(`/api/assessments/${assessmentId}`, cookie).then((r) => r.json());
  assert.match(status.resultReason, /Практическая часть/);
});

test("the time limit is enforced by the server: an unsent theory part fails the attempt after the deadline", async () => {
  const { cookie, assessmentId } = await newParticipant("cert-timeout");
  await get(`/api/assessments/${assessmentId}/quiz`, cookie); // запускает таймер
  await pool.query("UPDATE assessments SET quiz_started_at = now() - make_interval(mins => $1) WHERE id = $2", [
    program.exam.timeLimitMinutes + 5,
    assessmentId,
  ]);
  const late = await fetch(`${baseUrl}/api/assessments/${assessmentId}/quiz-responses`, json(cookie, { responses: [] }));
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /истекло/);
  const status = await get(`/api/assessments/${assessmentId}`, cookie).then((r) => r.json());
  assert.equal(status.result, "failed");
  assert.equal(status.stage, "done");
});

test("answers sent within the limit after a slow start are accepted; unanswered questions count as wrong", async () => {
  const { cookie, assessmentId } = await newParticipant("cert-partial");
  const { questions } = await get(`/api/assessments/${assessmentId}/quiz`, cookie).then((r) => r.json());
  // Время вышло на клиенте: отправлен пустой набор ответов в пределах запаса.
  const res = await fetch(`${baseUrl}/api/assessments/${assessmentId}/quiz-responses`, json(cookie, { responses: [] }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.correctCount, 0);
  assert.equal(data.total, questions.length);
  assert.equal(data.theoryPassed, false);
});
