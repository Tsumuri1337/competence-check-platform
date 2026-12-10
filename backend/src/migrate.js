const fs = require("fs");
const path = require("path");
const { pool } = require("./db");
const { encrypt, emailBlindIndex, isEncrypted } = require("./lib/pii");

const SCHEMA_PATH = path.join(__dirname, "schema.sql");

// Шифрует ПДн, записанные до появления шифрования (идемпотентно: уже
// зашифрованные строки пропускаются).
async function encryptExistingPeople() {
  const { rows } = await pool.query("SELECT id, full_name, email FROM people");
  let count = 0;
  for (const p of rows) {
    const done = (v) => v == null || isEncrypted(v);
    if (done(p.email) && done(p.full_name)) continue;
    const plainEmail = done(p.email) ? null : p.email;
    await pool.query("UPDATE people SET full_name = $1, email = $2, email_hash = COALESCE($3, email_hash) WHERE id = $4", [
      done(p.full_name) ? p.full_name : encrypt(p.full_name),
      done(p.email) ? p.email : encrypt(p.email),
      plainEmail ? emailBlindIndex(plainEmail) : null,
      p.id,
    ]);
    count++;
  }
  if (count) console.log(`Зашифровано ПДн у ${count} записей people.`);
}

// Если в строке подключения задана своя схема (search_path, например
// «live» для публичного запуска — см. scripts/public.ps1), создаём её: так
// публичные данные живут отдельно от данных разработки и тестов.
async function ensureSchema() {
  const { rows } = await pool.query("SHOW search_path");
  const schema = rows[0].search_path.split(",")[0].trim();
  if (/^[a-z_][a-z0-9_]*$/.test(schema) && schema !== "public") {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    console.log(`Схема: ${schema}`);
  }
}

async function migrate() {
  await ensureSchema();
  const sql = fs.readFileSync(SCHEMA_PATH, "utf8");
  await pool.query(sql);
  await encryptExistingPeople();
  console.log("Schema applied.");
}

migrate()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
