// Общий код страниц: запросы к API, шапка и подвал, мелкие помощники.
// Подключается обычным <script> — сборки нет, всё доступно через window.App.
(function () {
  const BRAND = "Периметр";

  function esc(v) {
    return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  // Запрос к API. Ошибка несёт status и тело ответа — страницы решают по
  // ним, что показать (например, 401 — отправить на вход).
  async function api(path, options = {}) {
    const init = { method: options.method || "GET", headers: {}, credentials: "same-origin" };
    if (options.body !== undefined) {
      init.method = options.method || "POST";
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (e) {
      const err = new Error("Нет связи с сервером. Проверьте подключение и попробуйте ещё раз.");
      err.status = 0;
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Ошибка ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // «14 ноября 2026» — без хвоста « г.», чтобы дата вставала в середину фразы.
  const fmtDate = (d) =>
    d ? new Date(d).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" }).replace(/\s*г\.$/, "") : "—";
  const fmtDateTime = (d) =>
    d ? new Date(d).toLocaleString("ru-RU", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

  // plural(5, "вопрос", "вопроса", "вопросов") -> "5 вопросов"
  function plural(n, one, few, many) {
    const m10 = n % 10;
    const m100 = n % 100;
    const word = m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
    return `${n} ${word}`;
  }

  const param = (name) => new URLSearchParams(location.search).get(name);

  let toastTimer;
  function toast(message) {
    let el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      el.setAttribute("role", "status");
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
  }

  // ----- Тема: системная по умолчанию, ручной выбор запоминается -----
  function storedTheme() {
    try {
      return localStorage.getItem("theme");
    } catch (e) {
      return null;
    }
  }
  function applyTheme(theme) {
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  }
  applyTheme(storedTheme());
  function toggleTheme() {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
    const next = dark ? "light" : "dark";
    applyTheme(next);
    try {
      localStorage.setItem("theme", next);
    } catch (e) {
      /* тема просто не запомнится */
    }
  }

  const LOGO = `<svg viewBox="0 0 28 28" fill="none" aria-hidden="true"><rect x="2" y="2" width="24" height="24" rx="7" stroke="currentColor" stroke-width="2.4"/><rect x="8" y="8" width="12" height="12" rx="3.5" stroke="currentColor" stroke-width="2.4" opacity=".55"/><circle cx="14" cy="14" r="2" fill="currentColor"/></svg>`;
  const ICON_THEME = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
  const ICON_MENU = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>`;

  const LINKS = [
    { href: "/#programs", key: "program", label: "Программы" },
    { href: "/diagnostic", key: "diagnostic", label: "Диагностика" },
    { href: "/practice", key: "practice", label: "Подготовка" },
    { href: "/requirements", key: "requirements", label: "Требования" },
    { href: "/certificate", key: "certificate", label: "Проверить сертификат" },
  ];

  // Рисует шапку и подвал. active — ключ текущего раздела; mode: 'participant'
  // (по умолчанию) или 'expert' — у эксперта своя шапка без разделов участника.
  // Возвращает профиль вошедшего участника (или null).
  async function shell({ active, mode = "participant" } = {}) {
    const nav = document.createElement("header");
    nav.className = "nav";
    const links =
      mode === "expert"
        ? `<a href="/expert" class="active">Кабинет эксперта</a>`
        : LINKS.map((l) => `<a href="${l.href}" class="${l.key === active ? "active" : ""}">${l.label}</a>`).join("");
    nav.innerHTML = `
      <div class="wrap nav-inner">
        <a class="brand" href="/">${LOGO}<span>${BRAND}</span></a>
        <nav class="nav-links" aria-label="Разделы">${links}</nav>
        <div class="nav-side">
          <button class="icon-btn" type="button" id="theme-btn" aria-label="Сменить тему">${ICON_THEME}</button>
          <span id="nav-account"></span>
          <button class="icon-btn nav-toggle" type="button" id="nav-toggle" aria-label="Меню">${ICON_MENU}</button>
        </div>
      </div>`;
    document.body.prepend(nav);
    nav.querySelector("#theme-btn").addEventListener("click", toggleTheme);
    nav.querySelector("#nav-toggle").addEventListener("click", () => nav.classList.toggle("open"));

    const footer = document.createElement("footer");
    footer.className = "footer";
    footer.innerHTML = `
      <div class="wrap row">
        <span>© ${new Date().getFullYear()} ${BRAND}. Программы построены на профессиональных стандартах Минтруда России.</span>
        <span class="row"><a href="/certificate">Проверка сертификата</a><a href="/expert">Вход для экспертов</a></span>
      </div>`;
    document.body.appendChild(footer);

    if (mode === "expert") return null;
    const account = nav.querySelector("#nav-account");
    let me = null;
    try {
      me = await api("/api/people/me");
    } catch (e) {
      me = null;
    }
    account.innerHTML = me
      ? `<a class="btn sm ${active === "cabinet" ? "" : "ghost"}" href="/cabinet">Кабинет</a>`
      : `<a class="btn sm ghost" href="/login">Войти</a>`;
    return me;
  }

  // Для страниц, которым нужен вошедший участник.
  function requireLogin(me) {
    if (me) return true;
    location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    return false;
  }

  const STAGE_LABEL = { theory: "Теория", practical: "Практика", review: "На проверке у эксперта", done: "Завершена" };

  // Метка состояния попытки для списков.
  function attemptBadge(a) {
    if (a.result === "passed") return `<span class="badge ok">Сдан</span>`;
    if (a.result === "failed") return `<span class="badge bad">Не сдан</span>`;
    if (a.stage === "review") return `<span class="badge warn">На проверке</span>`;
    return `<span class="badge accent">В процессе · ${STAGE_LABEL[a.stage].toLowerCase()}</span>`;
  }

  window.App = { BRAND, LOGO, esc, api, fmtDate, fmtDateTime, plural, param, toast, shell, requireLogin, attemptBadge, STAGE_LABEL };
})();
