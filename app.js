"use strict";

/* ===========================================================
   Reddit 対訳ビューワー (English <-> Japanese alternating reader)
   Pure client-side, no build step. Designed for iPad Safari /
   "Add to Home Screen" usage.
   =========================================================== */

const STORAGE_KEYS = {
  settings: "rav_settings_v1",
  history: "rav_history_v1",
  translationCache: "rav_translation_cache_v1",
};

const DEFAULT_SETTINGS = {
  order: "ja-en",       // "ja-en" | "en-ja"
  reveal: "always",     // "always" | "tap"
  fontSize: "medium",   // "small" | "medium" | "large" | "xlarge"
  theme: "system",      // "system" | "light" | "dark"
};

const FONT_SIZE_PX = { small: 15, medium: 17, large: 19, xlarge: 22 };

const MAX_HISTORY = 20;
const TRANSLATE_CONCURRENCY = 3;

// ---------- state ----------
let settings = loadSettings();
let currentArticle = null; // { title, sentences: [{en, ja, status}] }
let translationCache = loadTranslationCache();

// ---------- boot ----------
document.addEventListener("DOMContentLoaded", () => {
  applySettingsToUI();
  applyTheme();
  applyFontSize();
  wireStaticEvents();
  renderHistory();
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {
      /* offline app-shell caching is a nice-to-have; ignore failures */
    });
  });
}

// =====================================================
// Settings persistence
// =====================================================
function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.settings);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(settings));
  } catch {
    /* storage unavailable (private mode) - ignore */
  }
}

function loadTranslationCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.translationCache);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveTranslationCacheThrottled() {
  clearTimeout(saveTranslationCacheThrottled._t);
  saveTranslationCacheThrottled._t = setTimeout(() => {
    try {
      // Cap cache size to avoid unbounded growth.
      const keys = Object.keys(translationCache);
      if (keys.length > 4000) {
        const trimmed = {};
        keys.slice(keys.length - 3000).forEach((k) => (trimmed[k] = translationCache[k]));
        translationCache = trimmed;
      }
      localStorage.setItem(STORAGE_KEYS.translationCache, JSON.stringify(translationCache));
    } catch {
      /* ignore quota errors */
    }
  }, 400);
}

// =====================================================
// History persistence
// =====================================================
function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.history);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveHistory(list) {
  try {
    localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

function addToHistory(article) {
  const list = loadHistory();
  const entry = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: article.title || article.sentences[0]?.en?.slice(0, 60) || "無題",
    savedAt: Date.now(),
    sentences: article.sentences.map((s) => ({ en: s.en, ja: s.ja || null })),
  };
  const deduped = list.filter((e) => e.title !== entry.title);
  deduped.unshift(entry);
  saveHistory(deduped.slice(0, MAX_HISTORY));
  renderHistory();
}

function renderHistory() {
  const list = loadHistory();
  const panel = document.getElementById("historyPanel");
  const ul = document.getElementById("historyList");
  ul.innerHTML = "";
  if (list.length === 0) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  for (const entry of list) {
    const li = document.createElement("li");

    const btn = document.createElement("button");
    btn.className = "history-item-btn";
    btn.textContent = entry.title;
    btn.addEventListener("click", () => openHistoryEntry(entry));

    const del = document.createElement("button");
    del.className = "history-delete-btn";
    del.setAttribute("aria-label", "削除");
    del.textContent = "🗑";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      const remaining = loadHistory().filter((x) => x.id !== entry.id);
      saveHistory(remaining);
      renderHistory();
    });

    li.appendChild(btn);
    li.appendChild(del);
    ul.appendChild(li);
  }
}

function openHistoryEntry(entry) {
  currentArticle = {
    title: entry.title,
    sentences: entry.sentences.map((s) => ({
      en: s.en,
      ja: s.ja,
      status: s.ja ? "done" : "pending",
    })),
  };
  showReader();
  renderSentenceList();
  translatePending();
}

