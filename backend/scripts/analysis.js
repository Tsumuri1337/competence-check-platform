// Анализ данных диагностики: надёжность теста, сравнение групп,
// пробелы по стандартам. Читает базу и пишет одну HTML-страницу с
// графиками и таблицами, которую можно открыть в браузере без сервера.
//
//   node scripts/analysis.js <out.html> [--group "БИТ-221"] [--note "текст плашки"]
//
// Берутся участники с согласием на исследование и пройденной диагностикой.
// Группы меньше MIN_GROUP человек в графиках и тестах не показываются.
// Тесты непараметрические (выборки маленькие, баллы ограничены 0–100):
// Краскел–Уоллис, Манн–Уитни, Спирмен; поправка Холма на множественные
// сравнения; размеры эффекта ε² и рангово-бисериальная r.

const fs = require("fs");
const path = require("path");
const db = require("../src/db");
const { MIN_GROUP } = require("../src/routes/research");

const args = process.argv.slice(2);
const outFile = args[0];
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
if (!outFile) {
  console.error('Usage: node scripts/analysis.js <out.html> [--group "label"] [--note "text"]');
  process.exit(1);
}
const TEST_MIN = 5; // меньше пяти человек в группе — статистический тест не считаем

// ---------- статистика ----------
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => sum(a) / a.length;
const variance = (a) => {
  const m = mean(a);
  return sum(a.map((x) => (x - m) ** 2)) / (a.length - 1);
};
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const h = Math.floor(s.length / 2);
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};
function pearson(x, y) {
  const mx = mean(x), my = mean(y);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < x.length; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
}
function rank(values) {
  const idx = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(values.length);
  const ties = [];
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    if (j > i) ties.push(j - i + 1);
    i = j + 1;
  }
  return { r, ties };
}
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const normalCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
function lnGamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const ci of c) ser += ci / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
function gammaQ(a, x) {
  if (x <= 0) return 1;
  if (x < a + 1) {
    let ap = a, del = 1 / a, s = del;
    for (let n = 0; n < 500; n++) {
      del *= x / ++ap;
      s += del;
      if (Math.abs(del) < Math.abs(s) * 1e-14) break;
    }
    return 1 - s * Math.exp(-x + a * Math.log(x) - lnGamma(a));
  }
  let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h;
}
function betacf(a, b, x) {
  let c = 1, d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < 1e-300) d = 1e-300;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = 1 + aa / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = 1 + aa / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return h;
}
function betaI(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}
const tTwoSided = (t, df) => betaI(df / 2, 0.5, df / (df + t * t));

function kruskal(groups) {
  const all = groups.flat();
  const N = all.length;
  const { r, ties } = rank(all);
  let H = 0, off = 0;
  for (const g of groups) {
    const R = sum(r.slice(off, off + g.length));
    H += (R * R) / g.length;
    off += g.length;
  }
  H = (12 / (N * (N + 1))) * H - 3 * (N + 1);
  const C = 1 - sum(ties.map((t) => t ** 3 - t)) / (N ** 3 - N);
  H /= C;
  const df = groups.length - 1;
  return { H, df, p: gammaQ(df / 2, H / 2), eps2: H / (N - 1), N };
}
function mannWhitney(a, b) {
  const n1 = a.length, n2 = b.length, N = n1 + n2;
  const { r, ties } = rank([...a, ...b]);
  const U1 = sum(r.slice(0, n1)) - (n1 * (n1 + 1)) / 2;
  const mu = (n1 * n2) / 2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (N + 1 - sum(ties.map((t) => t ** 3 - t)) / (N * (N - 1))));
  const diff = U1 - mu;
  const z = sigma ? (diff - Math.sign(diff) * 0.5) / sigma : 0;
  return { U: U1, z, p: Math.min(1, 2 * (1 - normalCdf(Math.abs(z)))), rrb: (2 * U1) / (n1 * n2) - 1, n1, n2 };
}
function spearman(x, y) {
  const rho = pearson(rank(x).r, rank(y).r);
  const n = x.length;
  const t = rho * Math.sqrt((n - 2) / Math.max(1e-12, 1 - rho * rho));
  return { rho, p: tTwoSided(t, n - 2), n };
}
function holm(ps) {
  const order = ps.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(ps.length);
  let running = 0;
  order.forEach(([p, i], k) => {
    running = Math.max(running, Math.min(1, (ps.length - k) * p));
    out[i] = running;
  });
  return out;
}
let seed = 7;
function rnd() {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function bootstrapCI(a, reps = 2000) {
  const ms = [];
  for (let k = 0; k < reps; k++) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[Math.floor(rnd() * a.length)];
    ms.push(s / a.length);
  }
  ms.sort((x, y) => x - y);
  return [ms[Math.floor(reps * 0.025)], ms[Math.floor(reps * 0.975)]];
}
const lowerFirst = (t) => t.charAt(0).toLowerCase() + t.slice(1);
const effectRb = (r) => { const a = Math.abs(r); return a < 0.1 ? "пренебрежимый" : a < 0.3 ? "малый" : a < 0.5 ? "средний" : "большой"; };
const effectEps = (e) => (e < 0.01 ? "пренебрежимый" : e < 0.08 ? "малый" : e < 0.26 ? "средний" : "большой");
const effectRho = (r) => { const a = Math.abs(r); return a < 0.1 ? "нет связи" : a < 0.3 ? "слабая" : a < 0.5 ? "умеренная" : "сильная"; };

