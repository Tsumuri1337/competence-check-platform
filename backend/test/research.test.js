const test = require("node:test");
const assert = require("node:assert/strict");
const {
  startTestServer,
  loginExpert,
  registerPerson,
  startAssessment,
  cleanupPerson,
  cleanupPersonById,
  json,
  pool,
} = require("../test-support/helpers");
const { MIN_GROUP } = require("../src/routes/research");

// Исследование: группы и личные коды, анонимные участники, диагностика, статистика.

let server, baseUrl, expertCookie, invite;
const emails = [];
const ids = [];

// Тесты регистрируют много участников с одного адреса; лимит по IP
// проверяется отдельным тестом, который временно его опускает.
process.env.SIGNUPS_PER_IP_HOUR = "100000";

test.before(async () => {
  ({ server, baseUrl } = await startTestServer());
  ({ cookie: expertCookie } = await loginExpert(baseUrl));
});

test.after(async () => {
  for (const e of emails) await cleanupPerson(e);
  for (const id of ids) await cleanupPersonById(id);
  if (invite) await pool.query("DELETE FROM invites WHERE id = $1", [invite.id]);
  await pool.query("DELETE FROM login_attempts WHERE key LIKE 'code-ip:%'");
  await pool.query("DELETE FROM signup_ip_log");
  await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { Cookie: expertCookie } });
  server.close();
  await pool.end();
});

const get = (path, cookie) => fetch(`${baseUrl}${path}`, cookie ? { headers: { Cookie: cookie } } : undefined);

async function newCode() {
  const res = await fetch(`${baseUrl}/api/research/invites/${invite.id}/codes`, json(expertCookie, { count: 1 }));
  return (await res.json()).codes[0];
}

const RESEARCH = { email: undefined, password: undefined, consent: undefined, fullName: "", researchConsent: true };

// Участник исследования приходит с личным кодом, без email и пароля.
async function joinViaInvite(prefix, extra = {}) {
  const code = await newCode();
  const { cookie, id } = await registerPerson(baseUrl, { ...RESEARCH, participantCode: code, ...extra });
  ids.push(id);
  return { cookie, id, code };
}

// Проходит диагностику: pickCorrect(index) решает, отвечать ли верно.
async function takeDiagnostic(cookie, pickCorrect = () => true) {
  const started = await fetch(`${baseUrl}/api/diagnostic`, json(cookie, {})).then((r) => r.json());
  const { rows } = await pool.query(
    `SELECT d.assignment FROM diagnostic_attempts d JOIN person_sessions s ON s.person_id = d.person_id
     WHERE s.token_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`,
    [cookie.split("=")[1]]
  );
  const order = new Map(rows[0].assignment.map((a) => [a.questionId, a.optionOrder]));
  const correct = await pool.query("SELECT id, correct_index FROM quiz_questions WHERE id = ANY($1)", [started.questions.map((q) => q.id)]);
  const right = new Map(correct.rows.map((r) => [r.id, order.get(r.id).indexOf(r.correct_index)]));
  const responses = started.questions.map((q, i) => ({ questionId: q.id, selectedIndex: pickCorrect(i) ? right.get(q.id) : (right.get(q.id) + 1) % 4, timeMs: 20000 }));
  return { started, res: await fetch(`${baseUrl}/api/diagnostic/responses`, json(cookie, { responses })) };
}

