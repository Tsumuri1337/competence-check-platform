// Общие утилиты для тестов. Каждый тестовый файл поднимает приложение на
// случайном порту (app.listen(0)) и работает через обычный fetch — без
// supertest/nock, без новых зависимостей. Тесты создают только свои
// собственные строки (с уникальным email) и подчищают их за собой в
// after() — поэтому набор безопасно гонять как на CI-инстансе Postgres
// (свежая БД), так и на локальной dev-БД разработчика (общие данные
// профстандартов не трогаются).
const app = require("../src/server");
const { pool } = require("../src/db");
const { emailBlindIndex } = require("../src/lib/pii");

// Единственная активная программа сертификации (content/programs.json).
const PROGRAM = "cns-a";

async function startTestServer() {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, baseUrl: `http://localhost:${server.address().port}` };
}

function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
}

function cookieFrom(res) {
  return res.headers.get("set-cookie").split(";")[0];
}

const json = (cookie, body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
  body: JSON.stringify(body),
});

// Логинится демо-экспертом (см. backend/src/seed.js) и возвращает заголовок
// Cookie — глобального cookie jar в fetch нет, куку передаём вручную.
const EXPERT_EMAIL = "expert@example.ru";
async function loginExpert(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/login`, json(null, { email: EXPERT_EMAIL, password: "expert-demo-123" }));
  if (!res.ok) throw new Error("Не удалось войти демо-экспертом — проверьте, что seed.js применён");
  return { cookie: cookieFrom(res), expert: await res.json() };
}

const TEST_PASSWORD = "test-password-123";

// Профиль исследования по умолчанию — пол, возраст и остальные обязательные поля.
const PROFILE = { gender: "female", age: 21, status: "student", studyYear: 4, educationLevel: "bachelor", educationField: "ib", ibExperience: "none", learningSources: ["university"] };

// Регистрирует участника и возвращает { cookie, id }. extra — поля поверх
// профиля по умолчанию (inviteCode, researchConsent, hideName и т.п.).
async function registerPerson(baseUrl, { email, fullName = "Тестовый Участник", ...extra }) {
  const res = await fetch(`${baseUrl}/api/people/register`, json(null, { ...PROFILE, fullName, email, password: TEST_PASSWORD, consent: true, ...extra }));
  if (res.status !== 201) throw new Error(`Регистрация не удалась: ${res.status} ${await res.text()}`);
  return { cookie: cookieFrom(res), id: (await res.json()).id };
}

// Начинает попытку экзамена от имени вошедшего участника.
async function startAssessment(baseUrl, cookie, programSlug = PROGRAM) {
  const res = await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug }));
  if (res.status !== 201) throw new Error(`Старт попытки не удался: ${res.status} ${await res.text()}`);
  return (await res.json()).assessmentId;
}

// Отвечает на теоретическую часть: pickCorrect(question) решает, отвечать ли
// верно; timeMs — время на вопрос. backdateMinutes сдвигает старт теста в
// прошлое: тест отвечает мгновенно, а сервер не принимает суммарное время
// больше реально прошедшего (по умолчанию 30 — в пределах лимита программы).
async function takeQuiz(baseUrl, cookie, assessmentId, { pickCorrect = () => true, timeMs = 15000, backdateMinutes = 30 } = {}) {
  const quizRes = await fetch(`${baseUrl}/api/assessments/${assessmentId}/quiz`, { headers: { Cookie: cookie } });
  if (!quizRes.ok) return quizRes;
  const { questions } = await quizRes.json();
  if (backdateMinutes) {
    await pool.query("UPDATE assessments SET quiz_started_at = now() - make_interval(mins => $1) WHERE id = $2", [backdateMinutes, assessmentId]);
  }
  const { rows } = await pool.query("SELECT quiz_assignment FROM assessments WHERE id = $1", [assessmentId]);
  const order = new Map(rows[0].quiz_assignment.map((a) => [a.questionId, a.optionOrder]));
  const meta = await pool.query(
    `SELECT q.id, q.correct_index, gf.qualification_level AS level FROM quiz_questions q
     LEFT JOIN labor_functions lf ON lf.id = q.labor_function_id LEFT JOIN generalized_functions gf ON gf.id = lf.generalized_function_id
     WHERE q.id = ANY($1)`,
    [questions.map((q) => q.id)]
  );
  const byId = new Map(meta.rows.map((r) => [r.id, r]));
  const responses = questions.map((q, i) => {
    const m = byId.get(q.id);
    const correctShown = order.get(q.id).indexOf(m.correct_index);
    return { questionId: q.id, selectedIndex: pickCorrect(m, i) ? correctShown : (correctShown + 1) % 4, timeMs };
  });
  return fetch(`${baseUrl}/api/assessments/${assessmentId}/quiz-responses`, json(cookie, { responses }));
}

// Отправляет ответы на все практические задания попытки.
async function submitTasks(baseUrl, cookie, assessmentId, text = "Решение: сегментирую сеть, настраиваю межсетевой экран, VPN, журналирование.") {
  const tasks = await fetch(`${baseUrl}/api/assessments/${assessmentId}/practical-task`, { headers: { Cookie: cookie } }).then((r) => r.json());
  const ids = [];
  for (const t of tasks) {
    const r = await fetch(`${baseUrl}/api/assessments/${assessmentId}/practical-submission`, json(cookie, { taskId: t.id, submissionText: text })).then((x) => x.json());
    ids.push({ taskId: t.id, submissionId: r.submissionId });
  }
  return ids;
}

// Эксперт ставит одну и ту же оценку всем ответам попытки.
async function gradeAll(baseUrl, expertCookie, assessmentId, submissions, score) {
  for (const s of submissions) {
    const res = await fetch(`${baseUrl}/api/assessments/${assessmentId}/practical-submissions/${s.submissionId}/score`, json(expertCookie, { score }));
    if (!res.ok) throw new Error(`Оценка не сохранена: ${res.status} ${await res.text()}`);
  }
}

// Полная очистка попытки: всё, что на неё ссылается и не удаляется каскадом.
async function cleanupAssessment(assessmentId) {
  await pool.query("DELETE FROM issued_certificates WHERE assessment_id = $1", [assessmentId]);
  await pool.query("DELETE FROM access_log WHERE assessment_id = $1", [assessmentId]);
  await pool.query("DELETE FROM assessments WHERE id = $1", [assessmentId]);
}

// Сессии и тренировочные ответы удаляются каскадом вместе с участником.
async function cleanupPersonById(id) {
  const assessments = await pool.query("SELECT id FROM assessments WHERE person_id = $1", [id]);
  for (const a of assessments.rows) await cleanupAssessment(a.id);
  await pool.query("DELETE FROM people WHERE id = $1", [id]);
}

async function cleanupPerson(email) {
  const { rows } = await pool.query("SELECT id FROM people WHERE email_hash = $1", [emailBlindIndex(email)]);
  for (const { id } of rows) await cleanupPersonById(id);
  await pool.query("DELETE FROM login_attempts WHERE key = $1", [`person-email:${email.toLowerCase()}`]);
}

module.exports = {
  cleanupPersonById,
  PROFILE,
  PROGRAM,
  EXPERT_EMAIL,
  startTestServer,
  uniqueEmail,
  loginExpert,
  registerPerson,
  startAssessment,
  takeQuiz,
  submitTasks,
  gradeAll,
  cleanupAssessment,
  cleanupPerson,
  cookieFrom,
  json,
  TEST_PASSWORD,
  pool,
};