// ---------- данные ----------
const STANDARDS = ["06.030", "06.032", "06.033", "06.034", "06.053"];
const STATUS_ORDER = ["student", "graduate", "ib_specialist", "it_specialist", "career_change", "other"];
const SHORT = { student: "Студенты", graduate: "Выпускники", ib_specialist: "Специалисты ИБ", it_specialist: "Специалисты ИТ", career_change: "Переходят в ИБ", other: "Другое" };
const EXP_ORDER = ["none", "lt1", "1_3", "3_5", "gt5"];

async function load() {
  const group = opt("--group");
  const params = [];
  let where = "p.research_consent_at IS NOT NULL AND d.submitted_at IS NOT NULL";
  if (group) {
    params.push(group);
    where += ` AND p.invite_id = (SELECT id FROM invites WHERE label = $${params.length})`;
  }
  const { rows } = await db.query(
    `SELECT p.id, p.gender, p.age, p.status, p.study_year, p.education_level, p.education_field, p.ib_experience, p.has_certifications,
            d.id AS attempt_id, d.percent, d.breakdown, d.assignment, d.started_at, d.submitted_at
     FROM people p JOIN diagnostic_attempts d ON d.person_id = p.id WHERE ${where} ORDER BY p.id`,
    params
  );
  const resp = await db.query("SELECT attempt_id, question_id, is_correct FROM diagnostic_responses WHERE attempt_id = ANY($1)", [rows.map((r) => r.attempt_id)]);
  const byAttempt = new Map();
  for (const r of resp.rows) {
    if (!byAttempt.has(r.attempt_id)) byAttempt.set(r.attempt_id, new Map());
    byAttempt.get(r.attempt_id).set(r.question_id, r.is_correct);
  }
  const titles = new Map((await db.query("SELECT code, title FROM standards")).rows.map((r) => [r.code, r.title]));
  const people = rows.map((r) => {
    const items = byAttempt.get(r.attempt_id) || new Map();
    const seq = r.assignment.map((a) => (items.get(a.questionId) ? 1 : 0));
    const std = {};
    for (const s of STANDARDS) {
      const b = r.breakdown.byStandard[s] || { correct: 0, total: 0 };
      std[s] = b.total ? (100 * b.correct) / b.total : null;
      std[`${s}_c`] = b.correct;
    }
    const lv = (keys) => {
      let c = 0, t = 0;
      for (const k of keys) {
        const b = r.breakdown.byLevel[k];
        if (b) { c += b.correct; t += b.total; }
      }
      return { c, t };
    };
    return {
      ...r,
      std,
      seq,
      low: lv(["5", "6"]),
      high: lv(["7", "8"]),
      minutes: (new Date(r.submitted_at) - new Date(r.started_at)) / 60000,
    };
  });
  return { people, titles, group };
}