// =====================================================
// UI wiring
// =====================================================
function wireStaticEvents() {
  // tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const tab = btn.dataset.tab;
      document.querySelectorAll("[data-tab-panel]").forEach((p) => {
        p.classList.toggle("hidden", p.dataset.tabPanel !== tab);
      });
    });
  });

  document.getElementById("loadPasteBtn").addEventListener("click", onLoadPasteClicked);
  document.getElementById("loadUrlBtn").addEventListener("click", onLoadUrlClicked);
  document.getElementById("backBtn").addEventListener("click", showInput);

  // settings drawer
  document.getElementById("settingsBtn").addEventListener("click", () => {
    document.getElementById("settingsOverlay").classList.remove("hidden");
  });
  document.getElementById("closeSettingsBtn").addEventListener("click", closeSettings);
  document.getElementById("settingsOverlay").addEventListener("click", (e) => {
    if (e.target.id === "settingsOverlay") closeSettings();
  });

  wireSegmented("orderSegmented", (val) => {
    settings.order = val;
    saveSettings();
    renderSentenceList();
  });
  wireSegmented("revealSegmented", (val) => {
    settings.reveal = val;
    saveSettings();
    renderSentenceList();
  });
  wireSegmented("fontSegmented", (val) => {
    settings.fontSize = val;
    saveSettings();
    applyFontSize();
  });
  wireSegmented("themeSegmented", (val) => {
    settings.theme = val;
    saveSettings();
    applyTheme();
  });
}

function wireSegmented(containerId, onChange) {
  const container = document.getElementById(containerId);
  container.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      container.querySelectorAll("button").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      onChange(btn.dataset.value);
    });
  });
}

function closeSettings() {
  document.getElementById("settingsOverlay").classList.add("hidden");
}

function applySettingsToUI() {
  setSegmentedActive("orderSegmented", settings.order);
  setSegmentedActive("revealSegmented", settings.reveal);
  setSegmentedActive("fontSegmented", settings.fontSize);
  setSegmentedActive("themeSegmented", settings.theme);
}

function setSegmentedActive(containerId, value) {
  const container = document.getElementById(containerId);
  container.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("active", b.dataset.value === value);
  });
}

function applyTheme() {
  if (settings.theme === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", settings.theme);
  }
}

function applyFontSize() {
  document.documentElement.style.setProperty(
    "--reader-font-size",
    `${FONT_SIZE_PX[settings.fontSize] || FONT_SIZE_PX.medium}px`
  );
}

function showReader() {
  document.getElementById("inputScreen").classList.add("hidden");
  document.getElementById("readerScreen").classList.remove("hidden");
  document.getElementById("readerTitle").textContent = currentArticle?.title || "";
  window.scrollTo(0, 0);
}

function showInput() {
  document.getElementById("readerScreen").classList.add("hidden");
  document.getElementById("inputScreen").classList.remove("hidden");
  renderHistory();
}

// =====================================================
// Loading content: paste
// =====================================================
function onLoadPasteClicked() {
  const title = document.getElementById("titleInput").value.trim();
  const body = document.getElementById("bodyInput").value.trim();
  if (!body) {
    document.getElementById("bodyInput").focus();
    return;
  }
  startArticle(title, body);
}

function startArticle(title, rawText) {
  const cleaned = cleanRedditMarkdown(rawText);
  const sentences = splitIntoSentenceObjects(cleaned);
  if (sentences.length === 0) return;

  // Apply any cached translations immediately.
  for (const s of sentences) {
    const cached = translationCache[cacheKey(s.en)];
    if (cached) {
      s.ja = cached;
      s.status = "done";
    }
  }

  currentArticle = { title: title || null, sentences };
  showReader();
  renderSentenceList();
  translatePending();
}

// =====================================================
// Loading content: URL (best-effort via reader proxy)
// =====================================================
async function onLoadUrlClicked() {
  const url = document.getElementById("urlInput").value.trim();
  const statusEl = document.getElementById("urlStatus");
  if (!url) return;

  const btn = document.getElementById("loadUrlBtn");
  btn.disabled = true;
  statusEl.textContent = "取得中…";

  try {
    const text = await fetchReadableText(url);
    const extracted = extractRedditBody(text);
    if (!extracted || extracted.length < 20) {
      throw new Error("empty-extraction");
    }
    statusEl.textContent = "";
    startArticle(guessTitleFromUrl(url), extracted);
  } catch (err) {
    console.error(err);
    statusEl.textContent =
      "取得に失敗しました。お手数ですが「テキストを貼り付け」タブから本文を貼り付けてください。";
  } finally {
    btn.disabled = false;
  }
}

async function fetchReadableText(url) {
  // r.jina.ai returns a readable text/markdown extraction of a page
  // and sends permissive CORS headers, so it works from a static
  // client-side app without a backend.
  const readerUrl = "https://r.jina.ai/" + url;
  const res = await fetch(readerUrl, { headers: { Accept: "text/plain" } });
  if (!res.ok) throw new Error("reader-http-" + res.status);
  return await res.text();
}

