const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PROGRAM,
  startTestServer,
  uniqueEmail,
  registerPerson,
  takeQuiz,
  cleanupPerson,
  json,
  pool,
} = require("../test-support/helpers");
const { programBySlug, programScope } = require("../src/lib/programs");
const { stratifiedSample } = require("../src/routes/assessments");

let server, baseUrl, cookie;
const email = uniqueEmail("flow");
const otherEmail = uniqueEmail("flow-other");
const program = programBySlug.get(PROGRAM);
let assessmentId;

test.before(async () => {
  ({ server, baseUrl } = await startTestServer());
  ({ cookie } = await registerPerson(baseUrl, { email }));
});

test.after(async () => {
  await cleanupPerson(email);
  await cleanupPerson(otherEmail);
  server.close();
  await pool.end();
});

const get = (path, c = cookie) => fetch(`${baseUrl}${path}`, { headers: { Cookie: c } });

test("starting an attempt requires a logged-in participant and an active program", async () => {
  assert.equal((await fetch(`${baseUrl}/api/assessments`, json(null, { programSlug: PROGRAM }))).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: "no-such" }))).status, 404);
  // Программа объявлена, но экзамен по ней ещё не открыт.
  assert.equal((await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: "cns-p" }))).status, 409);
});

test("POST /api/assessments starts an attempt; a second active attempt is refused", async () => {
  const res = await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: PROGRAM }));
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.stage, "theory");
  assessmentId = data.assessmentId;

  const again = await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: PROGRAM }));
  assert.equal(again.status, 409);
  assert.equal((await again.json()).assessmentId, assessmentId);
});

test("stratified sampling takes from every group before taking a second item from any", () => {
  const groups = new Map([
    ["a", [1, 2, 3, 4, 5, 6, 7, 8]],
    ["b", [11, 12]],
    ["c", [21]],
  ]);
  const three = stratifiedSample(groups, 3);
  assert.equal(new Set(three.map((id) => Math.floor(id / 10))).size, 3);
  assert.equal(stratifiedSample(groups, 100).length, 11); // не больше, чем есть
});

test("the theory part draws the program's number of questions from the exam pool of its labor functions, hides answers, starts the timer", async () => {
  const res = await get(`/api/assessments/${assessmentId}/quiz`);
  assert.equal(res.status, 200);
  const quiz = await res.json();
  assert.equal(quiz.questions.length, program.exam.questions);
  for (const q of quiz.questions) {
    assert.equal(q.options.length, 4);
    assert.equal("correctIndex" in q, false);
    assert.equal("correct_index" in q, false);
  }
  assert.equal(quiz.timeLimitMinutes, program.exam.timeLimitMinutes);
  assert.equal(new Date(quiz.deadline) - new Date(quiz.startedAt), program.exam.timeLimitMinutes * 60000);

  const scope = await programScope(program);
  const { rows } = await pool.query("SELECT pool, labor_function_id FROM quiz_questions WHERE id = ANY($1)", [quiz.questions.map((q) => q.id)]);
  assert.ok(rows.every((r) => r.pool === "exam"), "practice-pool questions must never appear in an exam");
  assert.ok(rows.every((r) => scope.laborFunctionIds.includes(r.labor_function_id)));
  assert.equal(new Set(rows.map((r) => r.labor_function_id)).size, scope.laborFunctionIds.length, "every labor function of the program is represented");
});

test("the draw and the timer start are stable across repeated calls", async () => {
  const [a, b] = await Promise.all([get(`/api/assessments/${assessmentId}/quiz`), get(`/api/assessments/${assessmentId}/quiz`)]).then((rs) =>
    Promise.all(rs.map((r) => r.json()))
  );
  assert.deepEqual(a.questions, b.questions);
  assert.equal(a.startedAt, b.startedAt);
});

test("practical tasks are locked until the theory part is submitted", async () => {
  assert.equal((await get(`/api/assessments/${assessmentId}/practical-task`)).status, 409);
  assert.equal((await get(`/api/assessments/${assessmentId}/result`)).status, 409);
});

test("correct answers score through the shuffled option order; answers can be submitted only once", async () => {
  const res = await takeQuiz(baseUrl, cookie, assessmentId);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.correctCount, program.exam.questions);
  assert.equal(data.theoryPercent, 100);
  assert.equal(data.theoryPassed, true);
  assert.equal(data.stage, "practical");

  const again = await fetch(`${baseUrl}/api/assessments/${assessmentId}/quiz-responses`, json(cookie, { responses: [] }));
  assert.equal(again.status, 409);
  assert.equal((await get(`/api/assessments/${assessmentId}/quiz`)).status, 409);
});

test("the attempt goes to review only once every ASSIGNED task has an answer", async () => {
  const tasks = await get(`/api/assessments/${assessmentId}/practical-task`).then((r) => r.json());
  assert.equal(tasks.length, program.exam.practicalTasks);
  assert.ok(tasks.every((t) => t.submissionText === null && !("rubric" in t)), "the rubric is never shown to the participant");

  const post = (body) => fetch(`${baseUrl}/api/assessments/${assessmentId}/practical-submission`, json(cookie, body));
  assert.equal((await post({ taskId: tasks[0].id, submissionText: "   " })).status, 400);
  assert.equal((await post({ taskId: 999999, submissionText: "чужое задание" })).status, 400);

  const first = await post({ taskId: tasks[0].id, submissionText: "Ответ на первое задание" }).then((r) => r.json());
  assert.equal(first.stage, "practical");
  // Сохранённый ответ возвращается — страницу можно обновить и продолжить.
  const reloaded = await get(`/api/assessments/${assessmentId}/practical-task`).then((r) => r.json());
  assert.equal(reloaded[0].submissionText, "Ответ на первое задание");

  const last = await post({ taskId: tasks[1].id, submissionText: "Ответ на второе задание" }).then((r) => r.json());
  assert.equal(last.stage, "review");

  const status = await get(`/api/assessments/${assessmentId}`).then((r) => r.json());
  assert.equal(status.stage, "review");
  assert.equal(status.result, null);
});

test("while under review the participant sees the theory score only — no total, no expert-side flags", async () => {
  const result = await get(`/api/assessments/${assessmentId}/result`).then((r) => r.json());
  assert.equal(result.score.total, null);
  assert.deepEqual(result.score.components.map((c) => c.key), ["theory"]);
  assert.equal(result.score.flags, undefined);
  assert.ok(result.topicBreakdown.length > 0);
  assert.ok(result.practical.every((p) => p.score === null && p.notes === null));
  assert.equal(result.feedback, null);
});

test("another participant cannot read or answer someone else's attempt", async () => {
  const other = await registerPerson(baseUrl, { email: otherEmail });
  for (const path of ["", "/quiz", "/practical-task", "/result"]) {
    assert.equal((await get(`/api/assessments/${assessmentId}${path}`, other.cookie)).status, 404, path);
  }
  const post = await fetch(`${baseUrl}/api/assessments/${assessmentId}/practical-submission`, json(other.cookie, { taskId: 1, submissionText: "x" }));
  assert.equal(post.status, 404);
});