// ---------- расчёты ----------
function analyse({ people }) {
  const byStatus = STATUS_ORDER.map((s) => ({ key: s, name: SHORT[s], list: people.filter((p) => p.status === s) })).filter((g) => g.list.length);
  const shown = byStatus.filter((g) => g.list.length >= MIN_GROUP);
  const tested = byStatus.filter((g) => g.list.length >= TEST_MIN);

  // Надёжность: половины теста (нечётные и чётные вопросы) и пять подшкал по стандартам.
  const odd = people.map((p) => mean(p.seq.filter((_, i) => i % 2 === 0)));
  const even = people.map((p) => mean(p.seq.filter((_, i) => i % 2 === 1)));
  const rHalf = pearson(odd, even);
  const sb = (2 * rHalf) / (1 + rHalf);
  const sub = STANDARDS.map((s) => people.map((p) => p.std[`${s}_c`]));
  const totals = people.map((p) => sum(STANDARDS.map((s) => p.std[`${s}_c`])));
  const alpha = (STANDARDS.length / (STANDARDS.length - 1)) * (1 - sum(sub.map(variance)) / variance(totals));

  const tests = [];
  const kwAll = kruskal(tested.map((g) => g.list.map((p) => p.percent)));
  tests.push({ group: "Статус", what: `Общий балл: ${tested.map((g) => lowerFirst(g.name)).join(", ")}`, test: "Краскел–Уоллис", stat: `H(${kwAll.df}) = ${kwAll.H.toFixed(2)}`, p: kwAll.p, effect: `ε² = ${kwAll.eps2.toFixed(2)}, ${effectEps(kwAll.eps2)}` });

  const perStd = STANDARDS.map((s) => kruskal(tested.map((g) => g.list.map((p) => p.std[s]))));
  const perStdAdj = holm(perStd.map((k) => k.p));
  perStd.forEach((k, i) =>
    tests.push({ group: "Стандарты", what: `Стандарт ${STANDARDS[i]}: различия между статусами`, test: "Краскел–Уоллис", stat: `H(${k.df}) = ${k.H.toFixed(2)}`, p: k.p, pAdj: perStdAdj[i], effect: `ε² = ${k.eps2.toFixed(2)}, ${effectEps(k.eps2)}` })
  );

  const pairs = [];
  for (let i = 0; i < tested.length; i++)
    for (let j = i + 1; j < tested.length; j++) pairs.push([tested[i], tested[j]]);
  const pw = pairs.map(([a, b]) => mannWhitney(a.list.map((p) => p.percent), b.list.map((p) => p.percent)));
  const pwAdj = holm(pw.map((m) => m.p));
  pw.forEach((m, i) =>
    tests.push({ group: "Пары статусов", what: `${pairs[i][0].name} и ${lowerFirst(pairs[i][1].name)}`, test: "Манн–Уитни", stat: `U = ${m.U.toFixed(0)}, z = ${m.z.toFixed(2)}`, p: m.p, pAdj: pwAdj[i], effect: `r = ${m.rrb.toFixed(2)}, ${effectRb(m.rrb)}` })
  );

  const students = people.filter((p) => p.status === "student" && p.study_year);
  const years = students.length >= TEST_MIN ? spearman(students.map((p) => p.study_year), students.map((p) => p.percent)) : null;
  if (years) tests.push({ group: "Связи", what: "Курс и балл (студенты)", test: "Спирмен", stat: `ρ = ${years.rho.toFixed(2)}, n = ${years.n}`, p: years.p, effect: effectRho(years.rho) });
  const expPeople = people.filter((p) => p.ib_experience);
  const exp = spearman(expPeople.map((p) => EXP_ORDER.indexOf(p.ib_experience)), expPeople.map((p) => p.percent));
  tests.push({ group: "Связи", what: "Опыт работы в ИБ и балл", test: "Спирмен", stat: `ρ = ${exp.rho.toFixed(2)}, n = ${exp.n}`, p: exp.p, effect: effectRho(exp.rho) });
  const age = spearman(people.map((p) => p.age), people.map((p) => p.percent));
  tests.push({ group: "Связи", what: "Возраст и балл", test: "Спирмен", stat: `ρ = ${age.rho.toFixed(2)}, n = ${age.n}`, p: age.p, effect: effectRho(age.rho) });

  const two = (what, inA, nameA, nameB) => {
    const a = people.filter(inA).map((p) => p.percent);
    const b = people.filter((p) => !inA(p)).map((p) => p.percent);
    if (a.length < TEST_MIN || b.length < TEST_MIN) return;
    const m = mannWhitney(a, b);
    tests.push({ group: "Другие сравнения", what: `${what}: ${nameA} (${a.length}) и ${nameB} (${b.length})`, test: "Манн–Уитни", stat: `U = ${m.U.toFixed(0)}, z = ${m.z.toFixed(2)}`, p: m.p, effect: `r = ${m.rrb.toFixed(2)}, ${effectRb(m.rrb)}` });
  };
  two("Направление образования", (p) => p.education_field === "ib", "ИБ", "другое");
  two("Сторонние сертификаты", (p) => p.has_certifications === true, "есть", "нет");
  two("Пол", (p) => p.gender === "male", "мужчины", "женщины");

  // Курсы: средний балл и 95% бутстреп-интервал.
  const yearRows = [1, 2, 3, 4, 5, 6]
    .map((y) => {
      const v = students.filter((p) => p.study_year === y).map((p) => p.percent);
      return v.length >= MIN_GROUP ? { year: y, n: v.length, mean: mean(v), ci: bootstrapCI(v) } : null;
    })
    .filter(Boolean);

  // Тепловая карта: средний процент по стандарту в каждой группе.
  const heat = [...shown, { key: "all", name: "Все участники", list: people }].map((g) => ({
    name: g.name,
    n: g.list.length,
    cells: STANDARDS.map((s) => mean(g.list.map((p) => p.std[s]))),
    total: mean(g.list.map((p) => p.percent)),
  }));

  // Готовность по стандартам: 4 и больше верных из 6.
  const ready = shown
    .filter((g) => g.key === "student" || g.key === "ib_specialist")
    .map((g) => ({ name: g.name, n: g.list.length, values: STANDARDS.map((s) => (100 * g.list.filter((p) => p.std[`${s}_c`] >= 4).length) / g.list.length) }));

  // Уровни квалификации: доля верных ответов на вопросы уровней 5–6 и 7–8.
  const levels = shown.map((g) => {
    const lo = g.list.reduce((a, p) => [a[0] + p.low.c, a[1] + p.low.t], [0, 0]);
    const hi = g.list.reduce((a, p) => [a[0] + p.high.c, a[1] + p.high.t], [0, 0]);
    return { name: g.name, n: g.list.length, low: (100 * lo[0]) / lo[1], high: (100 * hi[0]) / hi[1] };
  });

  return { byStatus, shown, reliability: { rHalf, sb, alpha, n: people.length }, tests, yearRows, years, heat, ready, levels };
}

