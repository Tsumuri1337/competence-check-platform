const db = require("../db");
const { platform, tracks, programs, programBySlug, publicProgram, programScope } = require("../lib/programs");

// Каталог программ сертификации (публичный).

// GET /api/programs — направления (по одному на профстандарт) и все их
// программы с размером банка.
async function listPrograms(req, res) {
  const result = [];
  for (const p of programs) {
    const scope = await programScope(p);
    const counts = await db.query(
      `SELECT count(*) FILTER (WHERE pool = 'exam')::int AS exam, count(*) FILTER (WHERE pool = 'practice')::int AS practice
       FROM quiz_questions WHERE labor_function_id = ANY($1)`,
      [scope.laborFunctionIds]
    );
    result.push({ ...publicProgram(p), bank: { examQuestions: counts.rows[0].exam, practiceQuestions: counts.rows[0].practice } });
  }
  res.json({
    platform: { name: platform.name, tagline: platform.tagline },
    tracks: tracks.map((t) => ({ slug: t.slug, code: t.code, title: t.title, standardCode: t.standardCode, description: t.description })),
    programs: result,
  });
}

// GET /api/programs/:slug — программа подробно: что проверяется (ОТФ ->
// трудовые функции с числом знаний/умений) и темы, которые она охватывает.
async function getProgram(req, res) {
  const program = programBySlug.get(req.params.slug);
  if (!program) {
    res.status(404).json({ error: "Программа сертификации не найдена" });
    return;
  }
  const scope = await programScope(program);
  const [functions, topics, counts, tasks] = await Promise.all([
    db.query(
      `SELECT gf.code AS gf_code, gf.title AS gf_title, gf.qualification_level, lf.id, lf.code, lf.title,
         count(ci.id) FILTER (WHERE ci.kind = 'knowledge')::int AS knowledge,
         count(ci.id) FILTER (WHERE ci.kind = 'skill')::int AS skills
       FROM labor_functions lf
       JOIN generalized_functions gf ON gf.id = lf.generalized_function_id
       LEFT JOIN competency_items ci ON ci.labor_function_id = lf.id
       WHERE lf.id = ANY($1)
       GROUP BY gf.code, gf.title, gf.qualification_level, lf.id, lf.code, lf.title
       ORDER BY lf.code`,
      [scope.laborFunctionIds]
    ),
    db.query(
      `SELECT t.slug, t.title, t.category_title, count(DISTINCT ci.id)::int AS items
       FROM competency_items ci
       JOIN competency_item_topics cit ON cit.competency_item_id = ci.id
       JOIN topics t ON t.id = cit.topic_id
       WHERE ci.labor_function_id = ANY($1)
       GROUP BY t.slug, t.title, t.category_title, t.sort_order
       ORDER BY items DESC, t.sort_order`,
      [scope.laborFunctionIds]
    ),
    db.query(
      `SELECT count(*) FILTER (WHERE pool = 'exam')::int AS exam, count(*) FILTER (WHERE pool = 'practice')::int AS practice
       FROM quiz_questions WHERE labor_function_id = ANY($1)`,
      [scope.laborFunctionIds]
    ),
    db.query("SELECT count(*)::int AS n FROM practical_tasks WHERE labor_function_id = ANY($1)", [scope.laborFunctionIds]),
  ]);

  const generalized = [];
  for (const r of functions.rows) {
    let gf = generalized.find((g) => g.code === r.gf_code);
    if (!gf) {
      gf = { code: r.gf_code, title: r.gf_title, qualificationLevel: r.qualification_level, laborFunctions: [] };
      generalized.push(gf);
    }
    gf.laborFunctions.push({ id: r.id, code: r.code, title: r.title, knowledge: r.knowledge, skills: r.skills });
  }
  res.json({
    ...publicProgram(program),
    generalizedFunctionsDetail: generalized,
    topics: topics.rows,
    bank: { examQuestions: counts.rows[0].exam, practiceQuestions: counts.rows[0].practice, practicalTasks: tasks.rows[0].n },
  });
}

module.exports = { listPrograms, getProgram };
