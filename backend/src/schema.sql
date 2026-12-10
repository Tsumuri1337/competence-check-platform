-- Схема БД: платформа сертификации специалистов по ИБ на основе
-- профстандартов Минтруда. Файл идемпотентен: применяется и к пустой базе,
-- и поверх прежних версий (см. раздел «Переход с прежней схемы» в конце).

-- ===== Справочник профстандартов =====
-- Транскрибирован из официальных текстов (backend/src/content/*.json —
-- источник для seed.js).

CREATE TABLE IF NOT EXISTS standards (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,           -- '06.030' и т.д.
  title TEXT NOT NULL,
  order_ref TEXT NOT NULL,             -- 'Приказ Минтруда России от 14.09.2022 N 536н'
  source_url TEXT
);

CREATE TABLE IF NOT EXISTS generalized_functions (
  id SERIAL PRIMARY KEY,
  standard_id INTEGER NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  code TEXT NOT NULL,                  -- 'A', 'B', ...
  title TEXT NOT NULL,
  qualification_level INTEGER NOT NULL,
  UNIQUE (standard_id, code)
);

CREATE TABLE IF NOT EXISTS labor_functions (
  id SERIAL PRIMARY KEY,
  generalized_function_id INTEGER NOT NULL REFERENCES generalized_functions(id) ON DELETE CASCADE,
  code TEXT NOT NULL,                  -- 'A/01.5', ...
  title TEXT NOT NULL,
  UNIQUE (generalized_function_id, code)
);

CREATE TABLE IF NOT EXISTS competency_items (
  id SERIAL PRIMARY KEY,
  labor_function_id INTEGER NOT NULL REFERENCES labor_functions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('knowledge', 'skill')),
  text TEXT NOT NULL
);

-- ===== Банк вопросов и заданий =====
-- Авторский контент, составленный по знаниям/умениям стандарта.

CREATE TABLE IF NOT EXISTS quiz_questions (
  id SERIAL PRIMARY KEY,
  standard_id INTEGER NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  labor_function_id INTEGER REFERENCES labor_functions(id) ON DELETE SET NULL,
  text TEXT NOT NULL,
  options JSONB NOT NULL,              -- ["вариант 1", "вариант 2", ...]
  correct_index INTEGER NOT NULL
);

-- Банк делится на два непересекающихся пула: 'practice' — открытые вопросы
-- для подготовки (участник сразу видит верный ответ), 'exam' — только для
-- экзамена. Так тренировка не раскрывает экзаменационные вопросы.
-- Разбиение делает seed.js (каждый третий вопрос трудовой функции).
ALTER TABLE quiz_questions ADD COLUMN IF NOT EXISTS pool TEXT NOT NULL DEFAULT 'exam' CHECK (pool IN ('exam', 'practice'));

CREATE TABLE IF NOT EXISTS practical_tasks (
  id SERIAL PRIMARY KEY,
  standard_id INTEGER NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  labor_function_id INTEGER REFERENCES labor_functions(id) ON DELETE SET NULL,
  prompt TEXT NOT NULL,
  rubric TEXT NOT NULL
);

-- ===== Участники и эксперты =====
-- Участник (people) — тот, кто готовится и сдаёт экзамен. ФИО и email
-- хранятся зашифрованными (AES-256-GCM, см. src/lib/pii.js); шифртекст со
-- случайным IV не годится для поиска и UNIQUE, поэтому уникальность и
-- поиск по email идут через детерминированный HMAC-хэш email_hash.

CREATE TABLE IF NOT EXISTS people (
  id SERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL
);
ALTER TABLE people ADD COLUMN IF NOT EXISTS email_hash TEXT;
ALTER TABLE people DROP CONSTRAINT IF EXISTS people_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS people_email_hash_key ON people(email_hash);
ALTER TABLE people ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE people ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- Согласие на обработку ПДн и на публичную проверку сертификата по номеру.
ALTER TABLE people ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS person_sessions (
  id SERIAL PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,   -- sha256 токена из httpOnly-куки; сам токен на сервере не хранится
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

-- Эксперт (таблица reviewers — историческое имя) проверяет практические
-- задания и выносит результат экзамена. Пароль — scrypt-хэш ("соль:хэш").
CREATE TABLE IF NOT EXISTS reviewers (
  id SERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'expert'
);
ALTER TABLE reviewers ADD COLUMN IF NOT EXISTS password_hash TEXT;

CREATE TABLE IF NOT EXISTS reviewer_sessions (
  id SERIAL PRIMARY KEY,
  reviewer_id INTEGER NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

-- Неудачные попытки входа — для блокировки перебора пароля. key:
-- 'email:<email>' (эксперт), 'person-email:<email>' (участник) или
-- 'ip:<адрес>'; в БД, а не в памяти, чтобы лимит переживал перезапуск.
CREATE TABLE IF NOT EXISTS login_attempts (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_attempts_key_at ON login_attempts(key, at);

-- ===== Попытка экзамена =====
-- assessments — одна попытка сдачи программы сертификации: теория (тест с
-- лимитом времени) -> практические задания -> проверка экспертом -> результат.

CREATE TABLE IF NOT EXISTS assessments (
  id SERIAL PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id),
  standard_id INTEGER NOT NULL REFERENCES standards(id),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS program_slug TEXT;   -- content/programs.json

-- Случайная выборка вопросов и заданий этой попытки — делается один раз и
-- сохраняется, чтобы обновление страницы показывало тот же набор.
-- quiz_assignment: [{ "questionId": 1, "optionOrder": [2,0,3,1] }, ...] —
-- optionOrder переставляет варианты для показа; при сохранении ответа
-- индекс переводится обратно (см. routes/assessments.js).
-- task_assignment: [taskId, taskId].
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS quiz_assignment JSONB;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS task_assignment JSONB;
-- quiz_started_at — старт таймера теории; quiz_submitted_at запрещает
-- повторную отправку ответов.
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS quiz_started_at TIMESTAMPTZ;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS quiz_submitted_at TIMESTAMPTZ;
-- Итог попытки. result выносится один раз (lib/attempts.js): автоматически,
-- если теория не сдана или время вышло, либо экспертом после проверки
-- практики. final_score — итоговый балл 0–100 на момент вынесения.
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS result TEXT CHECK (result IN ('passed', 'failed'));
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS result_reason TEXT;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS final_score INTEGER;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS finalized_by INTEGER REFERENCES reviewers(id);
CREATE INDEX IF NOT EXISTS assessments_person ON assessments(person_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quiz_responses (
  id SERIAL PRIMARY KEY,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES quiz_questions(id),
  selected_index INTEGER NOT NULL,
  is_correct BOOLEAN NOT NULL,
  UNIQUE (assessment_id, question_id)
);
-- Время ответа на вопрос (мс, со стороны клиента, ограничивается сервером) —
-- для признака «мгновенное угадывание» (src/lib/scoring.js).
ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS time_ms INTEGER;

CREATE TABLE IF NOT EXISTS practical_submissions (
  id SERIAL PRIMARY KEY,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES practical_tasks(id),
  submission_text TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewer_id INTEGER REFERENCES reviewers(id),
  reviewer_score INTEGER,
  reviewer_notes TEXT,
  reviewed_at TIMESTAMPTZ,
  UNIQUE (assessment_id, task_id)
);

-- Журнал действий эксперта с попытками (просмотр отчёта, оценка, результат).
CREATE TABLE IF NOT EXISTS access_log (
  id SERIAL PRIMARY KEY,
  reviewer_id INTEGER NOT NULL REFERENCES reviewers(id),
  assessment_id INTEGER NOT NULL REFERENCES assessments(id),
  action TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===== Выданные сертификаты =====
-- Сертификат выдаётся за успешную попытку. number — публичный номер, по
-- которому любой может проверить подлинность (routes/certificates.js);
-- holder_name — ФИО на момент выдачи, зашифровано как прочие ПДн.
CREATE TABLE IF NOT EXISTS issued_certificates (
  id SERIAL PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  assessment_id INTEGER NOT NULL UNIQUE REFERENCES assessments(id),
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  program_slug TEXT NOT NULL,
  holder_name TEXT NOT NULL,
  score INTEGER NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  revoked_by INTEGER REFERENCES reviewers(id)
);
CREATE INDEX IF NOT EXISTS issued_certificates_person ON issued_certificates(person_id);

-- ===== Тренировка =====
-- Ответы участника на вопросы тренировочного пула — по ним считается
-- готовность по темам в личном кабинете.
CREATE TABLE IF NOT EXISTS practice_answers (
  id SERIAL PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
  is_correct BOOLEAN NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS practice_answers_person ON practice_answers(person_id, question_id, at DESC);

-- ===== Тематический индекс требований =====
-- Темы (VPN, ЛВС, криптография, ...) поверх пунктов знаний/умений всех
-- профстандартов. Производные данные: seed.js пересобирает их из
-- content/topics.json при каждом запуске (правила, а не ручная разметка).
CREATE TABLE IF NOT EXISTS topics (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL,
  category_title TEXT NOT NULL,
  title TEXT NOT NULL,
  title_en TEXT,
  description TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS competency_item_topics (
  competency_item_id INTEGER NOT NULL REFERENCES competency_items(id) ON DELETE CASCADE,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  PRIMARY KEY (competency_item_id, topic_id)
);
CREATE INDEX IF NOT EXISTS competency_item_topics_topic ON competency_item_topics(topic_id);

CREATE TABLE IF NOT EXISTS quiz_question_topics (
  quiz_question_id INTEGER NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  PRIMARY KEY (quiz_question_id, topic_id)
);

-- ===== AI-разбор попытки =====
-- Структурированный ответ модели (src/lib/aiSummary.js) хранится целиком;
-- каждое формирование — новая строка (история сохраняется).
CREATE TABLE IF NOT EXISTS ai_summaries (
  id SERIAL PRIMARY KEY,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  reviewer_id INTEGER REFERENCES reviewers(id),
  model TEXT NOT NULL,
  content JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_summaries_assessment ON ai_summaries(assessment_id, created_at DESC);

-- ===== Исследование: приглашения, профиль участника, диагностика =====
-- Платформа используется и как инструмент исследования: участники приходят
-- по ссылке-приглашению, заполняют профиль (пол и возраст обязательны, имя —
-- нет) и проходят короткую диагностику по всем пяти профстандартам.
-- Результаты сравниваются между группами (студенты, выпускники, работающие
-- специалисты и т.д.) — см. routes/research.js.

CREATE TABLE IF NOT EXISTS invites (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,           -- часть ссылки /join?code=...
  label TEXT NOT NULL,                 -- для кого ссылка: «группа БИТ-221», «коллеги» и т.п.
  created_by INTEGER REFERENCES reviewers(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  active BOOLEAN NOT NULL DEFAULT true
);

-- Имя теперь необязательно: участник может остаться анонимным. Для экзамена
-- на сертификат имя всё равно нужно — его требует старт попытки.
ALTER TABLE people ALTER COLUMN full_name DROP NOT NULL;
-- Участники исследования по приглашению регистрируются без email и пароля.
ALTER TABLE people ALTER COLUMN email DROP NOT NULL;
-- hide_name: имя не показывается эксперту и не попадает в данные исследования.
ALTER TABLE people ADD COLUMN IF NOT EXISTS hide_name BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE people ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IN ('male', 'female'));
ALTER TABLE people ADD COLUMN IF NOT EXISTS age INTEGER CHECK (age BETWEEN 14 AND 99);
-- Значения полей профиля и их подписи — в src/lib/profile.js.
ALTER TABLE people ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE people ADD COLUMN IF NOT EXISTS study_year INTEGER CHECK (study_year BETWEEN 1 AND 6);
ALTER TABLE people ADD COLUMN IF NOT EXISTS education_level TEXT;
ALTER TABLE people ADD COLUMN IF NOT EXISTS education_field TEXT;
ALTER TABLE people ADD COLUMN IF NOT EXISTS ib_experience TEXT;
ALTER TABLE people ADD COLUMN IF NOT EXISTS learning_sources JSONB;
ALTER TABLE people ADD COLUMN IF NOT EXISTS has_certifications BOOLEAN;
ALTER TABLE people ADD COLUMN IF NOT EXISTS invite_id INTEGER REFERENCES invites(id);
-- Согласие на использование обезличенных результатов в исследовании.
ALTER TABLE people ADD COLUMN IF NOT EXISTS research_consent_at TIMESTAMPTZ;

-- Диагностика: 30 вопросов тренировочного пула, по 6 на каждый из пяти
-- профстандартов, проверяется автоматически. Одна на участника.
CREATE TABLE IF NOT EXISTS diagnostic_attempts (
  id SERIAL PRIMARY KEY,
  person_id INTEGER NOT NULL UNIQUE REFERENCES people(id) ON DELETE CASCADE,
  assignment JSONB NOT NULL,           -- [{ questionId, optionOrder }]
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ,
  correct INTEGER,
  total INTEGER,
  percent INTEGER,
  breakdown JSONB                      -- { byStandard: {code: {correct,total}}, byLevel: {...} }
);

CREATE TABLE IF NOT EXISTS diagnostic_responses (
  attempt_id INTEGER NOT NULL REFERENCES diagnostic_attempts(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES quiz_questions(id),
  selected_index INTEGER,              -- NULL — вопрос пропущен
  is_correct BOOLEAN NOT NULL,
  time_ms INTEGER,
  PRIMARY KEY (attempt_id, question_id)
);

-- ===== Переход с прежней схемы =====
-- Платформа раньше была инструментом проверки кандидатов и сотрудников для
-- HR: с разделением «кандидат/сотрудник», решением о найме, OSINT-поиском
-- по человеку и учётом сторонних сертификатов. Всё это убрано.
DROP TABLE IF EXISTS osint_runs;
DROP TABLE IF EXISTS certificates;             -- заявленные сторонние сертификаты (не issued_certificates)
DROP TABLE IF EXISTS self_assessment_ratings;  -- самооценку заменила тренировка по темам
ALTER TABLE people DROP COLUMN IF EXISTS context;
ALTER TABLE people DROP COLUMN IF EXISTS organization_id;
ALTER TABLE people DROP COLUMN IF EXISTS phone;
ALTER TABLE people DROP COLUMN IF EXISTS osint_username;
ALTER TABLE people DROP COLUMN IF EXISTS osint_consent_at;
DROP TABLE IF EXISTS organizations;
ALTER TABLE assessments DROP COLUMN IF EXISTS context;
ALTER TABLE assessments DROP COLUMN IF EXISTS decision;
-- Прежние проверки шли по всему профстандарту без программы и порогов —
-- как попытки экзамена они не имеют смысла и удаляются.
DELETE FROM access_log WHERE assessment_id IN (SELECT id FROM assessments WHERE program_slug IS NULL);
DELETE FROM assessments WHERE program_slug IS NULL;

-- Личные коды участников исследования. Эксперт выпускает пачку кодов для
-- группы и раздаёт по одному на человека. Код один раз открывает регистрацию
-- (профиль и диагностика), после этого по нему же можно вернуться к своим
-- результатам. Второй учётной записи по тому же коду не создать.
CREATE TABLE IF NOT EXISTS participant_codes (
  id SERIAL PRIMARY KEY,
  invite_id INTEGER NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,           -- 8 символов без дефиса, см. src/lib/participantCodes.js
  person_id INTEGER UNIQUE REFERENCES people(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ
);

-- Ограничение регистраций с одного адреса. Хранится только HMAC от IP,
-- без связи с участником; записи старше суток не нужны.
CREATE TABLE IF NOT EXISTS signup_ip_log (
  ip_hash TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signup_ip_log_ip_at ON signup_ip_log (ip_hash, at);