// ---------- страница ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmtP = (p) => (p < 0.001 ? "&lt; 0,001" : p.toFixed(3).replace(".", ","));
const pct = (v) => `${Math.round(v)}%`;
const num = (v, d = 2) => v.toFixed(d).replace(".", ",");

// Последовательная шкала (один синий тон), светлая и тёмная темы.
const RAMP = ["#cce3fd", "#b6d5f8", "#9dc8f7", "#84b9f3", "#6aabf1", "#519ced", "#338ced", "#257de0", "#2370cd", "#1b64be", "#1757ac", "#0f4a96", "#0e3d7e"];
function rampAt(v) {
  const i = Math.max(0, Math.min(RAMP.length - 1, Math.round((v / 100) * (RAMP.length - 1))));
  return { light: RAMP[i], dark: RAMP[RAMP.length - 1 - Math.min(i, RAMP.length - 1)], lightInk: i >= 7 ? "#ffffff" : "#0d1424", darkInk: RAMP.length - 1 - i >= 7 ? "#ffffff" : "#0d1424" };
}

function stripChart(groups) {
  const W = 760, left = 150, right = 30, top = 16, step = 9;
  const x = (v) => left + ((W - left - right) * v) / 100;
  // Одинаковые баллы складываются в столбик; высота строки зависит от самого высокого столбика.
  const layout = groups.map((g) => {
    const counts = {};
    g.list.forEach((p) => (counts[p.percent] = (counts[p.percent] || 0) + 1));
    const tallest = Math.max(...Object.values(counts));
    return { g, half: ((tallest - 1) * step) / 2, h: Math.max(60, (tallest - 1) * step + 46) };
  });
  const H = top + layout.reduce((s2, l) => s2 + l.h, 0) + 30;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Распределение баллов по статусу участников">`;
  for (const t of [0, 25, 50, 75, 100]) {
    s += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${H - 26}" class="grid"/><text x="${x(t)}" y="${H - 8}" class="tick" text-anchor="middle">${t}%</text>`;
  }
  let y0 = top;
  for (const { g, half, h } of layout) {
    const cy = y0 + 16 + (h - 16) / 2;
    s += `<text x="${left - 14}" y="${cy - 4}" class="label" text-anchor="end">${esc(g.name)}</text><text x="${left - 14}" y="${cy + 13}" class="tick" text-anchor="end">n = ${g.list.length}</text>`;
    const seen = {};
    const totals = {};
    g.list.forEach((p) => (totals[p.percent] = (totals[p.percent] || 0) + 1));
    g.list.forEach((p) => {
      const k = p.percent;
      seen[k] = (seen[k] || 0) + 1;
      const off = (seen[k] - 1 - (totals[k] - 1) / 2) * step;
      const tip = `${g.name}${p.study_year && p.status === "student" ? `, ${p.study_year} курс` : ""}: ${p.percent}%`;
      s += `<circle cx="${x(p.percent)}" cy="${cy + off}" r="4.5" class="dot" data-tip="${esc(tip)}"/>`;
    });
    const md = median(g.list.map((p) => p.percent));
    s += `<line x1="${x(md)}" x2="${x(md)}" y1="${cy - half - 8}" y2="${cy + half + 8}" class="median"/><text x="${x(md)}" y="${cy - half - 13}" class="tick" text-anchor="middle">медиана ${pct(md)}</text>`;
    y0 += h;
  }
  return s + "</svg>";
}

