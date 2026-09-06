/*
 * Reddit 対訳ビューワー - ブックマークレット本体
 *
 * Redditの投稿ページ（/r/.../comments/...）で実行すると、投稿本文とコメントを
 * Redditの公開JSON API（同一オリジンなのでCORSなしで叩ける）から取得し、
 * 一文ごとに「英語原文 → 日本語訳」を地の文として連続表示するオーバーレイを
 * そのページの上に重ねて表示する。Reddit本来の見た目（スコア/アバター等）は
 * 再現せず、シンプルな読み物ビューにする。
 *
 * 単体のjavascript: URIとして実行されることを想定した自己完結スクリプト。
 * 外部スクリプトを追加読み込みしない（Reddit側のCSPでscript-srcが
 * ブロックされていても影響を受けないようにするため）。
 */
(function () {
  "use strict";

  var HOST_ID = "rav-bookmarklet-host";

  // 既にオーバーレイが開いていれば、再実行はトグルクローズとして扱う。
  var already = document.getElementById(HOST_ID);
  if (already) {
    already.remove();
    document.documentElement.classList.remove("rav-no-scroll");
    return;
  }

  var loc = window.location;
  var pathMatch = loc.pathname.match(/^(\/r\/[^\/]+\/comments\/[a-z0-9]+)/i);
  if (!pathMatch) {
    alert(
      "Reddit対訳ビューワー\n\nReddit投稿ページ（/r/サブレディット名/comments/...）を開いてから、もう一度実行してください。"
    );
    return;
  }
  var jsonUrl = loc.origin + pathMatch[1] + ".json?raw_json=1";

  var MAX_COMMENTS = 40;
  var MAX_SENTENCES = 400;
  var TRANSLATE_CONCURRENCY = 3;

  // ---------- overlay shell ----------
  var host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText =
    "all:initial;position:fixed;inset:0;z-index:2147483647;";
  document.documentElement.appendChild(host);
  document.documentElement.classList.add("rav-no-scroll");
  if (!document.getElementById("rav-no-scroll-style")) {
    var noScrollStyle = document.createElement("style");
    noScrollStyle.id = "rav-no-scroll-style";
    noScrollStyle.textContent = "html.rav-no-scroll{overflow:hidden!important;}";
    document.head.appendChild(noScrollStyle);
  }

  var shadow = host.attachShadow({ mode: "open" });

  var style = document.createElement("style");
  style.textContent = [
    ":host{all:initial;}",
    ".rav-root{position:fixed;inset:0;display:flex;flex-direction:column;",
    "font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Yu Gothic',system-ui,sans-serif;",
    "background:#f5f5f3;color:#1c1c1e;}",
    "@media (prefers-color-scheme: dark){.rav-root{background:#0f1115;color:#f1f1f2;}}",
    ".rav-toolbar{display:flex;align-items:center;gap:10px;padding:calc(12px + env(safe-area-inset-top)) 16px 12px;",
    "border-bottom:1px solid rgba(128,128,128,0.25);flex:0 0 auto;}",
    ".rav-title{flex:1;font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
    ".rav-close{appearance:none;border:none;background:rgba(128,128,128,0.15);color:inherit;",
    "width:32px;height:32px;border-radius:16px;font-size:16px;line-height:1;cursor:pointer;flex:0 0 auto;}",
    ".rav-progress{height:3px;background:rgba(128,128,128,0.2);flex:0 0 auto;}",
    ".rav-progress-fill{height:100%;width:0%;background:#e67e22;transition:width .2s ease;}",
    ".rav-body{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:20px 20px calc(40px + env(safe-area-inset-bottom));}",
    ".rav-inner{max-width:700px;margin:0 auto;}",
    ".rav-title-block{font-size:20px;font-weight:700;line-height:1.5;margin:0 0 18px;}",
    ".rav-body-p{font-size:16px;line-height:1.9;margin:0 0 16px;}",
    ".rav-comment-p{font-size:15px;line-height:1.85;margin:0 0 14px;padding-left:12px;",
    "border-left:2px solid rgba(230,126,34,0.35);}",
    ".rav-en{color:inherit;}",
    ".rav-ja{color:#c8611b;font-weight:500;}",
    "@media (prefers-color-scheme: dark){.rav-ja{color:#f2a35c;}}",
    ".rav-ja.rav-pending{opacity:.45;font-weight:400;}",
    ".rav-ja.rav-error-inline{color:#c0392b;font-weight:400;}",
    ".rav-note{font-size:13px;color:#8a8a8f;margin-top:8px;}",
    ".rav-error{font-size:15px;line-height:1.7;}",
  ].join("");
  shadow.appendChild(style);

  var root = document.createElement("div");
  root.className = "rav-root";
  root.innerHTML =
    '<div class="rav-toolbar">' +
    '<div class="rav-title">読み込み中…</div>' +
    '<button class="rav-close" aria-label="閉じる">✕</button>' +
    "</div>" +
    '<div class="rav-progress"><div class="rav-progress-fill"></div></div>' +
    '<div class="rav-body"><div class="rav-inner"><p class="rav-error" style="opacity:.6;">投稿を読み込んでいます…</p></div></div>';
  shadow.appendChild(root);

  root.querySelector(".rav-close").addEventListener("click", closeOverlay);

  function closeOverlay() {
    host.remove();
    document.documentElement.classList.remove("rav-no-scroll");
  }

  // ---------- text utilities (self-contained, no external deps) ----------
  var ABBREVIATIONS = {
    mr: 1, mrs: 1, ms: 1, dr: 1, prof: 1, sr: 1, jr: 1, st: 1, vs: 1, etc: 1,
    "e.g": 1, "i.e": 1, "u.s": 1, "u.k": 1, approx: 1, no: 1, fig: 1, vol: 1,
  };

  function cleanRedditMarkdown(text) {
    return text
      .replace(/\r\n/g, "\n")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/^>\s?/gm, "")
      .replace(/^#{1,6}\s*/gm, "")
      .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      .replace(/(\*|_)(.*?)\1/g, "$2")
      .replace(/~~(.*?)~~/g, "$1")
      .replace(/&amp;/g, "&")
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .trim();
  }

  function splitParagraphIntoSentences(text) {
    var rough = text.match(/[^.!?]+(?:[.!?]+(?:["')\]]*)|$)/g) || [text];
    var sentences = [];
    var buffer = "";

    for (var i = 0; i < rough.length; i++) {
      var piece = rough[i];
      buffer += piece;
      var trimmed = buffer.trim();
      if (!trimmed) {
        buffer = "";
        continue;
      }

      var words = trimmed.split(/\s+/);
      var lastWordRaw = words[words.length - 1];
      var lastWord = lastWordRaw.replace(/[.!?"')\]]+$/, "").toLowerCase();
      var endsWithAbbrev = !!ABBREVIATIONS[lastWord];
      var endsWithInitial = /^[A-Za-z]\.$/.test(lastWordRaw);

      if ((endsWithAbbrev || endsWithInitial) && i !== rough.length - 1) {
        continue;
      }

      sentences.push(trimmed.replace(/\s+/g, " "));
      buffer = "";
    }

    if (buffer.trim()) sentences.push(buffer.trim().replace(/\s+/g, " "));
    return sentences.filter(function (s) {
      return s.length > 0;
    });
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function googleTranslate(text) {
    var url =
      "https://translate.googleapis.com/translate_a/single" +
      "?client=gtx&sl=en&tl=ja&dt=t&q=" +
      encodeURIComponent(text);
    var res = await fetch(url);
    if (!res.ok) throw new Error("translate-http-" + res.status);
    var data = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error("translate-bad-response");
    }
    return data[0]
      .map(function (chunk) {
        return chunk[0];
      })
      .join("");
  }

  // ---------- fetch + extract ----------
  fetchAndRender();

  async function fetchAndRender() {
    var body = root.querySelector(".rav-body .rav-inner");
    var data;
    try {
      var res = await fetch(jsonUrl, { credentials: "same-origin" });
      if (!res.ok) throw new Error("http-" + res.status);
      data = await res.json();
    } catch (e) {
      body.innerHTML =
        '<p class="rav-error">投稿データの取得に失敗しました。Redditのセキュリティ設定により' +
        "この機能がブロックされている可能性があります。お手数ですが手動貼り付けツールをご利用ください。</p>";
      return;
    }

    var postData =
      data && data[0] && data[0].data && data[0].data.children && data[0].data.children[0]
        ? data[0].data.children[0].data
        : null;

    if (!postData) {
      body.innerHTML = '<p class="rav-error">投稿データを解析できませんでした。</p>';
      return;
    }

    root.querySelector(".rav-title").textContent = postData.title || "対訳表示";

    var sentences = [];
    var groupCounter = 0;

    function pushGroup(text, kind, depth) {
      var singleLine = String(text || "").replace(/\s+/g, " ").trim();
      if (!singleLine) return;
      var gid = groupCounter++;
      var parts = splitParagraphIntoSentences(singleLine);
      for (var i = 0; i < parts.length; i++) {
        if (sentences.length >= MAX_SENTENCES) return;
        sentences.push({ text: parts[i], groupId: gid, kind: kind, depth: depth || 0, ja: null, span: null });
      }
    }

    pushGroup(postData.title || "", "title", 0);

    if (postData.selftext) {
      var cleanedSelf = cleanRedditMarkdown(postData.selftext);
      var paras = cleanedSelf.split(/\n{2,}/);
      for (var p = 0; p < paras.length; p++) {
        pushGroup(paras[p], "body", 0);
      }
    }

    var commentCount = 0;
    var truncated = false;

    function walkComments(children, depth) {
      if (!children) return;
      for (var i = 0; i < children.length; i++) {
        if (commentCount >= MAX_COMMENTS || sentences.length >= MAX_SENTENCES) {
          truncated = true;
          return;
        }
        var child = children[i];
        if (!child) continue;
        if (child.kind === "more") {
          if (child.data && child.data.count) truncated = true;
          continue;
        }
        if (child.kind !== "t1") continue;
        var c = child.data;
        if (c.body && c.body !== "[deleted]" && c.body !== "[removed]") {
          pushGroup(cleanRedditMarkdown(c.body), "comment", Math.min(depth, 4));
          commentCount++;
        }
        if (c.replies && c.replies.data && c.replies.data.children) {
          walkComments(c.replies.data.children, depth + 1);
        }
      }
    }

    if (data[1] && data[1].data && data[1].data.children) {
      walkComments(data[1].data.children, 0);
    }

    renderSentences(body, sentences, truncated);
    await translateAll(sentences);
  }

  function renderSentences(body, sentences, truncated) {
    body.innerHTML = "";
    var currentGroup = null;
    var currentEl = null;

    for (var i = 0; i < sentences.length; i++) {
      var item = sentences[i];
      if (item.groupId !== currentGroup) {
        currentGroup = item.groupId;
        var tag = item.kind === "title" ? "h1" : "p";
        currentEl = document.createElement(tag);
        currentEl.className =
          item.kind === "title" ? "rav-title-block" : item.kind === "comment" ? "rav-comment-p" : "rav-body-p";
        if (item.kind === "comment") {
          currentEl.style.marginLeft = item.depth * 16 + "px";
        }
        body.appendChild(currentEl);
      }

      var enSpan = document.createElement("span");
      enSpan.className = "rav-en";
      enSpan.textContent = item.text + " ";
      currentEl.appendChild(enSpan);

      var jaSpan = document.createElement("span");
      jaSpan.className = "rav-ja rav-pending";
      jaSpan.textContent = "… ";
      currentEl.appendChild(jaSpan);

      item.span = jaSpan;
    }

    if (truncated) {
      var note = document.createElement("p");
      note.className = "rav-note";
      note.textContent = "※ コメント量が多いため、一部のみ表示しています。";
      body.appendChild(note);
    }

    if (sentences.length === 0) {
      body.innerHTML = '<p class="rav-error">表示できるテキストが見つかりませんでした。</p>';
    }
  }

  async function translateAll(sentences) {
    if (sentences.length === 0) return;
    var progressFill = root.querySelector(".rav-progress-fill");
    var progressBar = root.querySelector(".rav-progress");
    var cursor = 0;
    var done = 0;

    async function worker() {
      while (cursor < sentences.length) {
        var item = sentences[cursor++];
        await translateOne(item);
        done++;
        if (host.isConnected) {
          progressFill.style.width = Math.round((done / sentences.length) * 100) + "%";
        }
      }
    }

    async function translateOne(item, attempt) {
      attempt = attempt || 0;
      try {
        var translated = await googleTranslate(item.text);
        if (!host.isConnected) return;
        item.ja = translated;
        item.span.textContent = translated + " ";
        item.span.classList.remove("rav-pending");
      } catch (e) {
        if (attempt < 2) {
          await sleep(400 * (attempt + 1));
          return translateOne(item, attempt + 1);
        }
        if (host.isConnected) {
          item.span.textContent = "(翻訳失敗) ";
          item.span.classList.remove("rav-pending");
          item.span.classList.add("rav-error-inline");
        }
      }
    }

    var workerCount = Math.min(TRANSLATE_CONCURRENCY, sentences.length);
    var workers = [];
    for (var w = 0; w < workerCount; w++) workers.push(worker());
    await Promise.all(workers);

    if (host.isConnected) {
      progressBar.style.opacity = "0";
    }
  }
})();
