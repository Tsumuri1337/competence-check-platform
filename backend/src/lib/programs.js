const fs = require("fs");
const path = require("path");
const db = require("../db");

// Программы сертификации — что именно сдаёт участник и по каким правилам.
// Программа — это срез профстандарта: набор обобщённых трудовых функций
// (ОТФ) одного уровня ответственности плюс правила экзамена (число
// вопросов, лимит времени, пороги) и срок действия сертификата. Правила
// лежат в content/programs.json, а не в коде, чтобы новую программу можно
// было включить правкой данных.
const PROGRAMS_PATH = path.join(__dirname, "..", "content", "programs.json");

const config = JSON.parse(fs.readFileSync(PROGRAMS_PATH, "utf8"));
const programBySlug = new Map(config.programs.map((p) => [p.slug, p]));
const trackBySlug = new Map(config.tracks.map((t) => [t.slug, t]));

function publicProgram(p) {
  const track = trackBySlug.get(p.track);
  return {
    slug: p.slug,
    code: p.code,
    level: p.level,
    levelTitle: p.levelTitle,
    title: p.title,
    summary: p.summary,
    audience: p.audience,
    status: p.status,
    standardCode: p.standardCode,
    generalizedFunctions: p.generalizedFunctions,
    track: track ? { slug: track.slug, code: track.code, title: track.title, description: track.description } : null,
    exam: p.exam,
    pass: p.pass,
    validityYears: p.validityYears,
    retakeCooldownDays: p.retakeCooldownDays,
  };
}

// Трудовые функции программы (id в БД) — область, из которой берутся
// вопросы и задания. Кэшируется: справочник стандартов после seed не меняется.
const scopeCache = new Map();
async function programScope(program) {
  if (scopeCache.has(program.slug)) return scopeCache.get(program.slug);
  const { rows } = await db.query(
    `SELECT s.id AS standard_id, lf.id AS labor_function_id
     FROM standards s
     JOIN generalized_functions gf ON gf.standard_id = s.id
     JOIN labor_functions lf ON lf.generalized_function_id = gf.id
     WHERE s.code = $1 AND gf.code = ANY($2)`,
    [program.standardCode, program.generalizedFunctions]
  );
  const scope = { standardId: rows[0] ? rows[0].standard_id : null, laborFunctionIds: rows.map((r) => r.labor_function_id) };
  if (rows.length) scopeCache.set(program.slug, scope);
  return scope;
}

module.exports = { platform: config.platform, tracks: config.tracks, programs: config.programs, programBySlug, publicProgram, programScope };