function heatmap(rows, titles) {
  const W = 760, left = 170, top = 46, cw = (W - left - 10) / 6, rh = 40;
  const H = top + rows.length * rh + 8;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Средний процент верных ответов по стандартам и группам">`;
  [...STANDARDS, "Всего"].forEach((c, ci) => {
    const tip = c === "Всего" ? "Весь тест, 30 вопросов" : `${c}: ${titles.get(c) || ""}`;
    s += `<text x="${left + ci * cw + cw / 2}" y="${top - 16}" class="label" text-anchor="middle" data-tip="${esc(tip)}">${c}</text>`;
  });
  rows.forEach((r, ri) => {
    const y = top + ri * rh;
    s += `<text x="${left - 12}" y="${y + rh / 2 - 2}" class="label" text-anchor="end">${esc(r.name)}</text><text x="${left - 12}" y="${y + rh / 2 + 13}" class="tick" text-anchor="end">n = ${r.n}</text>`;
    [...r.cells, r.total].forEach((v, ci) => {
      const c = rampAt(v);
      const col = ci === 5 ? "Весь тест" : STANDARDS[ci];
      s += `<g data-tip="${esc(`${r.name}, ${col}: ${pct(v)}`)}"><rect x="${left + ci * cw + 1}" y="${y + 1}" width="${cw - 2}" height="${rh - 2}" rx="4" style="--cl:${c.light};--cd:${c.dark}" class="cell"/><text x="${left + ci * cw + cw / 2}" y="${y + rh / 2 + 5}" text-anchor="middle" class="cellv" style="--tl:${c.lightInk};--td:${c.darkInk}">${pct(v)}</text></g>`;
    });
  });
  return s + "</svg>";
}

function readyChart(series) {
  const W = 760, left = 80, right = 60, top = 12, band = 52, barH = 16;
  const H = top + STANDARDS.length * band + 30;
  const x = (v) => left + ((W - left - right) * v) / 100;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Доля участников с 4 и более верными ответами из 6 по каждому стандарту">`;
  for (const t of [0, 25, 50, 75, 100]) s += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${H - 26}" class="grid"/><text x="${x(t)}" y="${H - 8}" class="tick" text-anchor="middle">${t}%</text>`;
  STANDARDS.forEach((st, i) => {
    const y0 = top + i * band + 8;
    s += `<text x="${left - 12}" y="${y0 + barH + 4}" class="label" text-anchor="end">${st}</text>`;
    series.forEach((se, si) => {
      const v = se.values[i];
      const y = y0 + si * (barH + 2);
      const w = Math.max(2, x(v) - x(0));
      s += `<g data-tip="${esc(`${se.name}, ${st}: ${pct(v)} набрали 4 из 6 и больше`)}"><path d="M${x(0)} ${y}h${w - 4}a4 4 0 0 1 4 4v${barH - 8}a4 4 0 0 1 -4 4h-${w - 4}z" class="s${si + 1}"/><text x="${x(0) + w + 6}" y="${y + barH - 3}" class="tick">${pct(v)}</text></g>`;
    });
  });
  return s + "</svg>";
}

function yearChart(rows) {
  const W = 760, left = 60, right = 20, top = 16, bottom = 44, H = 280;
  const y = (v) => top + ((H - top - bottom) * (100 - v)) / 100;
  const xs = (i) => left + ((W - left - right) * (i + 0.5)) / rows.length;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Средний балл студентов по курсам с 95% доверительными интервалами">`;
  for (const t of [0, 25, 50, 75, 100]) s += `<line x1="${left}" x2="${W - right}" y1="${y(t)}" y2="${y(t)}" class="grid"/><text x="${left - 10}" y="${y(t) + 4}" class="tick" text-anchor="end">${t}%</text>`;
  s += `<polyline points="${rows.map((r, i) => `${xs(i)},${y(r.mean)}`).join(" ")}" class="trend"/>`;
  rows.forEach((r, i) => {
    s += `<g data-tip="${esc(`${r.year} курс: в среднем ${pct(r.mean)}, 95% интервал ${pct(r.ci[0])}–${pct(r.ci[1])}, n = ${r.n}`)}"><line x1="${xs(i)}" x2="${xs(i)}" y1="${y(r.ci[0])}" y2="${y(r.ci[1])}" class="whisker"/><line x1="${xs(i) - 7}" x2="${xs(i) + 7}" y1="${y(r.ci[0])}" y2="${y(r.ci[0])}" class="whisker"/><line x1="${xs(i) - 7}" x2="${xs(i) + 7}" y1="${y(r.ci[1])}" y2="${y(r.ci[1])}" class="whisker"/><circle cx="${xs(i)}" cy="${y(r.mean)}" r="6" class="dot"/><text x="${xs(i) + 16}" y="${y(r.mean) + 4}" class="label">${pct(r.mean)}</text></g>`;
    s += `<text x="${xs(i)}" y="${H - 22}" class="label" text-anchor="middle">${r.year} курс</text><text x="${xs(i)}" y="${H - 6}" class="tick" text-anchor="middle">n = ${r.n}</text>`;
  });
  return s + "</svg>";
}

