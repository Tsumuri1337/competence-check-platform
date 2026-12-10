const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, uniqueEmail, registerPerson, cleanupPerson, cookieFrom, json, TEST_PASSWORD, PROFILE, pool } = require("../test-support/helpers");

let server, baseUrl;
const emails = [];
// Неудачные входы этого файла пишутся и в счётчик по IP (общий для всех
// тестов на localhost) — подчищаем их, как auth.test.js, иначе после
// нескольких прогонов подряд IP упирается в лимит и падают чужие тесты.
const startedAt = new Date();
function newEmail(prefix) {
  const e = uniqueEmail(prefix);
  emails.push(e);
  return e;
}

test.before(async () => {
  ({ server, baseUrl } = await startTestServer());
});

test.after(async () => {
  for (const e of emails) await cleanupPerson(e);
  await pool.query("DELETE FROM login_attempts WHERE key LIKE 'ip:%' AND at >= $1", [startedAt]);
  server.close();
  await pool.end();
});

const post = (path, body, cookie) => fetch(`${baseUrl}${path}`, json(cookie, body));

test("register validates the email, password, consent and the research profile", async () => {
  const base = { ...PROFILE, fullName: "Иван Петров", email: newEmail("reg-invalid"), password: TEST_PASSWORD, consent: true };
  for (const [patch, needle] of [
    [{ fullName: "Ив" }, "ФИО"],
    [{ email: "not-an-email" }, "email"],
    [{ gender: undefined }, "Пол"],
    [{ age: 9 }, "возраст"],
    [{ age: "двадцать" }, "возраст"],
    [{ status: "boss" }, "Кто вы сейчас"],
    [{ studyYear: 9 }, "курс"],
    [{ learningSources: ["tiktok"] }, "источник"],
    [{ inviteCode: "no-such-code" }, "личный код"],
    [{ password: "short" }, "пароль"],
    [{ consent: false }, "согласие"],
  ]) {
    const res = await post("/api/people/register", { ...base, ...patch });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, new RegExp(needle));
  }
});

test("register -> me -> logout -> login cycle", async () => {
  const email = newEmail("reg-cycle");
  const { cookie } = await registerPerson(baseUrl, { email, fullName: "Анна Смирнова" });

  const me = await fetch(`${baseUrl}/api/people/me`, { headers: { Cookie: cookie } }).then((r) => r.json());
  assert.equal(me.email, email);
  assert.equal(me.fullName, "Анна Смирнова");
  assert.deepEqual(me.attempts, []);
  assert.deepEqual(me.certificates, []);
  // Прежнего разделения «кандидат / сотрудник» больше нет.
  assert.equal("context" in me, false);

  await post("/api/people/logout", {}, cookie);
  assert.equal((await fetch(`${baseUrl}/api/people/me`, { headers: { Cookie: cookie } })).status, 401);

  const bad = await post("/api/people/login", { email, password: "wrong-password-1" });
  assert.equal(bad.status, 401);
  const good = await post("/api/people/login", { email: email.toUpperCase(), password: TEST_PASSWORD });
  assert.equal(good.status, 200);
  const again = await fetch(`${baseUrl}/api/people/me`, { headers: { Cookie: cookieFrom(good) } });
  assert.equal(again.status, 200);
});

test("an expert session cookie is not accepted as a participant session and vice versa", async () => {
  const email = newEmail("reg-separate");
  const { cookie } = await registerPerson(baseUrl, { email });
  const expertCookie = cookie.replace("person_session=", "reviewer_session=");
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: expertCookie } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/assessments`, { headers: { Cookie: cookie } })).status, 401);
});

test("repeated failed participant logins lock the email out", async () => {
  const email = newEmail("reg-lockout");
  await registerPerson(baseUrl, { email });
  for (let i = 0; i < 5; i++) assert.equal((await post("/api/people/login", { email, password: "wrong-password-1" })).status, 401);
  const locked = await post("/api/people/login", { email, password: TEST_PASSWORD });
  assert.equal(locked.status, 429);
});
