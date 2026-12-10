const db = require("../db");
const { verifyPassword } = require("./auth");
const { emailBlindIndex } = require("./pii");

// Проверки перед публичным запуском (NODE_ENV=production): демо-учётки из
// seed.js описаны в открытом репозитории, поэтому с ними сервер наружу не
// поднимается. Эксперту нужно сменить пароль, демо-участника — удалить.
const DEMO_EXPERT = { email: "expert@example.ru", password: "expert-demo-123" };
const DEMO_PARTICIPANT = { email: "participant@example.ru", password: "participant123" };

async function refuseDemoAccountsInProduction() {
  if (process.env.NODE_ENV !== "production") return;
  const problems = [];
  const expert = await db.query("SELECT password_hash FROM reviewers WHERE email = $1", [DEMO_EXPERT.email]);
  if (expert.rows[0] && verifyPassword(DEMO_EXPERT.password, expert.rows[0].password_hash)) {
    problems.push(`у эксперта ${DEMO_EXPERT.email} демо-пароль из репозитория — смените: node src/create-expert.js "Имя" ${DEMO_EXPERT.email} <новый пароль>`);
  }
  const participant = await db.query("SELECT password_hash FROM people WHERE email_hash = $1", [emailBlindIndex(DEMO_PARTICIPANT.email)]);
  if (participant.rows[0] && verifyPassword(DEMO_PARTICIPANT.password, participant.rows[0].password_hash)) {
    problems.push(`есть демо-участник ${DEMO_PARTICIPANT.email} с паролем из репозитория — удалите его или смените пароль`);
  }
  if (problems.length) throw new Error(`Публичный запуск остановлен:\n- ${problems.join("\n- ")}`);
}

module.exports = { refuseDemoAccountsInProduction, DEMO_EXPERT, DEMO_PARTICIPANT };