function levelChart(rows) {
  const W = 760, left = 150, right = 30, top = 14, rh = 44;
  const H = top + rows.length * rh + 30;
  const x = (v) => left + ((W - left - right) * v) / 100;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Доля верных ответов на вопросы уровней 5–6 и 7–8 по группам">`;
  for (const t of [0, 25, 50, 75, 100]) s += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${H - 26}" class="grid"/><text x="${x(t)}" y="${H - 8}" class="tick" text-anchor="middle">${t}%</text>`;
  rows.forEach((r, i) => {
    const cy = top + i * rh + rh / 2;
    const lo = Math.min(r.low, r.high), hi = Math.max(r.low, r.high);
    s += `<text x="${left - 12}" y="${cy + 4}" class="label" text-anchor="end">${esc(r.name)}</text><line x1="${x(lo)}" x2="${x(hi)}" y1="${cy}" y2="${cy}" class="link"/>`;
    s += `<g data-tip="${esc(`${r.name}: уровни 5–6 — ${pct(r.low)}`)}"><circle cx="${x(r.low)}" cy="${cy}" r="6" class="s1 ring"/><text x="${x(r.low)}" y="${cy - 11}" class="tick" text-anchor="middle">${pct(r.low)}</text></g>`;
    s += `<g data-tip="${esc(`${r.name}: уровни 7–8 — ${pct(r.high)}`)}"><circle cx="${x(r.high)}" cy="${cy}" r="6" class="s2 ring"/><text x="${x(r.high)}" y="${cy + 19}" class="tick" text-anchor="middle">${pct(r.high)}</text></g>`;
  });
  return s + "</svg>";
}

