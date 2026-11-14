const test = require("node:test");
const assert = require("node:assert/strict");
const {
  startTestServer,
  uniqueEmail,
  loginExpert,
  registerPerson,
  startAssessment,
  takeQuiz,
  submitTasks,
  cleanupPerson,
  json,
  pool,
} = require("../test-support/helpers");

// Кабинет эксперта: очередь, отчёт по попытке, оценка практики.

let server, baseUrl, expertCookie, personCookie, assessmentId, submissions;
const email = uniqueEmail("expert");
const fullName = "Очередев Пётр Ильич";

test.before(async () => {
  ({ server, baseUrl } = await startTestServer());
  ({ cookie: expertCookie } = await loginExpert(baseUrl));
  ({ cookie: personCookie } = await registerPerson(baseUrl, { email, fullName }));
  assessmentId = await startAssessment(baseUrl, personCookie);
  await takeQuiz(baseUrl, personCookie, assessmentId);
  submissions = await submitTasks(baseUrl, personCookie, assessmentId, "Ответ для проверки экспертом.");
});

test.after(async () => {
  await cleanupPerson(email);
  await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { Cookie: expertCookie } });
  server.close();
  await pool.end();
});

const get = (path, cookie = expertCookie) => fetch(`${baseUrl}${path}`, cookie ? { headers: { Cookie: cookie } } : undefined);
const score = (submissionId, body, cookie = expertCookie, attempt = assessmentId) =>
  fetch(`${baseUrl}/api/assessments/${attempt}/practical-submissions/${submissionId}/score`, json(cookie, body));

test("expert routes require an expert session — a participant session is not enough", async () => {
  for (const cookie of [null, personCookie]) {
    assert.equal((await get("/api/assessments", cookie)).status, 401);
    assert.equal((await get(`/api/assessments/${assessmentId}/report`, cookie)).status, 401);
    assert.equal((await score(submissions[0].submissionId, { score: 100 }, cookie)).status, 401);
  }
});

test("the queue shows the attempt in the review stage with its ungraded answers", async () => {
  const queue = await get("/api/assessments?stage=review").then((r) => r.json());
  const row = queue.find((a) => a.id === assessmentId);
  assert.ok(row, "attempt awaiting review must be in the queue");
  assert.equal(row.fullName, fullName);
  assert.equal(row.email, email);
  assert.equal(row.program.code, "CNS-A");
  assert.equal(row.ungraded, submissions.length);
  assert.equal(row.scoreProvisional, true);

  const done = await get("/api/assessments?stage=done").then((r) => r.json());
  assert.equal(done.some((a) => a.id === assessmentId), false);
});

test("the report shows the participant, the theory answers, the answers with rubrics, and logs the access", async () => {
  const report = await get(`/api/assessments/${assessmentId}/report`).then((r) => r.json());
  assert.equal(report.attempt.fullName, fullName);
  assert.equal(report.attempt.stage, "review");
  assert.equal(report.quiz.questions.length, report.attempt.program.exam.questions);
  assert.ok(report.quiz.questions.every((q) => q.correct));
  assert.equal(report.practicalSubmissions.length, submissions.length);
  assert.ok(report.practicalSubmissions.every((s) => s.rubric && s.submission_text === "Ответ для проверки экспертом." && s.reviewer_score === null));
  assert.ok(report.topicBreakdown.length > 0);
  assert.equal(report.certificate, null);

  const log = await pool.query("SELECT action FROM access_log WHERE assessment_id = $1", [assessmentId]);
  assert.ok(log.rows.some((r) => r.action === "view_report"));
  assert.equal((await get("/api/assessments/999999999/report")).status, 404);
});

test("grading validates the score, belongs to the attempt in the URL, and can be corrected before the result", async () => {
  const id = submissions[0].submissionId;
  for (const bad of [{ score: 101 }, { score: -1 }, { score: "80" }, {}]) assert.equal((await score(id, bad)).status, 400);
  assert.equal((await score(id, { score: 80 }, expertCookie, assessmentId + 100000)).status, 404);

  const first = await score(id, { score: 40, notes: "Нет порядка проверки настройки" }).then((r) => r.json());
  assert.equal(first.score, 40);
  assert.equal(first.attemptScore.provisional, true); // второе задание ещё не оценено

  const corrected = await score(id, { score: 70, notes: "Пересмотрено" });
  assert.equal(corrected.status, 200);
  const report = await get(`/api/assessments/${assessmentId}/report`).then((r) => r.json());
  const graded = report.practicalSubmissions.find((s) => s.id === id);
  assert.equal(graded.reviewer_score, 70);
  assert.equal(graded.reviewer_notes, "Пересмотрено");
  assert.equal(report.canFinalize, false);
});
