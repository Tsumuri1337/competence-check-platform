const path = require("path");
const express = require("express");
const cors = require("cors");

const { listStandards, getStandardByCode } = require("./routes/standards");
const assessments = require("./routes/assessments");
const experts = require("./routes/experts");
const certificates = require("./routes/certificates");
const programs = require("./routes/programs");
const practice = require("./routes/practice");
const { login, logout, me, changePassword } = require("./routes/auth");
const people = require("./routes/people");
const requirements = require("./routes/requirements");
const { parseCookies } = require("./lib/cookies");

const PORT = process.env.PORT || 3001;

const app = express();
// Открытый CORS для локальной разработки. Сузить при реальном деплое.
app.use(cors());
app.use(express.json({ limit: "200kb" }));
app.use((req, res, next) => {
  req.cookies = parseCookies(req.headers.cookie);
  next();
});

// Страницы и статика раздаются backend'ом из папки web/ — отдельного
// фронтенд-проекта и сборки нет, это обычные HTML/CSS/JS.
const WEB_ROOT = path.join(__dirname, "..", "..", "web");
app.use(express.static(WEB_ROOT, { extensions: ["html"] }));

// Вход эксперта.
app.post("/api/auth/login", login);
app.post("/api/auth/logout", logout);
app.get("/api/auth/me", me);
app.post("/api/auth/change-password", changePassword);

// Учётная запись участника.
app.post("/api/people/register", people.register);
app.post("/api/people/login", people.login);
app.post("/api/people/logout", people.logout);
app.get("/api/people/me", people.me);

// Программы сертификации и тренировка.
app.get("/api/programs", programs.listPrograms);
app.get("/api/programs/:slug", programs.getProgram);
app.get("/api/practice/:slug", practice.overview);
app.get("/api/practice/:slug/questions", practice.questions);
app.post("/api/practice/answers", practice.answer);

// Справочник требований профстандартов.
app.get("/api/standards", listStandards);
app.get("/api/standards/:code", getStandardByCode);
app.get("/api/standards/:code/topics", requirements.getStandardTopicIndex);
app.get("/api/topics", requirements.listTopics);
app.get("/api/topics/:slug", requirements.getTopic);
app.get("/api/labor-functions/:id", requirements.getLaborFunction);
app.get("/api/competency-items/:id", requirements.getCompetencyItem);
app.get("/api/requirements/search", requirements.search);
app.get("/api/certifications", requirements.listCertifications);

// Попытка экзамена — участник.
app.post("/api/assessments", assessments.startAssessment);
app.get("/api/assessments/:id", assessments.getAssessment);
app.get("/api/assessments/:id/quiz", assessments.getQuiz);
app.post("/api/assessments/:id/quiz-responses", assessments.submitQuizResponses);
app.get("/api/assessments/:id/practical-task", assessments.getPracticalTask);
app.post("/api/assessments/:id/practical-submission", assessments.submitPracticalSubmission);
app.get("/api/assessments/:id/result", assessments.getResult);

// Попытка экзамена — эксперт.
app.get("/api/assessments", experts.listAssessments);
app.get("/api/assessments/:id/report", experts.getAssessmentReport);
app.post("/api/assessments/:assessmentId/practical-submissions/:submissionId/score", experts.scorePracticalSubmission);
app.post("/api/assessments/:id/finalize", experts.finalizeAttempt);
app.post("/api/assessments/:id/ai-summary", experts.createAiSummary);
app.get("/api/assessments/:id/ai-summary/prompt", experts.getAiSummaryPrompt);
app.post("/api/assessments/:id/ai-summary/import", experts.importAiSummary);

// Сертификаты: публичная проверка по номеру и отзыв экспертом.
app.get("/api/certificates/:number", certificates.verifyCertificate);
app.post("/api/certificates/:number/revoke", certificates.revokeCertificate);

app.use((req, res) => {
  res.status(404).json({ error: "Маршрут не найден" });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    res.status(400).json({ error: "Некорректный JSON в теле запроса" });
    return;
  }
  res.status(500).json({ error: "Внутренняя ошибка сервера", detail: err.message });
});

// При `node src/server.js` слушаем порт; при require() из тестов отдаём
// только app — тесты сами поднимают сервер на случайном порту.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Certification platform backend listening on http://localhost:${PORT}`);
  });
}

module.exports = app;