function table(head, rows) {
  return `<div class="tw"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function page(data, a) {
  const { people, titles, group } = data;
  const note = opt("--note");
  const rel = a.reliability;
  const relWord = (v) => (v >= 0.8 ? "хорошая" : v >= 0.7 ? "приемлемая" : v >= 0.6 ? "сомнительная" : "низкая");
  const signif = a.tests.filter((t) => (t.pAdj ?? t.p) < 0.05).length;
  const composition = a.byStatus.map((g) => [esc(g.name), g.list.length, `${g.list.filter((p) => p.gender === "male").length} / ${g.list.filter((p) => p.gender === "female").length}`, Math.round(median(g.list.map((p) => p.age))), pct(median(g.list.map((p) => p.percent))), num(median(g.list.map((p) => p.minutes)), 0)]);
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Анализ диагностики${group ? ` · ${esc(group)}` : ""}</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link href="https://fonts.googleapis.com/css2?family=Golos+Text:wght@400;500;600;700&display=swap" rel="stylesheet" />
<style>
:root { color-scheme: light; --bg:#f5f6f9; --surface:#ffffff; --ink:#0d1424; --ink2:#4a5468; --ink3:#7a8396; --line:#e3e6ee; --grid:#e7e7e7; --axis:#c2c2c2;
  --accent:#2b50e8; --s1:#257de0; --s2:#f47230; --warn-bg:#fff4e0; --warn-ink:#7a4a00; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; --bg:#0a0e16; --surface:#121825; --ink:#eef1f7; --ink2:#b5bdcc; --ink3:#8a93a6; --line:#232b3b; --grid:#262e3e; --axis:#3a4357;
  --accent:#7d9bff; --s1:#338ced; --s2:#e76624; --warn-bg:#3a2a0c; --warn-ink:#ffd690; } }
:root[data-theme="dark"] { color-scheme: dark; --bg:#0a0e16; --surface:#121825; --ink:#eef1f7; --ink2:#b5bdcc; --ink3:#8a93a6; --line:#232b3b; --grid:#262e3e; --axis:#3a4357;
  --accent:#7d9bff; --s1:#338ced; --s2:#e76624; --warn-bg:#3a2a0c; --warn-ink:#ffd690; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.55 "Golos Text", system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 900px; margin: 0 auto; padding-inline: 20px; padding-block: 36px 64px; display:grid; gap: 22px; }
h1 { font-size: clamp(26px, 4vw, 36px); line-height:1.15; margin: 4px 0 8px; text-wrap: balance; }
h2 { font-size: 20px; margin: 0 0 4px; text-wrap: balance; }
p { margin: 0; color: var(--ink2); max-width: 68ch; }
.eyebrow { font-size: 12px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color: var(--accent); }
.card { background: var(--surface); border:1px solid var(--line); border-radius: 16px; padding: 22px; display:grid; gap: 14px; }
.note { background: var(--warn-bg); color: var(--warn-ink); border-radius: 12px; padding: 12px 16px; font-weight: 500; }
.kpis { display:grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.kpi { border:1px solid var(--line); border-radius: 12px; padding: 14px; }
.kpi b { display:block; font-size: 26px; letter-spacing:-.01em; }
.kpi span { font-size: 13px; color: var(--ink2); }
svg { width:100%; height:auto; display:block; overflow: visible; }
svg text { font-family: inherit; }
.grid { stroke: var(--grid); stroke-width: 1; }
.tick { fill: var(--ink3); font-size: 12px; font-variant-numeric: tabular-nums; }
.label { fill: var(--ink); font-size: 13px; font-weight: 500; }
.dot { fill: var(--s1); stroke: var(--surface); stroke-width: 2; }
.median { stroke: var(--ink); stroke-width: 2; }
.trend { fill:none; stroke: var(--s1); stroke-width: 2; opacity:.45; }
.whisker { stroke: var(--ink2); stroke-width: 1.5; }
.link { stroke: var(--axis); stroke-width: 2; }
.s1 { fill: var(--s1); } .s2 { fill: var(--s2); }
.ring { stroke: var(--surface); stroke-width: 2; }
.cell { fill: var(--cl); }
.only-dark { display: none; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .only-dark { display: inline; } :root:not([data-theme="light"]) .only-light { display: none; } }
:root[data-theme="dark"] .only-dark { display: inline; } :root[data-theme="dark"] .only-light { display: none; }
.cellv { fill: var(--tl); font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .cell { fill: var(--cd); } :root:not([data-theme="light"]) .cellv { fill: var(--td); } }
:root[data-theme="dark"] .cell { fill: var(--cd); } :root[data-theme="dark"] .cellv { fill: var(--td); }
.legend { display:flex; gap: 18px; flex-wrap: wrap; font-size: 13px; color: var(--ink2); }
.legend i { display:inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
details summary { cursor: pointer; color: var(--accent); font-size: 14px; }
details summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
.tw { overflow-x: auto; margin-top: 10px; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--ink3); font-weight: 600; }
td { font-variant-numeric: tabular-nums; }
.sig { font-weight: 600; color: var(--ink); }
.muted { color: var(--ink3); font-size: 13px; }
#tip { position: fixed; pointer-events: none; background: var(--ink); color: var(--surface); font-size: 13px; padding: 6px 10px; border-radius: 8px; max-width: 320px; z-index: 10; }
[data-tip] { cursor: default; }
</style>
</head>
<body>
<main>
  <header>
    <div class="eyebrow">Периметр · исследование</div>
    <h1>Анализ результатов диагностики${group ? ` группы «${esc(group)}»` : ""}</h1>
    <p>Участники с согласием на исследование, прошедшие диагностику: ${people.length}. Группы меньше ${MIN_GROUP} человек не показываются, статистические тесты считаются для групп от ${TEST_MIN} человек. Сформировано ${new Date().toLocaleString("ru-RU")}.</p>
  </header>
  ${note ? `<div class="note">${esc(note)}</div>` : ""}

  <section class="card">
    <h2>Состав выборки и надёжность теста</h2>
    <div class="kpis">
      <div class="kpi"><b>${people.length}</b><span>участников в анализе</span></div>
      <div class="kpi"><b>${pct(median(people.map((p) => p.percent)))}</b><span>медианный балл</span></div>
      <div class="kpi"><b>${num(rel.sb)}</b><span>надёжность половин (Спирмен–Браун), ${relWord(rel.sb)}</span></div>
      <div class="kpi"><b>${num(rel.alpha)}</b><span>α Кронбаха по пяти стандартам, ${relWord(rel.alpha)}</span></div>
    </div>
    <p>Надёжность показывает, насколько согласованно тест измеряет подготовку. Тест делится на две половины (нечётные и чётные вопросы), корреляция половин r = ${num(rel.rHalf)} пересчитывается на полный тест по формуле Спирмена–Брауна. α Кронбаха считается по пяти подшкалам, по 6 вопросов на стандарт. Значения от 0,7 считаются приемлемыми.</p>
    <details><summary>Таблица состава</summary>${table(["Статус", "n", "Муж. / жен.", "Медиана возраста", "Медиана балла", "Минут на тест"], composition)}</details>
  </section>

  <section class="card">
    <h2>Баллы по статусу участников</h2>
    <p>Каждая точка соответствует одному участнику, вертикальная черта показывает медиану группы.</p>
    ${stripChart(a.shown)}
    <details><summary>Таблица</summary>${table(["Группа", "n", "Медиана", "Среднее", "Мин.", "Макс."], a.shown.map((g) => { const v = g.list.map((p) => p.percent); return [esc(g.name), v.length, pct(median(v)), pct(mean(v)), pct(Math.min(...v)), pct(Math.max(...v))]; }))}</details>
  </section>

  <section class="card">
    <h2>Где пробелы: стандарты и группы</h2>
    <p>Средний процент верных ответов по каждому профессиональному стандарту. <span class="only-light">Чем темнее ячейка, тем выше результат.</span><span class="only-dark">Чем светлее ячейка, тем выше результат.</span></p>
    ${heatmap(a.heat, titles)}
    <details><summary>Таблица</summary>${table(["Группа", "n", ...STANDARDS, "Всего"], a.heat.map((r) => [esc(r.name), r.n, ...r.cells.map(pct), pct(r.total)]))}</details>
  </section>

  ${a.ready.length === 2 ? `<section class="card">
    <h2>Готовность по стандартам: студенты и специалисты ИБ</h2>
    <p>Доля участников, ответивших верно на 4 и более вопросов из 6 по стандарту.</p>
    <div class="legend">${a.ready.map((r, i) => `<span><i style="background:var(--s${i + 1})"></i>${esc(r.name)} (n = ${r.n})</span>`).join("")}</div>
    ${readyChart(a.ready)}
    <details><summary>Таблица</summary>${table(["Группа", ...STANDARDS], a.ready.map((r) => [esc(r.name), ...r.values.map(pct)]))}</details>
  </section>` : ""}

  ${a.yearRows.length >= 2 ? `<section class="card">
    <h2>Рост подготовки по курсам</h2>
    <p>Средний балл студентов каждого курса и 95% доверительный интервал (бутстреп, 2000 повторов).${a.years ? ` Связь курса и балла: ρ Спирмена = ${num(a.years.rho)}, p ${a.years.p < 0.001 ? "&lt; 0,001" : `= ${fmtP(a.years.p)}`}.` : ""}</p>
    ${yearChart(a.yearRows)}
    <details><summary>Таблица</summary>${table(["Курс", "n", "Среднее", "95% интервал"], a.yearRows.map((r) => [r.year, r.n, pct(r.mean), `${pct(r.ci[0])}–${pct(r.ci[1])}`]))}</details>
  </section>` : ""}

  <section class="card">
    <h2>Уровни квалификации</h2>
    <p>Доля верных ответов на вопросы трудовых функций уровней 5–6 (исполнитель) и 7–8 (руководитель, эксперт).</p>
    <div class="legend"><span><i style="background:var(--s1)"></i>Уровни 5–6</span><span><i style="background:var(--s2)"></i>Уровни 7–8</span></div>
    ${levelChart(a.levels)}
    <details><summary>Таблица</summary>${table(["Группа", "n", "Уровни 5–6", "Уровни 7–8"], a.levels.map((r) => [esc(r.name), r.n, pct(r.low), pct(r.high)]))}</details>
  </section>

  <section class="card">
    <h2>Статистические тесты</h2>
    <p>Значимыми при уровне 0,05 оказались ${signif} из ${a.tests.length} проверок. Где проверок несколько в одной серии, p скорректировано по Холму. Размер эффекта важнее p при малых группах: ε² от 0,01 малый, от 0,08 средний, от 0,26 большой; |r| от 0,1 малый, от 0,3 средний, от 0,5 большой.</p>
    ${table(["Серия", "Сравнение", "Тест", "Статистика", "p", "p (Холм)", "Эффект"], a.tests.map((t) => { const sig = (t.pAdj ?? t.p) < 0.05; const w = (v) => (sig ? `<span class="sig">${v}</span>` : v); return [t.group, esc(t.what), t.test, t.stat, w(fmtP(t.p)), t.pAdj === undefined ? "–" : w(fmtP(t.pAdj)), t.effect]; }))}
    <p class="muted">Результаты показывают связь, а не причину: это однократный срез, а не эксперимент.</p>
  </section>
</main>
<div id="tip" hidden></div>
<script>
  const tip = document.getElementById("tip");
  document.addEventListener("mousemove", (e) => {
    const el = e.target.closest("[data-tip]");
    if (!el) { tip.hidden = true; return; }
    tip.textContent = el.dataset.tip;
    tip.hidden = false;
    const x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
    tip.style.left = x + "px";
    tip.style.top = (e.clientY + 16) + "px";
  });
</script>
</body>
</html>`;
}

(async () => {
  const data = await load();
  if (data.people.length < 2 * MIN_GROUP) throw new Error(`Слишком мало участников для анализа: ${data.people.length}`);
  const a = analyse(data);
  fs.writeFileSync(outFile, page(data, a));
  console.log(`${path.resolve(outFile)}: ${data.people.length} участников, тестов ${a.tests.length}, надёжность SB ${a.reliability.sb.toFixed(2)}, α ${a.reliability.alpha.toFixed(2)}`);
  await db.pool.end();
})().catch(async (e) => {
  console.error(e.message);
  process.exit(1);
});
