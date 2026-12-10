// Профиль участника для исследования: допустимые значения полей и их
// подписи. Один источник и для проверки на сервере, и для форм на
// страницах (GET /api/profile-options), и для группировки в статистике.
//
// Пол и возраст обязательны всегда: без них результаты нельзя сравнивать
// между группами. Имя — нет: участник может остаться анонимным.

const OPTIONS = {
  gender: [
    ["male", "Мужской"],
    ["female", "Женский"],
  ],
  status: [
    ["student", "Студент"],
    ["graduate", "Выпускник (до 3 лет после окончания)"],
    ["ib_specialist", "Работаю в информационной безопасности"],
    ["it_specialist", "Работаю в ИТ, но не в ИБ"],
    ["career_change", "Перехожу в ИБ из другой сферы"],
    ["other", "Другое"],
  ],
  educationLevel: [
    ["school", "Среднее общее"],
    ["spo", "Среднее профессиональное"],
    ["bachelor", "Бакалавриат"],
    ["specialist", "Специалитет"],
    ["master", "Магистратура"],
    ["postgraduate", "Аспирантура и выше"],
  ],
  educationField: [
    ["ib", "Информационная безопасность"],
    ["it", "ИТ, программирование"],
    ["technical", "Другое техническое"],
    ["other", "Нетехническое"],
  ],
  ibExperience: [
    ["none", "Нет опыта"],
    ["lt1", "Меньше года"],
    ["1_3", "1–3 года"],
    ["3_5", "3–5 лет"],
    ["gt5", "Больше 5 лет"],
  ],
  learningSources: [
    ["university", "Учёба в вузе или колледже"],
    ["courses", "Курсы и учебные центры"],
    ["self_study", "Самостоятельно"],
    ["work", "На работе"],
    ["ctf", "CTF, олимпиады, соревнования"],
  ],
};

// Возрастные группы для статистики (возраст хранится числом).
const AGE_BANDS = [
  [14, 17, "до 18"],
  [18, 22, "18–22"],
  [23, 29, "23–29"],
  [30, 39, "30–39"],
  [40, 99, "40 и старше"],
];

const values = (key) => OPTIONS[key].map(([v]) => v);
const label = (key, value) => (OPTIONS[key].find(([v]) => v === value) || [null, value])[1];
const ageBand = (age) => (AGE_BANDS.find(([lo, hi]) => age >= lo && age <= hi) || [0, 0, "—"])[2];

// Проверяет поля профиля из тела запроса. Возвращает { problems, profile }:
// profile — значения в виде колонок таблицы people.
function validateProfile(body) {
  const problems = [];
  const profile = {};
  const pick = (key, column, required) => {
    const v = body[key];
    if (v === undefined || v === null || v === "") {
      if (required) problems.push(`не заполнено поле «${FIELD_TITLES[key]}»`);
      profile[column] = null;
      return;
    }
    if (!values(key).includes(v)) problems.push(`недопустимое значение поля «${FIELD_TITLES[key]}»`);
    else profile[column] = v;
  };

  pick("gender", "gender", true);
  const age = Number(body.age);
  if (!Number.isInteger(age) || age < 14 || age > 99) problems.push("укажите возраст числом от 14 до 99");
  else profile.age = age;
  pick("status", "status", true);
  pick("educationLevel", "education_level", true);
  pick("educationField", "education_field", true);
  pick("ibExperience", "ib_experience", true);

  if (profile.status === "student") {
    const year = Number(body.studyYear);
    if (!Number.isInteger(year) || year < 1 || year > 6) problems.push("укажите курс от 1 до 6");
    else profile.study_year = year;
  } else profile.study_year = null;

  const sources = Array.isArray(body.learningSources) ? [...new Set(body.learningSources)] : [];
  if (sources.some((s) => !values("learningSources").includes(s))) problems.push("недопустимый источник знаний");
  profile.learning_sources = JSON.stringify(sources);

  profile.has_certifications = typeof body.hasCertifications === "boolean" ? body.hasCertifications : null;
  return { problems, profile };
}

const FIELD_TITLES = {
  gender: "Пол",
  status: "Кто вы сейчас",
  educationLevel: "Образование",
  educationField: "Направление образования",
  ibExperience: "Опыт работы в ИБ",
};

// Профиль в виде для API (из строки таблицы people).
function profileView(p) {
  return {
    gender: p.gender,
    age: p.age,
    status: p.status,
    studyYear: p.study_year,
    educationLevel: p.education_level,
    educationField: p.education_field,
    ibExperience: p.ib_experience,
    learningSources: p.learning_sources || [],
    hasCertifications: p.has_certifications,
  };
}

function publicOptions() {
  const out = {};
  for (const [key, list] of Object.entries(OPTIONS)) out[key] = list.map(([value, title]) => ({ value, title }));
  out.ageBands = AGE_BANDS.map(([min, max, title]) => ({ min, max, title }));
  return out;
}

module.exports = { OPTIONS, AGE_BANDS, values, label, ageBand, validateProfile, profileView, publicOptions };
