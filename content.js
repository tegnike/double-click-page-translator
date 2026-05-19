(() => {
  "use strict";

  const MAX_TEXT_LENGTH = 4500;
  const MAX_PAGE_NODES = 500;
  const MAX_PAGE_CHARACTERS = 60000;
  const MAX_BATCH_CHARACTERS = 3800;
  const TRANSLATION_CONCURRENCY = 4;
  const BATCH_SEPARATOR = "\n\n<<<DRC_TRANSLATE_SPLIT_TOKEN_DO_NOT_TRANSLATE>>>\n\n";
  const TARGET_LANGUAGE = "ja";

  let activeTranslation = null;
  let cachedNativeTranslator = null;
  let cachedNativeSourceLanguage = null;
  let toastTimer = null;

  document.addEventListener(
    "dblclick",
    (event) => {
      if (event.button !== 0 || isBlockedTriggerTarget(event.target)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      window.getSelection()?.removeAllRanges();

      if (activeTranslation) {
        activeTranslation.restore();
        activeTranslation = null;
        showToast("元に戻しました");
        return;
      }

      void translatePage();
    },
    true
  );

  async function translatePage() {
    const textNodes = collectPageTextNodes();
    if (textNodes.length === 0) {
      showToast("翻訳できるテキストが見つかりません");
      return;
    }

    const records = textNodes.map((node) => createTextRecord(node));
    const originals = records.map((record) => record.original);
    const abortController = new AbortController();

    activeTranslation = {
      restore: () => restoreTextNodes(textNodes, originals, abortController)
    };

    document.documentElement.classList.add("drc-translator-loading");
    showToast(`${textNodes.length}箇所を翻訳中...`);

    try {
      const nativeTranslator = await getNativeTranslator(records, abortController.signal);
      const batches = createTranslationBatches(records);
      const concurrency = nativeTranslator ? 1 : TRANSLATION_CONCURRENCY;
      let translatedCount = 0;
      showToast(
        nativeTranslator
          ? `Chrome内蔵翻訳で${textNodes.length}箇所を翻訳中...`
          : `${batches.length}件のまとめ翻訳で処理中...`
      );

      await runWithConcurrency(batches, concurrency, async (batch) => {
        if (abortController.signal.aborted) {
          return;
        }

        const translatedBodies = await translateBatch(batch, nativeTranslator, abortController.signal);
        batch.forEach((record, index) => {
          if (abortController.signal.aborted || !record.node.isConnected) {
            return;
          }

          record.node.nodeValue = `${record.leadingWhitespace}${translatedBodies[index]}${record.trailingWhitespace}`;
        });

        translatedCount += batch.length;

        if (translatedCount % 50 === 0 || translatedCount >= textNodes.length) {
          showToast(`${translatedCount}/${textNodes.length}箇所を翻訳中...`);
        }
      });

      if (abortController.signal.aborted) {
        return;
      }

      document.documentElement.classList.remove("drc-translator-loading");
      document.documentElement.classList.add("drc-translator-active");

      activeTranslation = {
        restore: () => restoreTextNodes(textNodes, originals, abortController)
      };

      showToast("ページ全体を日本語に翻訳しました");
    } catch (error) {
      if (!abortController.signal.aborted) {
        restoreTextNodes(textNodes, originals, abortController);
        activeTranslation = null;
        showToast("翻訳に失敗しました");
        console.error("[Double Click Page Translator]", error);
      }
    }
  }

  function restoreTextNodes(textNodes, originals, abortController) {
    abortController.abort();
    textNodes.forEach((node, index) => {
      if (node.isConnected) {
        node.nodeValue = originals[index];
      }
    });
    document.documentElement.classList.remove("drc-translator-active", "drc-translator-loading");
  }

  function createTextRecord(node) {
    const original = node.nodeValue || "";

    return {
      node,
      original,
      leadingWhitespace: original.match(/^\s*/)?.[0] || "",
      body: original.trim(),
      trailingWhitespace: original.match(/\s*$/)?.[0] || ""
    };
  }

  function collectPageTextNodes() {
    const root = document.body;
    if (!root) {
      return [];
    }

    const nodes = [];
    let totalCharacters = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (nodes.length >= MAX_PAGE_NODES || totalCharacters >= MAX_PAGE_CHARACTERS) {
          return NodeFilter.FILTER_REJECT;
        }

        const text = node.nodeValue || "";
        const trimmed = text.trim();
        if (trimmed.length < 2 || text.length > MAX_TEXT_LENGTH) {
          return NodeFilter.FILTER_REJECT;
        }

        const parent = node.parentElement;
        if (!parent || shouldSkipTextParent(parent) || !isVisible(parent)) {
          return NodeFilter.FILTER_REJECT;
        }

        totalCharacters += text.length;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    while (walker.nextNode()) {
      nodes.push(walker.currentNode);
    }

    return nodes;
  }

  function shouldSkipTextParent(element) {
    return Boolean(
      element.closest(
        [
          "#drc-translator-toast",
          "script",
          "style",
          "noscript",
          "svg",
          "canvas",
          "video",
          "audio",
          "code",
          "pre",
          "[aria-hidden='true']"
        ].join(",")
      )
    );
  }

  function isVisible(element) {
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }

    return element.getClientRects().length > 0;
  }

  function isBlockedTriggerTarget(target) {
    const element = target instanceof Element ? target : target?.parentElement;
    if (!element) {
      return true;
    }

    return Boolean(
      element.closest(
        [
          "a",
          "button",
          "input",
          "textarea",
          "select",
          "option",
          "summary",
          "label",
          "[contenteditable='']",
          "[contenteditable='true']",
          "[role='button']",
          "[role='link']",
          "[role='menuitem']",
          "[onclick]"
        ].join(",")
      )
    ) || hasPointerCursor(element);
  }

  function hasPointerCursor(element) {
    let current = element;
    while (current && current !== document.body && current !== document.documentElement) {
      if (window.getComputedStyle(current).cursor === "pointer") {
        return true;
      }
      current = current.parentElement;
    }

    return false;
  }

  async function runWithConcurrency(items, limit, worker) {
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        await worker(items[index], index);
      }
    });

    await Promise.all(workers);
  }

  function createTranslationBatches(records) {
    const batches = [];
    let currentBatch = [];
    let currentLength = 0;

    for (const record of records) {
      if (!record.body) {
        continue;
      }

      const separatorLength = currentBatch.length > 0 ? BATCH_SEPARATOR.length : 0;
      const nextLength = currentLength + separatorLength + record.body.length;
      if (currentBatch.length > 0 && nextLength > MAX_BATCH_CHARACTERS) {
        batches.push(currentBatch);
        currentBatch = [];
        currentLength = 0;
      }

      currentBatch.push(record);
      currentLength += (currentBatch.length > 1 ? BATCH_SEPARATOR.length : 0) + record.body.length;
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    return batches;
  }

  async function translateBatch(batch, nativeTranslator, signal) {
    const joinedText = batch.map((record) => record.body).join(BATCH_SEPARATOR);
    const translatedText = nativeTranslator
      ? await translateWithNativeTranslator(nativeTranslator, joinedText, signal)
      : await translateWithCloudEndpoint(joinedText, signal);

    const parts = translatedText.split(BATCH_SEPARATOR);
    if (parts.length === batch.length) {
      return parts;
    }

    // Some translators may rewrite the separator. Fall back only for that batch.
    return Promise.all(
      batch.map((record) =>
        nativeTranslator
          ? translateWithNativeTranslator(nativeTranslator, record.body, signal)
          : translateWithCloudEndpoint(record.body, signal)
      )
    );
  }

  async function getNativeTranslator(records, signal) {
    if (!("Translator" in self)) {
      return null;
    }

    const sourceLanguage = await detectSourceLanguage(records, signal);
    if (!sourceLanguage || sourceLanguage === TARGET_LANGUAGE) {
      return null;
    }

    if (cachedNativeTranslator && cachedNativeSourceLanguage === sourceLanguage) {
      return cachedNativeTranslator;
    }

    try {
      const availability = await self.Translator.availability({
        sourceLanguage,
        targetLanguage: TARGET_LANGUAGE
      });

      if (availability === "unavailable") {
        return null;
      }

      cachedNativeSourceLanguage = sourceLanguage;
      cachedNativeTranslator = await self.Translator.create({
        sourceLanguage,
        targetLanguage: TARGET_LANGUAGE,
        monitor(monitor) {
          monitor.addEventListener("downloadprogress", (event) => {
            const percent = Math.round(event.loaded * 100);
            showToast(`Chrome翻訳モデルを準備中... ${percent}%`);
          });
        }
      });

      return cachedNativeTranslator;
    } catch (error) {
      console.info("[Double Click Page Translator] Chrome Translator API is unavailable.", error);
      return null;
    }
  }

  async function detectSourceLanguage(records, signal) {
    const declaredLanguage = normalizeLanguageCode(document.documentElement.lang);
    if (declaredLanguage && declaredLanguage !== TARGET_LANGUAGE) {
      return declaredLanguage;
    }

    if (!("LanguageDetector" in self)) {
      return null;
    }

    const sampleText = records
      .map((record) => record.body)
      .join(" ")
      .slice(0, 1200);

    if (sampleText.length < 20) {
      return null;
    }

    try {
      const detector = await self.LanguageDetector.create();
      if (signal.aborted) {
        return null;
      }

      const results = await detector.detect(sampleText);
      const best = results?.[0];
      if (!best || best.confidence < 0.45) {
        return null;
      }

      return normalizeLanguageCode(best.detectedLanguage);
    } catch (error) {
      console.info("[Double Click Page Translator] Language Detector API is unavailable.", error);
      return null;
    }
  }

  function normalizeLanguageCode(language) {
    if (!language) {
      return null;
    }

    const normalized = language.trim().toLowerCase();
    if (!normalized) {
      return null;
    }

    if (normalized.startsWith("zh-hant") || normalized === "zh-tw" || normalized === "zh-hk") {
      return "zh-Hant";
    }

    const baseLanguage = normalized.split("-")[0];
    if (baseLanguage === "iw") {
      return "iw";
    }

    return baseLanguage;
  }

  async function translateWithNativeTranslator(translator, text, signal) {
    if (signal.aborted) {
      throw new DOMException("Translation was aborted.", "AbortError");
    }

    const translatedText = await translator.translate(text);
    if (signal.aborted) {
      throw new DOMException("Translation was aborted.", "AbortError");
    }

    return translatedText;
  }

  async function translateWithCloudEndpoint(text, signal) {
    if (!text.trim()) {
      return text;
    }

    if (text.length > MAX_TEXT_LENGTH) {
      throw new Error("Text is too long to translate safely.");
    }

    const leadingWhitespace = text.match(/^\s*/)?.[0] || "";
    const trailingWhitespace = text.match(/\s*$/)?.[0] || "";
    const body = text.trim();

    const url = new URL("https://translate.googleapis.com/translate_a/single");
    url.searchParams.set("client", "gtx");
    url.searchParams.set("sl", "auto");
    url.searchParams.set("tl", TARGET_LANGUAGE);
    url.searchParams.set("dt", "t");
    url.searchParams.set("q", body);

    const response = await fetch(url, { signal });
    if (!response.ok) {
      throw new Error(`Translation request failed: ${response.status}`);
    }

    const payload = await response.json();
    const translated = Array.isArray(payload?.[0])
      ? payload[0].map((part) => part?.[0] || "").join("")
      : "";

    if (!translated) {
      throw new Error("Translation response was empty.");
    }

    return `${leadingWhitespace}${translated}${trailingWhitespace}`;
  }

  function showToast(message) {
    let toast = document.getElementById("drc-translator-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "drc-translator-toast";
      document.documentElement.appendChild(toast);
    }

    toast.textContent = message;
    toast.classList.add("drc-translator-toast-visible");

    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toast.classList.remove("drc-translator-toast-visible");
    }, 1800);
  }
})();
