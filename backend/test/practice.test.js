const test = require("node:test");
const assert = require("node:assert/strict");
const { PROGRAM, startTestServer, uniqueEmail, registerPerson, cleanupPerson, json, pool } = require("../test-support/helpers");
const { programs, programScope } = require("../src/lib/programs");

// Тренировка: открытый пул вопросов с немедленным разбором и готовность по темам.

let server, baseUrl, cookie;
const email = uniqueEmail("practice");

test.before(async () => {
  ({ server, baseUrl } = await startTestServer());
  ({ cookie } = await registerPerson(baseUrl, { email }));
});

test.after(async () => {
  await cleanupPerson(email);
  server.close();
  await pool.end();
});

const get = (path, c = cookie) => fetch(`${baseUrl}${path}`, c ? { headers: { Cookie: c } } : undefined);

test("every program has both pools for every labor function, and enough exam questions for one attempt", async () => {
  for (const program of programs) {
    const scope = await programScope(program);
    const { rows } = await pool.query(
      `SELECT labor_function_id, count(*) FILTER (WHERE pool = 'exam')::int AS exam, count(*) FILTER (WHERE pool = 'practice')::int AS practice
       FROM quiz_questions WHERE labor_function_id = ANY($1) GROUP BY labor_function_id`,
      [scope.laborFunctionIds]
    );
    assert.equal(rows.length, scope.laborFunctionIds.length, program.slug);
    assert.ok(rows.every((r) => r.exam > 0 && r.practice > 0), `${program.slug}: ${JSON.stringify(rows)}`);
    const exam = rows.reduce((s, r) => s + r.exam, 0);
    assert.ok(exam >= program.exam.questions, `${program.slug}: ${exam} exam questions for an exam of ${program.exam.questions}`);
  }
});

test("practice requires a login", async () => {
  assert.equal((await get(`/api/practice/${PROGRAM}`, null)).status, 401);
  assert.equal((await get(`/api/practice/${PROGRAM}/questions`, null)).status, 401);
  assert.equal((await get("/api/practice/no-such")).status, 404);
});

test("a practice session serves only practice-pool questions of the program, optionally by topic", async () => {
  const questions = await get(`/api/practice/${PROGRAM}/questions?count=8`).then((r) => r.json());
  assert.equal(questions.length, 8);
  const { rows } = await pool.query("SELECT pool FROM quiz_questions WHERE id = ANY($1)", [questions.map((q) => q.id)]);
  assert.ok(rows.every((r) => r.pool === "practice"));
  assert.ok(questions.every((q) => q.options.length === 4 && q.optionOrder.length === 4 && !("correctIndex" in q)));

  const overview = await get(`/api/practice/${PROGRAM}`).then((r) => r.json());
  const topic = overview.topics.find((t) => t.questions >= 3);
  const byTopic = await get(`/api/practice/${PROGRAM}/questions?topic=${topic.slug}&count=20`).then((r) => r.json());
  assert.equal(byTopic.length, Math.min(20, topic.questions));
});

test("answering gives immediate feedback in the shown option order and feeds the readiness numbers", async () => {
  const before = await get(`/api/practice/${PROGRAM}`).then((r) => r.json());
  assert.equal(before.answered, 0);
  assert.equal(before.readinessPercent, 0);
  assert.ok(before.topics.every((t) => t.state === "new"));

  const [q1, q2] = await get(`/api/practice/${PROGRAM}/questions?count=2`).then((r) => r.json());
  const canonical = async (q) => (await pool.query("SELECT correct_index FROM quiz_questions WHERE id = $1", [q.id])).rows[0].correct_index;
  const post = (body) => fetch(`${baseUrl}/api/practice/answers`, json(cookie, body));

  const rightShown = q1.optionOrder.indexOf(await canonical(q1));
  const right = await post({ questionId: q1.id, selectedIndex: rightShown, optionOrder: q1.optionOrder }).then((r) => r.json());
  assert.deepEqual(right, { correct: true, correctIndex: rightShown });

  const q2Right = q2.optionOrder.indexOf(await canonical(q2));
  const wrong = await post({ questionId: q2.id, selectedIndex: (q2Right + 1) % 4, optionOrder: q2.optionOrder }).then((r) => r.json());
  assert.deepEqual(wrong, { correct: false, correctIndex: q2Right });

  assert.equal((await post({ questionId: q1.id, selectedIndex: 9, optionOrder: q1.optionOrder })).status, 400);

  let after = await get(`/api/practice/${PROGRAM}`).then((r) => r.json());
  assert.equal(after.answered, 2);
  assert.equal(after.correct, 1);

  // Считается последний ответ на вопрос: исправленная ошибка идёт в плюс.
  await post({ questionId: q2.id, selectedIndex: q2Right, optionOrder: q2.optionOrder });
  after = await get(`/api/practice/${PROGRAM}`).then((r) => r.json());
  assert.equal(after.answered, 2);
  assert.equal(after.correct, 2);

  // Следующая сессия начинает с вопросов, на которые ещё не отвечали.
  const next = await get(`/api/practice/${PROGRAM}/questions?count=5`).then((r) => r.json());
  assert.ok(next.every((q) => q.id !== q1.id && q.id !== q2.id));
});

test("exam-pool questions cannot be probed through the practice endpoint", async () => {
  const { rows } = await pool.query("SELECT id FROM quiz_questions WHERE pool = 'exam' LIMIT 1");
  const res = await fetch(`${baseUrl}/api/practice/answers`, json(cookie, { questionId: rows[0].id, selectedIndex: 0 }));
  assert.equal(res.status, 404);
});

test("GET /api/programs lists the catalog; the program page shows its labor functions, topics and bank size", async () => {
  const list = await get("/api/programs", null).then((r) => r.json());
  assert.equal(list.platform.name, "Периметр");
  // Пять направлений — по одному на профстандарт, в каждом три уровня; открыт пока один экзамен.
  assert.deepEqual(list.tracks.map((t) => t.standardCode).sort(), ["06.030", "06.032", "06.033", "06.034", "06.053"]);
  assert.equal(list.programs.length, 15);
  for (const t of list.tracks) assert.deepEqual(list.programs.filter((p) => p.track.slug === t.slug).map((p) => p.level), [1, 2, 3]);
  assert.deepEqual(list.programs.filter((p) => p.status === "active").map((p) => p.slug), ["cns-a"]);

  const program = await get(`/api/programs/${PROGRAM}`, null).then((r) => r.json());
  assert.deepEqual(program.generalizedFunctionsDetail.map((g) => g.code), ["A", "B"]);
  assert.equal(program.generalizedFunctionsDetail.flatMap((g) => g.laborFunctions).length, 6);
  assert.ok(program.topics.length > 5);
  assert.ok(program.bank.examQuestions >= program.exam.questions);
  assert.ok(program.bank.practiceQuestions > 0);
  assert.ok(program.bank.practicalTasks >= program.exam.practicalTasks);
});