function extractRedditBody(readerText) {
  // Heuristic clean-up of the generic readable-page extraction:
  // drop navigation/boilerplate lines that Reddit's page shell adds.
  const boilerplate = [
    /^log in$/i,
    /^sign up$/i,
    /^get app$/i,
    /^open app$/i,
    /^advertisement$/i,
    /^reply$/i,
    /^share$/i,
    /^save$/i,
    /^report$/i,
    /^vote$/i,
    /^\d+(\.\d+)?[km]?\s*(upvotes?|points?|comments?)$/i,
    /^r\/[A-Za-z0-9_]+$/,
    /^u\/[A-Za-z0-9_-]+$/,
    /^\[.*\]\(.*\)$/, // stray markdown link-only lines
    /^-{3,}$/,
  ];

  const lines = readerText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .filter((l) => !boilerplate.some((re) => re.test(l)));

  // Keep from the first substantial paragraph onward; join remaining.
  const meaningful = lines.filter((l) => l.split(/\s+/).length > 3 || /[.!?]$/.test(l));
  return meaningful.join("\n\n");
}

function guessTitleFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const idx = parts.indexOf("comments");
    if (idx !== -1 && parts[idx + 2]) {
      return decodeURIComponent(parts[idx + 2]).replace(/_/g, " ");
    }
  } catch {
    /* ignore */
  }
  return null;
}

// =====================================================
// Text cleaning + sentence splitting
// =====================================================
function cleanRedditMarkdown(text) {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, "") // code blocks
    .replace(/^>\s?/gm, "") // blockquotes
    .replace(/^#{1,6}\s*/gm, "") // headers
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1") // markdown links -> text
    .replace(/(\*\*|__)(.*?)\1/g, "$2") // bold
    .replace(/(\*|_)(.*?)\1/g, "$2") // italic
    .replace(/~~(.*?)~~/g, "$1") // strikethrough
    .replace(/&amp;/g, "&")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .trim();
}

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc",
  "e.g", "i.e", "u.s", "u.k", "approx", "no", "fig", "vol",
]);

function splitIntoSentenceObjects(cleanedText) {
  const paragraphs = cleanedText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const result = [];

  paragraphs.forEach((paragraph, pIdx) => {
    const singleLine = paragraph.replace(/\n/g, " ").replace(/\s+/g, " ").trim();
    if (!singleLine) return;

    const sentences = splitParagraphIntoSentences(singleLine);
    sentences.forEach((s) => {
      result.push({ en: s, ja: null, status: "pending" });
    });
    if (pIdx < paragraphs.length - 1 && sentences.length > 0) {
      result[result.length - 1].paragraphEnd = true;
    }
  });

  return result;
}

