(() => {
  const root = document.documentElement;
  const body = document.body;
  const basePath = body.dataset.basePath || ".";

  const SCREENSHOTS = {
    console: {
      en: {
        src: `${basePath}/media/console-preview.png`,
        alt: "OpenDive Apple Porcelain Light 4-Tab Control Center",
        caption: "4-Tab Control Center in Apple Porcelain Light: 4/4 Privacy Permissions, Live Companion Orb Stage, Smart Model Routing & Recent Activity."
      },
      zh: {
        src: `${basePath}/media/console-zh.png`,
        alt: "OpenDive 瓷白浅色 4-Tab 控制中心（中文界面）",
        caption: "Apple 瓷白浅色 4-Tab 工作台：顶部 4/4 权限绿胶囊、Live 流体光球舞台、智能选模路由与近期活动。"
      }
    },
    overlay: {
      en: {
        src: `${basePath}/media/overlay-preview.png`,
        alt: "OpenDive Liquid Glass Overlay, Confirm Ring and Privacy Shield",
        caption: "Native Swift Liquid Glass HUD: floating composer, Inkwash screen annotations, and in-place radial Confirm Ring before sensitive actions."
      },
      zh: {
        src: `${basePath}/media/overlay-preview.png`,
        alt: "OpenDive 原生 Liquid Glass 悬浮窗与确认环",
        caption: "原生 Swift Liquid Glass 悬浮层：悬浮指令条、水墨标注卡片，以及高危动作原地径向 Confirm Ring 确认环。"
      }
    },
    benchmark: {
      en: {
        src: `${basePath}/media/benchmark-preview.png`,
        alt: "OpenDive 4-Channel Efficiency and Multi-Model Eval Leaderboard",
        caption: "Activity & Insights: 4-Channel Hybrid routing breakdown, latency percentiles, and 48-cell cross-model evaluation leaderboard."
      },
      zh: {
        src: `${basePath}/media/benchmark-zh.png`,
        alt: "OpenDive 四通道加速效率与多模型评测榜单",
        caption: "活动与洞察：4 通道混合路由加速比、分位耗时统计，以及 48 项跨模型横向评测榜单。"
      }
    },
    packs: {
      en: {
        src: `${basePath}/media/tools-preview.png`,
        alt: "OpenDive Skill Packs Store and Composable Workflows",
        caption: "Skill Packs Store (.opendive-pack.json): curated Developer, Browser Research & Messaging packs with pre-flight security validation."
      },
      zh: {
        src: `${basePath}/media/packs-zh.png`,
        alt: "OpenDive 技能包商店与可编排工作流",
        caption: "技能包商店（.opendive-pack.json）：内置开发者效率、浏览器研究、安全消息三大精选包，导入前自动安全预检。"
      }
    },
    memory: {
      en: {
        src: `${basePath}/media/settings-preview.png`,
        alt: "OpenDive Local SQLite Desktop Memory, Privacy Shield and Settings",
        caption: "Memory, Guardrails & Settings: 100% local 0600 SQLite Desktop Memory, secret-leak blocking, Incognito Mode, and multi-theme controls."
      },
      zh: {
        src: `${basePath}/media/memory-zh.png`,
        alt: "OpenDive 本地 0600 SQLite 个人桌面记忆与安全护栏",
        caption: "记忆与安全：100% 本地 0600 权限 SQLite 个人桌面记忆，内置密钥正则拦截与无痕模式隔离。"
      }
    }
  };

  let currentLang = "en";
  let currentTheme = "light";
  let activeShot = "console";

  function readParam(name) {
    try {
      return new URLSearchParams(window.location.search).get(name);
    } catch {
      return null;
    }
  }

  function safeStorageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, val) {
    try {
      window.localStorage.setItem(key, val);
    } catch {
      // ignore storage errors
    }
  }

  function applyTheme(theme, persist = true) {
    currentTheme = theme === "dark" ? "dark" : "light";
    root.setAttribute("data-theme", currentTheme);
    if (persist) safeStorageSet("opendive_site_theme", currentTheme);
    const themeBtn = document.getElementById("theme-toggle");
    if (themeBtn) {
      themeBtn.setAttribute("aria-pressed", String(currentTheme === "dark"));
      updateThemeLabel();
    }
  }

  function updateThemeLabel() {
    const themeBtn = document.getElementById("theme-toggle");
    if (!themeBtn) return;
    if (currentLang === "zh") {
      themeBtn.textContent = currentTheme === "dark" ? "☀️ 瓷白浅色" : "🌙 黑曜石深色";
    } else {
      themeBtn.textContent = currentTheme === "dark" ? "☀️ Porcelain" : "🌙 Obsidian";
    }
  }

  function updateDemoMedia() {
    const video = document.getElementById("demo-video");
    if (video) {
      const targetSrc = currentLang === "zh"
        ? `${basePath}/media/opendive-demo-zh.mp4`
        : `${basePath}/media/opendive-demo.mp4`;
      const targetPoster = currentLang === "zh"
        ? `${basePath}/media/banner-zh.png`
        : `${basePath}/media/social-preview.png`;
      if (video.getAttribute("poster") !== targetPoster) {
        video.setAttribute("poster", targetPoster);
      }
      if (video.getAttribute("data-active-src") !== targetSrc) {
        video.setAttribute("data-active-src", targetSrc);
        video.src = targetSrc;
        video.load();
      }
    }

    const shotImg = document.getElementById("shot-image");
    const shotCaption = document.getElementById("shot-caption");
    const shot = SCREENSHOTS[activeShot] && SCREENSHOTS[activeShot][currentLang];
    if (shotImg && shot) {
      shotImg.src = shot.src;
      shotImg.alt = shot.alt;
    }
    if (shotCaption && shot) {
      shotCaption.textContent = shot.caption;
    }
  }

  function applyLang(lang, persist = true) {
    currentLang = lang === "zh" ? "zh" : "en";
    root.setAttribute("data-lang", currentLang);
    root.setAttribute("lang", currentLang === "zh" ? "zh-CN" : "en");
    if (persist) safeStorageSet("opendive_site_lang", currentLang);

    const titleAttr = currentLang === "zh" ? body.dataset.titleZh : body.dataset.titleEn;
    if (titleAttr) document.title = titleAttr;

    const descAttr = currentLang === "zh" ? body.dataset.descZh : body.dataset.descEn;
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc && descAttr) metaDesc.setAttribute("content", descAttr);

    document.querySelectorAll("[data-en][data-zh]").forEach((el) => {
      el.textContent = currentLang === "zh" ? el.dataset.zh : el.dataset.en;
    });

    const langBtn = document.getElementById("lang-toggle");
    if (langBtn) {
      langBtn.textContent = currentLang === "zh" ? "EN" : "中文";
      langBtn.setAttribute("aria-label", currentLang === "zh" ? "Switch to English" : "切换为中文");
    }

    updateThemeLabel();
    updateDemoMedia();
  }

  function copyText(text, btn) {
    const labelOrig = btn.dataset.origText || btn.textContent;
    btn.dataset.origText = labelOrig;

    const markCopied = () => {
      btn.classList.add("copied");
      btn.textContent = currentLang === "zh" ? "已复制!" : "Copied!";
      window.setTimeout(() => {
        btn.classList.remove("copied");
        btn.textContent = currentLang === "zh"
          ? (btn.dataset.zh || "复制")
          : (btn.dataset.en || "Copy");
      }, 1800);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(markCopied).catch(() => fallbackCopy(text, markCopied));
    } else {
      fallbackCopy(text, markCopied);
    }
  }

  function fallbackCopy(text, onDone) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      onDone();
    } finally {
      document.body.removeChild(ta);
    }
  }

  // Initialize Theme & Language
  const paramTheme = readParam("theme");
  const savedTheme = safeStorageGet("opendive_site_theme");
  applyTheme(paramTheme || savedTheme || "light", Boolean(paramTheme || savedTheme));

  const paramLang = readParam("lang");
  const savedLang = safeStorageGet("opendive_site_lang");
  applyLang(paramLang || savedLang || "en", Boolean(paramLang || savedLang));

  // Event Listeners
  const themeBtn = document.getElementById("theme-toggle");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      applyTheme(currentTheme === "dark" ? "light" : "dark", true);
    });
  }

  const langBtn = document.getElementById("lang-toggle");
  if (langBtn) {
    langBtn.addEventListener("click", () => {
      applyLang(currentLang === "zh" ? "en" : "zh", true);
    });
  }

  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", () => {
      copyText(btn.getAttribute("data-copy") || "", btn);
    });
  });

  document.querySelectorAll("[data-shot-tab]").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      const target = tabBtn.getAttribute("data-shot-tab");
      if (!target || !SCREENSHOTS[target]) return;
      activeShot = target;
      document.querySelectorAll("[data-shot-tab]").forEach((b) => {
        b.classList.toggle("active", b === tabBtn);
        b.setAttribute("aria-selected", String(b === tabBtn));
      });
      updateDemoMedia();
    });
  });

  const menuToggle = document.getElementById("menu-toggle");
  const mobileDrawer = document.getElementById("mobile-drawer");
  if (menuToggle && mobileDrawer) {
    menuToggle.addEventListener("click", () => {
      const isOpen = mobileDrawer.classList.toggle("open");
      menuToggle.setAttribute("aria-expanded", String(isOpen));
    });
    mobileDrawer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => {
        mobileDrawer.classList.remove("open");
        menuToggle.setAttribute("aria-expanded", "false");
      });
    });
  }
})();