test("an expert creates a group and issues personal codes; a fresh code shows only the group name", async () => {
  assert.equal((await fetch(`${baseUrl}/api/research/invites`, json(null, { label: "x" }))).status, 401);
  const res = await fetch(`${baseUrl}/api/research/invites`, json(expertCookie, { label: "Тестовая группа" }));
  assert.equal(res.status, 201);
  invite = await res.json();

  assert.equal((await fetch(`${baseUrl}/api/research/invites/${invite.id}/codes`, json(null, { count: 3 }))).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/research/invites/${invite.id}/codes`, json(expertCookie, { count: 0 }))).status, 400);
  const created = await fetch(`${baseUrl}/api/research/invites/${invite.id}/codes`, json(expertCookie, { count: 3 })).then((r) => r.json());
  assert.equal(created.codes.length, 3);
  assert.equal(new Set(created.codes).size, 3);
  for (const c of created.codes) assert.match(c, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);

  const list = await get(`/api/research/invites/${invite.id}/codes`, expertCookie).then((r) => r.json());
  assert.deepEqual(list.map((c) => c.state), ["free", "free", "free"]);

  // Регистр, пробелы и дефис при вводе не важны; свежий код ничего не создаёт.
  const typed = ` ${created.codes[0].toLowerCase().replace("-", " ")} `;
  const entered = await fetch(`${baseUrl}/api/people/code`, json(null, { code: typed }));
  assert.equal(entered.status, 200);
  assert.deepEqual(await entered.json(), { state: "new", label: "Тестовая группа", code: created.codes[0] });
  assert.equal(entered.headers.get("set-cookie"), null);
  assert.equal((await fetch(`${baseUrl}/api/people/code`, json(null, { code: "ZZZZ-ZZZZ" }))).status, 404);
});

test("a code signs up exactly one person and afterwards signs that person back in", async () => {
  const { id, code } = await joinViaInvite("research-once");
  // Второй учётной записи по тому же коду не будет.
  await assert.rejects(registerPerson(baseUrl, { ...RESEARCH, participantCode: code }), /уже использован/);
  // Тот же код возвращает к своей учётной записи, например с другого устройства.
  const back = await fetch(`${baseUrl}/api/people/code`, json(null, { code }));
  assert.deepEqual(await back.json(), { state: "returning" });
  const cookie = back.headers.get("set-cookie").split(";")[0];
  const me = await get("/api/people/me", cookie).then((r) => r.json());
  assert.equal(me.id, id);
  assert.equal(me.participantCode, code);
  const list = await get(`/api/research/invites/${invite.id}/codes`, expertCookie).then((r) => r.json());
  assert.equal(list.find((c) => c.code === code).state, "used");
});

test("a participant chooses whether to share a name; only shared names reach the organizer", async () => {
  // Выбрал «Указать имя», но не написал его.
  await assert.rejects(registerPerson(baseUrl, { ...RESEARCH, participantCode: await newCode(), hideName: false }), /укажите имя/);

  const named = await joinViaInvite("research-named", { fullName: "Открытова Анна", hideName: false });
  // Анонимный участник: имя из формы не сохраняется вовсе.
  const anon = await joinViaInvite("research-anon2", { fullName: "Тайнов Тайна", hideName: true });
  const stored = (await pool.query("SELECT full_name FROM people WHERE id = $1", [anon.id])).rows[0];
  assert.equal(stored.full_name, null);

  const list = await get(`/api/research/invites/${invite.id}/codes`, expertCookie).then((r) => r.json());
  assert.equal(list.find((c) => c.code === named.code).name, "Открытова Анна");
  assert.equal(list.find((c) => c.code === anon.code).name, null);
  assert.ok(!JSON.stringify(list).includes("Тайнов"));
});

test("a research sign-up needs a personal code, not just the group", async () => {
  await assert.rejects(registerPerson(baseUrl, { ...RESEARCH, inviteCode: invite.code }), /личный код/);
});

test("wrong codes and sign-ups are limited per address", async () => {
  await pool.query("DELETE FROM login_attempts WHERE key LIKE 'code-ip:%'");
  for (let i = 0; i < 20; i++) assert.equal((await fetch(`${baseUrl}/api/people/code`, json(null, { code: `WRONG${i}` }))).status, 404);
  // Дальше даже верный код с этого адреса не принимается, пока не пройдёт окно.
  const code = await newCode();
  const blocked = await fetch(`${baseUrl}/api/people/code`, json(null, { code }));
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get("retry-after"));
  await pool.query("DELETE FROM login_attempts WHERE key LIKE 'code-ip:%'");

  // Лимит регистраций с адреса за час.
  process.env.SIGNUPS_PER_IP_HOUR = "0";
  try {
    await assert.rejects(registerPerson(baseUrl, { ...RESEARCH, participantCode: code }), /429/);
  } finally {
    process.env.SIGNUPS_PER_IP_HOUR = "100000";
  }
  // Сам IP не хранится, только HMAC.
  const { rows } = await pool.query("SELECT ip_hash FROM signup_ip_log LIMIT 1");
  assert.match(rows[0].ip_hash, /^[0-9a-f]{64}$/);
  // Код после отказа остался свободным.
  const list = await get(`/api/research/invites/${invite.id}/codes`, expertCookie).then((r) => r.json());
  assert.equal(list.find((c) => c.code === code).state, "free");
});

test("profile options are public and match what registration accepts", async () => {
  const options = await get("/api/profile-options").then((r) => r.json());
  assert.deepEqual(options.gender.map((o) => o.value), ["male", "female"]);
  assert.ok(options.status.length >= 5 && options.ageBands.length === 5);
});

test("joining via an invite needs research consent; the name is optional", async () => {
  await assert.rejects(registerPerson(baseUrl, { ...RESEARCH, researchConsent: undefined, participantCode: await newCode() }), /исследовании/);

  const { cookie, id: personId } = await joinViaInvite("research-anon");
  const me = await get("/api/people/me", cookie).then((r) => r.json());
  assert.equal(me.fullName, null);
  assert.equal(me.email, null);
  const stored = (await pool.query("SELECT email, email_hash, password_hash FROM people WHERE id = $1", [personId])).rows[0];
  assert.deepEqual(stored, { email: null, email_hash: null, password_hash: null });
  assert.equal(me.research, true);
  assert.equal(me.profile.gender, "female");
  assert.equal(me.profile.age, 21);
  assert.deepEqual(me.diagnostic, { state: "none" });

  // Анонимно сдать экзамен на сертификат нельзя — имя будет в сертификате.
  const exam = await fetch(`${baseUrl}/api/assessments`, json(cookie, { programSlug: "cns-a" }));
  assert.equal(exam.status, 409);
  assert.equal((await exam.json()).needName, true);
  // После того как имя добавлено, экзамен открывается.
  assert.equal((await fetch(`${baseUrl}/api/people/me`, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ fullName: "Анонимов Аноним" }) })).status, 200);
  const id = await startAssessment(baseUrl, cookie);
  assert.ok(id);
  // Пока экзамен идёт, имя удалить нельзя.
  const clear = await fetch(`${baseUrl}/api/people/me`, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ fullName: "" }) });
  assert.equal(clear.status, 409);
});

test("a hidden name is not shown to the expert, even when it is set", async () => {
  const { cookie, id } = await joinViaInvite("research-hidden");
  // Имя добавлено позже для экзамена, но скрыто от эксперта.
  const patched = await fetch(`${baseUrl}/api/people/me`, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ fullName: "Скрытов Скрыт", hideName: true }) });
  assert.equal(patched.status, 200);
  const attemptId = await startAssessment(baseUrl, cookie);
  const queue = await get("/api/assessments", expertCookie).then((r) => r.json());
  const row = queue.find((a) => a.id === attemptId);
  assert.equal(row.fullName, `Участник №${id}`);
  assert.equal(row.email, null);
  const report = await get(`/api/assessments/${attemptId}/report`, expertCookie).then((r) => r.json());
  assert.ok(!JSON.stringify(report).includes("Скрытов"));
});

test("the diagnostic draws 6 practice-pool questions per standard, hides answers and is taken once", async () => {
  const { cookie } = await joinViaInvite("research-diag");
  const { started, res } = await takeDiagnostic(cookie, (i) => i % 3 !== 0);
  assert.equal(started.questions.length, 30);
  const perStandard = {};
  for (const q of started.questions) perStandard[q.standard] = (perStandard[q.standard] || 0) + 1;
  assert.deepEqual(Object.values(perStandard), [6, 6, 6, 6, 6]);
  assert.ok(started.questions.every((q) => q.options.length === 4 && !("correctIndex" in q)));
  const pools = await pool.query("SELECT DISTINCT pool FROM quiz_questions WHERE id = ANY($1)", [started.questions.map((q) => q.id)]);
  assert.deepEqual(pools.rows.map((r) => r.pool), ["practice"]);

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { correct: 20, total: 30, percent: 67 });
  // Второй раз — нельзя: исследованию нужен первый результат.
  assert.equal((await fetch(`${baseUrl}/api/diagnostic/responses`, json(cookie, { responses: [] }))).status, 409);
  assert.equal((await fetch(`${baseUrl}/api/diagnostic`, json(cookie, {}))).status, 409);

  const result = await get("/api/diagnostic/result", cookie).then((r) => r.json());
  assert.equal(result.percent, 67);
  assert.equal(result.byStandard.length, 5);
  assert.equal(result.byStandard.reduce((s, b) => s + b.total, 0), 30);
  assert.ok(result.participants >= 1 && result.averagePercent !== null);
  assert.ok(result.byLevel.length >= 2);
});

test("research statistics are anonymous, group by profile and hide groups smaller than the minimum", async () => {
  // Ещё несколько участников: студенты и работающие специалисты.
  for (let i = 0; i < MIN_GROUP; i++) {
    const { cookie } = await joinViaInvite(`research-spec-${i}`, { status: "ib_specialist", studyYear: undefined, ibExperience: "3_5", gender: "male", age: 34 });
    await takeDiagnostic(cookie, () => true);
  }
  const s = await get(`/api/research/summary?invite=${invite.id}`, expertCookie).then((r) => r.json());
  assert.equal(s.funnel.completed, 1 + MIN_GROUP);
  assert.ok(s.overall.percent > 0);
  const status = s.dimensions.find((d) => d.key === "status");
  const specialists = status.groups.find((g) => g.value === "ib_specialist");
  assert.equal(specialists.n, MIN_GROUP);
  assert.equal(specialists.percent, 100);
  assert.equal(specialists.byStandard["06.032"], 100);
  const students = status.groups.find((g) => g.value === "student");
  assert.equal(students.n, 1);
  assert.equal(students.hidden, true);
  assert.equal("percent" in students, false);

  const csv = await get("/api/research/export.csv", expertCookie);
  assert.equal(csv.status, 200);
  const bytes = Buffer.from(await csv.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]); // BOM — чтобы Excel открыл UTF-8
  const text = bytes.toString("utf8");
  assert.match(text.split("\r\n")[0], /^﻿№;Приглашение;Пол;Возраст/);
  assert.ok(text.includes("Тестовая группа"));
  for (const secret of ["Скрытов", "Анонимов", "Открытова", "@test.local"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.equal((await get("/api/research/export.csv")).status, 401);
});

test("a disabled group takes no new codes, but registered people can still come back", async () => {
  const fresh = await newCode();
  const { code: usedCode } = await joinViaInvite("research-before-close");
  await fetch(`${baseUrl}/api/research/invites/${invite.id}/active`, json(expertCookie, { active: false }));
  assert.equal((await fetch(`${baseUrl}/api/people/code`, json(null, { code: fresh }))).status, 404);
  await assert.rejects(registerPerson(baseUrl, { ...RESEARCH, participantCode: fresh }), /уже использован|не найден/);
  assert.equal((await fetch(`${baseUrl}/api/people/code`, json(null, { code: usedCode }))).status, 200);
  const list = await get("/api/research/invites", expertCookie).then((r) => r.json());
  const row = list.find((i) => i.id === invite.id);
  assert.equal(row.active, false);
  assert.ok(row.registered >= 4 && row.completed >= 4);
});