function splitParagraphIntoSentences(text) {
  const rough = text.match(/[^.!?]+(?:[.!?]+(?:["')\]]*)|$)/g) || [text];
  const sentences = [];
  let buffer = "";

  for (const piece of rough) {
    buffer += piece;
    const trimmed = buffer.trim();
    if (!trimmed) {
      buffer = "";
      continue;
    }

    const lastWord = trimmed.split(/\s+/).pop().replace(/[.!?"')\]]+$/, "").toLowerCase();
    const endsWithAbbrev = ABBREVIATIONS.has(lastWord);
    const endsWithInitial = /^[A-Za-z]\.$/.test(trimmed.split(/\s+/).pop());

    if ((endsWithAbbrev || endsWithInitial) && piece !== rough[rough.length - 1]) {
      continue;
    }

    sentences.push(trimmed.replace(/\s+/g, " "));
    buffer = "";
  }

  if (buffer.trim()) sentences.push(buffer.trim().replace(/\s+/g, " "));
  return sentences.filter((s) => s.length > 0);
}

// =====================================================
// Rendering the sentence list
// =====================================================
function renderSentenceList() {
  const container = document.getElementById("sentenceList");
  container.innerHTML = "";

  if (!currentArticle) return;

  currentArticle.sentences.forEach((sentence, idx) => {
    const pair = document.createElement("div");
    pair.className = "sentence-pair";
    pair.dataset.index = String(idx);

    const enBlock = makeSentenceBlock(sentence, "en");
    const jaBlock = makeSentenceBlock(sentence, "ja");

    if (settings.order === "ja-en") {
      pair.appendChild(jaBlock);
      pair.appendChild(enBlock);
    } else {
      pair.appendChild(enBlock);
      pair.appendChild(jaBlock);
    }

    container.appendChild(pair);

    if (sentence.paragraphEnd) {
      const spacer = document.createElement("div");
      spacer.className = "paragraph-break";
      container.appendChild(spacer);
    }
  });
}

function makeSentenceBlock(sentence, lang) {
  const block = document.createElement("div");
  block.className = `sentence-block ${lang}`;

  const isJa = lang === "ja";
  const tappable = settings.reveal === "tap";
  // In "tap to reveal" mode we conceal the *English* side by default,
  // since the common use case is: read the Japanese, then check the original.
  const shouldConceal = tappable && lang === "en";

  if (shouldConceal) {
    block.classList.add("tappable", "concealed");
    block.addEventListener("click", () => block.classList.remove("concealed"));
  }

  const textSpan = document.createElement("span");
  textSpan.className = "sentence-text";

  if (isJa) {
    if (sentence.status === "done" && sentence.ja) {
      textSpan.textContent = sentence.ja;
    } else if (sentence.status === "error") {
      textSpan.textContent = "（翻訳に失敗しました）";
    } else {
      block.classList.add("loading");
      const dot = document.createElement("span");
      dot.className = "spinner-dot";
      block.appendChild(dot);
      textSpan.textContent = "翻訳中…";
    }
    sentence._jaBlockRef = block;
    sentence._jaTextRef = textSpan;
  } else {
    textSpan.textContent = sentence.en;
  }

  block.appendChild(textSpan);
  return block;
}

function updateSentenceBlockDom(sentence) {
  const block = sentence._jaBlockRef;
  const textSpan = sentence._jaTextRef;
  if (!block || !textSpan) return;

  block.classList.remove("loading");
  block.querySelector(".spinner-dot")?.remove();

  if (sentence.status === "done" && sentence.ja) {
    textSpan.textContent = sentence.ja;
  } else if (sentence.status === "error") {
    textSpan.textContent = "（翻訳に失敗しました）";
  }
}

// =====================================================
// Translation (client-side, no API key required)
// =====================================================
function cacheKey(enText) {
  return "en:ja:" + enText;
}

async function translatePending() {
  if (!currentArticle) return;
  const queue = currentArticle.sentences.filter((s) => s.status === "pending" || s.status === "error");
  if (queue.length === 0) {
    updateProgressBar();
    return;
  }

  updateProgressBar();
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const sentence = queue[cursor++];
      await translateOne(sentence);
      updateSentenceBlockDom(sentence);
      updateProgressBar();
    }
  }

  const workers = Array.from({ length: Math.min(TRANSLATE_CONCURRENCY, queue.length) }, worker);
  await Promise.all(workers);

  // Persist completed translations into history if this article came from one.
  if (currentArticle) {
    addToHistory(currentArticle);
  }
}

function updateProgressBar() {
  if (!currentArticle) return;
  const total = currentArticle.sentences.length;
  const done = currentArticle.sentences.filter((s) => s.status === "done" || s.status === "error").length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  const fill = document.getElementById("translateProgressFill");
  const bar = document.getElementById("translateProgress");
  fill.style.width = pct + "%";
  bar.style.opacity = pct >= 100 ? "0" : "1";
}

async function translateOne(sentence, attempt = 0) {
  const key = cacheKey(sentence.en);
  if (translationCache[key]) {
    sentence.ja = translationCache[key];
    sentence.status = "done";
    return;
  }

  try {
    const translated = await googleTranslate(sentence.en);
    sentence.ja = translated;
    sentence.status = "done";
    translationCache[key] = translated;
    saveTranslationCacheThrottled();
  } catch (err) {
    if (attempt < 2) {
      await sleep(500 * (attempt + 1));
      return translateOne(sentence, attempt + 1);
    }
    sentence.status = "error";
    console.error("translate failed:", err);
  }
}

async function googleTranslate(text) {
  const url =
    "https://translate.googleapis.com/translate_a/single" +
    "?client=gtx&sl=en&tl=ja&dt=t&q=" +
    encodeURIComponent(text);
  const res = await fetch(url);
  if (!res.ok) throw new Error("translate-http-" + res.status);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error("translate-bad-response");
  return data[0].map((chunk) => chunk[0]).join("");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
