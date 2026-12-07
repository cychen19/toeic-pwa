/**
 * TOEIC Offline PWA Main Application Controller
 * - Single global Audio element for iOS Safari unlock & anti-overlap
 * - SpeechSynthesis fallback mapped to US/UK/AU/CA
 * - Simplified SM-2 SRS Flashcards (with 5-min in-session requeue)
 * - Part 5 Cloze Quiz with wrong-word prioritization & auto-read
 * - Batch Cache Storage pre-downloader (5 concurrent fetches)
 */
(function () {
  'use strict';

  const CACHE_NAME = 'toeic-pwa-v1';
  const AUDIO_CONCURRENCY = 5;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const FIVE_MIN_MS = 5 * 60 * 1000;

  const ACCENT_LANG_MAP = {
    US: 'en-US',
    UK: 'en-GB',
    AU: 'en-AU',
    CA: 'en-CA'
  };

  // Single global Audio player for iOS Safari gesture unlock & zero overlap
  const audioPlayer = new Audio();
  audioPlayer.preload = 'auto';
  audioPlayer.playsInline = true;
  let audioPlayToken = 0;

  // App state
  const state = {
    vocab: [],
    vocabMap: {},
    progressMap: {},
    theme: 'dark',
    blindMode: false,
    isDownloadingAudio: false,
    cachedAudioCount: 0,
    totalAudioCount: 0,
    persistStatus: { supported: false, persisted: false },

    // Flashcard session
    fcQueue: [],
    fcRequeue: [], // [{ item, reappearAt }]
    fcCurrent: null,
    fcFlipped: false,
    fcCompletedCount: 0,
    fcTotalInitial: 0,
    fcCountdownTimer: null,

    // Part 5 quiz session
    p5Mode: 'priority', // 'priority' | 'random'
    p5Questions: [],
    p5Index: 0,
    p5Correct: 0,
    p5Answered: false,
    p5MissedItems: [],

    // Vocab overview
    vocabCategory: '全部',
    vocabQuery: '',
    modalItem: null
  };

  const $ = (id) => document.getElementById(id);

  // =========================================================================
  // Audio Engine (iOS Safari Safe + Anti-Overlap + SpeechSynthesis Fallback)
  // =========================================================================

  function stopAllAudio() {
    audioPlayToken += 1;
    try {
      audioPlayer.pause();
      audioPlayer.currentTime = 0;
    } catch (_) {
      // Ignore if not loaded
    }
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {
        // Ignore
      }
    }
  }

  function speakFallback(text, accent) {
    if (!('speechSynthesis' in window) || !text) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = ACCENT_LANG_MAP[accent] || 'en-US';
      utter.rate = 0.95;
      window.speechSynthesis.speak(utter);
    } catch (_) {
      // Speech synthesis unavailable
    }
  }

  /**
   * Must be called synchronously inside a user click event handler for iOS Safari.
   */
  function playAudio(filePath, fallbackText, accent) {
    stopAllAudio();
    const token = audioPlayToken;

    if (!filePath) {
      speakFallback(fallbackText, accent);
      return;
    }

    let fallbackTriggered = false;
    const triggerFallback = () => {
      if (fallbackTriggered || token !== audioPlayToken) return;
      fallbackTriggered = true;
      speakFallback(fallbackText, accent);
    };

    audioPlayer.onerror = triggerFallback;
    audioPlayer.src = filePath;

    try {
      const playPromise = audioPlayer.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          triggerFallback();
        });
      }
    } catch (_) {
      triggerFallback();
    }
  }

  // =========================================================================
  // Toast & Utilities
  // =========================================================================

  let toastTimer = null;
  function showToast(msg, duration = 2400) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, duration);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function shuffleArray(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function resolveUrl(relPath) {
    return new URL(relPath, window.location.href).href;
  }

  function getProgressFor(id) {
    return state.progressMap[id] || ToeicDB.createDefaultProgress(id);
  }

  function isMastered(rec) {
    return rec && rec.repetitions >= 2 && rec.interval >= 6;
  }

  function isDueToday(rec, now = Date.now()) {
    if (!rec || rec.status === 'new' || !rec.lastReviewedAt) return true;
    return rec.dueAt <= now;
  }

  function formatRemainingTime(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  // =========================================================================
  // Simplified SM-2 SRS Engine
  // =========================================================================

  function computeEasyInterval(rec) {
    if (rec.repetitions === 0) return 1;
    if (rec.repetitions === 1) return 6;
    return Math.max(rec.interval + 1, Math.round(rec.interval * rec.easeFactor));
  }

  function applySm2Rating(rec, rating) {
    const now = Date.now();
    const next = { ...rec, lastReviewedAt: now };

    if (rating === 'again') {
      next.repetitions = 0;
      next.interval = 0;
      next.wrongCount = (next.wrongCount || 0) + 1;
      next.dueAt = now + FIVE_MIN_MS;
      next.status = 'learning';
    } else if (rating === 'hard') {
      next.interval = 1;
      next.repetitions = Math.max(1, next.repetitions || 0);
      next.easeFactor = Math.max(1.3, Number((next.easeFactor - 0.15).toFixed(2)));
      next.dueAt = now + DAY_MS;
      next.status = 'review';
    } else {
      // 'easy' (秒答)
      const nextDays = computeEasyInterval(rec);
      next.interval = nextDays;
      next.repetitions = (rec.repetitions || 0) + 1;
      next.easeFactor = Math.min(3.0, Number((rec.easeFactor + 0.1).toFixed(2)));
      next.dueAt = now + nextDays * DAY_MS;
      next.status = isMastered(next) ? 'mastered' : 'review';
    }

    return next;
  }

  // =========================================================================
  // Theme & View Navigation
  // =========================================================================

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    const metaTheme = $('theme-color-meta');
    if (metaTheme) {
      metaTheme.setAttribute('content', state.theme === 'light' ? '#f1f5f9' : '#0b1120');
    }
    $('home-theme-icon').textContent = state.theme === 'dark' ? '☀️' : '🌙';
    $('btn-settings-theme').textContent = state.theme === 'dark' ? '切換淺色' : '切換深色';
  }

  async function toggleTheme() {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await ToeicDB.setMeta('theme', next);
  }

  function showView(viewName) {
    stopAllAudio();
    clearInterval(state.fcCountdownTimer);
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('view-active'));
    const target = $(`view-${viewName}`);
    if (target) target.classList.add('view-active');

    if (viewName === 'home') {
      renderHome();
    } else if (viewName === 'vocab') {
      renderVocabList();
    } else if (viewName === 'settings') {
      renderSettings();
    }
  }

  // =========================================================================
  // Offline Audio Cache Manager (Batches of 5 Concurrent Fetches)
  // =========================================================================

  function getAllAudioUrls() {
    const urls = [];
    for (const item of state.vocab) {
      if (item.audio && item.audio.word_file) urls.push(item.audio.word_file);
      if (item.audio && item.audio.example_file) urls.push(item.audio.example_file);
    }
    return urls;
  }

  async function checkAudioCacheStatus() {
    const urls = getAllAudioUrls();
    state.totalAudioCount = urls.length;

    if (!('caches' in window)) {
      state.cachedAudioCount = 0;
      updateCacheUI();
      return;
    }

    try {
      const cache = await caches.open(CACHE_NAME);
      let cachedCount = 0;
      for (const rel of urls) {
        const absUrl = resolveUrl(rel);
        const match = await cache.match(absUrl, { ignoreVary: true });
        if (match) cachedCount += 1;
      }
      state.cachedAudioCount = cachedCount;
    } catch (_) {
      state.cachedAudioCount = 0;
    }
    updateCacheUI();
  }

  function updateCacheUI() {
    const { cachedAudioCount, totalAudioCount, isDownloadingAudio } = state;
    const pct = totalAudioCount > 0 ? Math.round((cachedAudioCount / totalAudioCount) * 100) : 0;

    const statusText =
      cachedAudioCount >= totalAudioCount && totalAudioCount > 0
        ? `已快取 ${cachedAudioCount} / ${totalAudioCount}（100% 離線可用）`
        : `已快取 ${cachedAudioCount} / ${totalAudioCount} 個音檔`;

    $('home-cache-status').textContent = statusText;
    $('settings-cache-status').textContent = statusText;
    $('settings-cache-bar').style.width = `${pct}%`;
    $('home-cache-progress-bar').style.width = `${pct}%`;

    const homeBtn = $('btn-home-download-audio');
    const settingsBtn = $('btn-download-all-audio');

    if (isDownloadingAudio) {
      homeBtn.textContent = `${pct}%`;
      homeBtn.disabled = true;
      settingsBtn.textContent = `下載快取中 (${cachedAudioCount}/${totalAudioCount})...`;
      settingsBtn.disabled = true;
      $('home-cache-progress-wrap').classList.remove('hidden');
    } else if (cachedAudioCount >= totalAudioCount && totalAudioCount > 0) {
      homeBtn.textContent = '已全部快取 ✓';
      homeBtn.disabled = false;
      settingsBtn.textContent = '全部音檔已離線就緒 ✓（點此驗證補齊）';
      settingsBtn.disabled = false;
      $('home-cache-progress-wrap').classList.add('hidden');
    } else {
      homeBtn.textContent = '一鍵快取';
      homeBtn.disabled = false;
      settingsBtn.textContent = `一鍵下載全部離線音檔（尚缺 ${totalAudioCount - cachedAudioCount} 個）`;
      settingsBtn.disabled = false;
      $('home-cache-progress-wrap').classList.add('hidden');
    }
  }

  async function downloadAllAudioOffline() {
    if (state.isDownloadingAudio) return;
    if (!('caches' in window)) {
      showToast('此瀏覽器不支援 Cache Storage');
      return;
    }

    const urls = getAllAudioUrls();
    state.isDownloadingAudio = true;
    updateCacheUI();

    let failedCount = 0;
    try {
      const cache = await caches.open(CACHE_NAME);
      const missing = [];
      let alreadyCached = 0;

      for (const rel of urls) {
        const absUrl = resolveUrl(rel);
        const existing = await cache.match(absUrl, { ignoreVary: true });
        if (existing) {
          alreadyCached += 1;
        } else {
          missing.push({ rel, absUrl });
        }
      }

      state.cachedAudioCount = alreadyCached;
      updateCacheUI();

      // Batch download: 5 concurrent fetches at a time
      for (let i = 0; i < missing.length; i += AUDIO_CONCURRENCY) {
        const batch = missing.slice(i, i + AUDIO_CONCURRENCY);
        await Promise.all(
          batch.map(async ({ absUrl }) => {
            try {
              const res = await fetch(absUrl);
              if (res && res.ok && res.status === 200) {
                await cache.put(absUrl, res.clone());
                state.cachedAudioCount += 1;
              } else {
                failedCount += 1;
              }
            } catch (_) {
              failedCount += 1;
            } finally {
              updateCacheUI();
            }
          })
        );
      }

      if (failedCount === 0) {
        showToast(`全部 ${state.totalAudioCount} 個離線音檔已快取完成！`);
      } else {
        showToast(`已完成 ${state.cachedAudioCount}/${state.totalAudioCount}，另有 ${failedCount} 個失敗（請確認連線）`, 3200);
      }
    } finally {
      state.isDownloadingAudio = false;
      updateCacheUI();
    }
  }

  // =========================================================================
  // Home Dashboard
  // =========================================================================

  function renderHome() {
    const now = Date.now();
    let dueCount = 0;
    let masteredCount = 0;

    for (const item of state.vocab) {
      const rec = getProgressFor(item.id);
      if (isDueToday(rec, now)) dueCount += 1;
      if (isMastered(rec)) masteredCount += 1;
    }

    const total = state.vocab.length;
    $('stat-due-count').textContent = String(dueCount);
    $('stat-mastered-count').textContent = String(masteredCount);
    $('stat-total-count').textContent = String(total);
    $('stat-mastered-bar').style.width = total > 0 ? `${Math.round((masteredCount / total) * 100)}%` : '0%';
    $('home-flashcard-badge').textContent = String(dueCount);

    updateNetworkStatus();
    updateCacheUI();
  }

  function updateNetworkStatus() {
    const online = navigator.onLine;
    const swReady = Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);
    if (!online) {
      $('network-status-text').textContent = '目前離線模式・本地運行中';
    } else if (swReady) {
      $('network-status-text').textContent = '離線核心已啟用・支援飛航模式';
    } else {
      $('network-status-text').textContent = '連線中・核心靜態資源載入完成';
    }
  }

  // =========================================================================
  // Flashcard SRS Mode
  // =========================================================================

  function startFlashcardSession(forceAll = false) {
    const now = Date.now();
    let items;

    if (forceAll) {
      // Practice non-mastered words first, or all words if all mastered
      const nonMastered = state.vocab.filter((it) => !isMastered(getProgressFor(it.id)));
      items = shuffleArray(nonMastered.length > 0 ? nonMastered : state.vocab);
    } else {
      // Prioritize overdue / wrong cards, then new cards
      const due = state.vocab.filter((it) => isDueToday(getProgressFor(it.id), now));
      due.sort((a, b) => {
        const ra = getProgressFor(a.id);
        const rb = getProgressFor(b.id);
        // Previously wrong & learning cards come first
        if ((rb.wrongCount || 0) !== (ra.wrongCount || 0)) {
          return (rb.wrongCount || 0) - (ra.wrongCount || 0);
        }
        return (ra.dueAt || 0) - (rb.dueAt || 0);
      });
      items = due;
    }

    state.fcQueue = items;
    state.fcRequeue = [];
    state.fcCurrent = null;
    state.fcFlipped = false;
    state.fcCompletedCount = 0;
    state.fcTotalInitial = items.length;

    updateBlindToggleUI();
    showView('flashcard');
    advanceFlashcard();
  }

  function updateBlindToggleUI() {
    const btn = $('btn-blind-toggle');
    btn.setAttribute('aria-pressed', String(state.blindMode));
    btn.textContent = state.blindMode ? '盲聽：開' : '盲聽：關';
  }

  function pullReadyRequeueCards() {
    const now = Date.now();
    const ready = [];
    const stillWaiting = [];

    for (const entry of state.fcRequeue) {
      if (entry.reappearAt <= now) {
        ready.push(entry.item);
      } else {
        stillWaiting.push(entry);
      }
    }
    state.fcRequeue = stillWaiting;
    if (ready.length > 0) {
      state.fcQueue.unshift(...ready);
    }
  }

  function advanceFlashcard() {
    clearInterval(state.fcCountdownTimer);
    pullReadyRequeueCards();

    if (state.fcQueue.length > 0) {
      state.fcCurrent = state.fcQueue.shift();
      state.fcFlipped = false;
      renderFlashcardCurrent();
      return;
    }

    state.fcCurrent = null;
    renderFlashcardEmptyOrWaiting();
  }

  function renderFlashcardCurrent() {
    const item = state.fcCurrent;
    if (!item) return;

    $('flashcard-card').classList.remove('hidden');
    $('fc-dock').classList.remove('hidden');
    $('fc-empty-state').classList.add('hidden');

    const remaining = state.fcQueue.length + 1 + state.fcRequeue.length;
    $('fc-progress-text').textContent = `已完成 ${state.fcCompletedCount}・剩餘 ${remaining}`;
    $('fc-requeue-badge').textContent =
      state.fcRequeue.length > 0 ? `${state.fcRequeue.length} 字待 5 分鐘後重出` : '';

    $('fc-category').textContent = item.category;
    const accentEl = $('fc-accent');
    accentEl.textContent = item.audio.accent;
    accentEl.className = `accent-badge accent-${item.audio.accent}`;

    // Front content
    $('fc-word').textContent = item.word;
    $('fc-pos').textContent = item.pos;
    $('fc-phonetic').textContent = item.phonetic;

    if (state.blindMode) {
      $('fc-front-normal').classList.add('hidden');
      $('fc-front-blind').classList.remove('hidden');
    } else {
      $('fc-front-normal').classList.remove('hidden');
      $('fc-front-blind').classList.add('hidden');
    }

    // Back content
    $('fc-back-word').textContent = item.word;
    $('fc-back-pos').textContent = item.pos;
    $('fc-back-phonetic').textContent = item.phonetic;
    $('fc-meaning').textContent = item.meaning_zh;

    $('fc-collocations').innerHTML = item.collocations
      .map((c) => `<li><strong>${escapeHtml(c.en)}</strong> — ${escapeHtml(c.zh)}</li>`)
      .join('');

    $('fc-confusables').innerHTML = item.confusables
      .map((c) => `<li><strong>${escapeHtml(c.word)}</strong>：${escapeHtml(c.diff_zh)}</li>`)
      .join('');

    $('fc-example-en').textContent = item.example_en;
    $('fc-example-zh').textContent = item.example_zh;

    // Preview easy interval
    const rec = getProgressFor(item.id);
    const easyDays = computeEasyInterval(rec);
    $('fc-easy-interval').textContent = `${easyDays} 天後`;

    updateFlashcardFlipUI();
  }

  function updateFlashcardFlipUI() {
    if (state.fcFlipped) {
      $('fc-front').classList.add('hidden');
      $('fc-back').classList.remove('hidden');
      $('fc-flip-wrap').classList.add('hidden');
      $('fc-rating-wrap').classList.remove('hidden');
    } else {
      $('fc-front').classList.remove('hidden');
      $('fc-back').classList.add('hidden');
      $('fc-flip-wrap').classList.remove('hidden');
      $('fc-rating-wrap').classList.add('hidden');
    }
  }

  function flipFlashcard() {
    if (!state.fcCurrent) return;
    state.fcFlipped = !state.fcFlipped;
    updateFlashcardFlipUI();
  }

  async function rateCurrentFlashcard(rating) {
    if (!state.fcCurrent) return;
    const item = state.fcCurrent;
    const prevRec = getProgressFor(item.id);
    const updatedRec = applySm2Rating(prevRec, rating);

    state.progressMap[item.id] = updatedRec;
    await ToeicDB.saveProgress(updatedRec);

    if (rating === 'again') {
      state.fcRequeue.push({ item, reappearAt: Date.now() + FIVE_MIN_MS });
      showToast('已排入 5 分鐘後重出複習');
    } else {
      state.fcCompletedCount += 1;
    }

    stopAllAudio();
    advanceFlashcard();
  }

  function renderFlashcardEmptyOrWaiting() {
    $('flashcard-card').classList.add('hidden');
    $('fc-dock').classList.add('hidden');
    $('fc-empty-state').classList.remove('hidden');

    const actionsEl = $('fc-empty-actions');

    if (state.fcRequeue.length > 0) {
      state.fcRequeue.sort((a, b) => a.reappearAt - b.reappearAt);
      const nextEntry = state.fcRequeue[0];

      $('fc-progress-text').textContent = `尚有 ${state.fcRequeue.length} 字待重出`;
      $('fc-requeue-badge').textContent = '5 分鐘短期重測';
      $('fc-empty-icon').textContent = '⏳';
      $('fc-empty-title').textContent = `尚有 ${state.fcRequeue.length} 個「忘記」單字待重測`;

      const updateCountdown = () => {
        const diff = nextEntry.reappearAt - Date.now();
        if (diff <= 0) {
          clearInterval(state.fcCountdownTimer);
          advanceFlashcard();
          return;
        }
        $('fc-empty-desc').textContent = `將在 ${formatRemainingTime(diff)} 後自動重新出現，或點下方按鈕立即重測。`;
      };
      updateCountdown();
      state.fcCountdownTimer = setInterval(updateCountdown, 1000);

      actionsEl.innerHTML = `
        <button type="button" class="btn-primary-large" id="btn-fc-pull-now">立即重測忘記單字</button>
        <button type="button" class="btn-secondary-large" id="btn-fc-back-home">先回首頁</button>
      `;
      $('btn-fc-pull-now').addEventListener('click', () => {
        clearInterval(state.fcCountdownTimer);
        for (const entry of state.fcRequeue) {
          state.fcQueue.push(entry.item);
        }
        state.fcRequeue = [];
        advanceFlashcard();
      });
      $('btn-fc-back-home').addEventListener('click', () => showView('home'));
      return;
    }

    $('fc-progress-text').textContent = '全部完成';
    $('fc-requeue-badge').textContent = '';
    $('fc-empty-icon').textContent = '🎉';
    $('fc-empty-title').textContent =
      state.fcTotalInitial === 0 ? '今日暫無到期單字！' : `本輪已完成 ${state.fcCompletedCount} 個單字！`;
    $('fc-empty-desc').textContent = '你可以繼續加強未熟練單字，或前往 Part 5 模擬測驗檢驗實戰力。';

    actionsEl.innerHTML = `
      <button type="button" class="btn-primary-large" id="btn-fc-practice-more">再練一輪（未熟練字優先）</button>
      <button type="button" class="btn-secondary-large" id="btn-fc-go-p5">挑戰 Part 5 克漏字測驗</button>
      <button type="button" class="btn-secondary-large" id="btn-fc-done-home">返回首頁儀表板</button>
    `;
    $('btn-fc-practice-more').addEventListener('click', () => startFlashcardSession(true));
    $('btn-fc-go-p5').addEventListener('click', () => startPart5Session());
    $('btn-fc-done-home').addEventListener('click', () => showView('home'));
  }

  // =========================================================================
  // Part 5 Cloze Quiz Mode
  // =========================================================================

  function startPart5Session() {
    const now = Date.now();
    let pool = state.vocab.slice();

    if (state.p5Mode === 'priority') {
      // Score each word: wrongCount weighted highest, then due today, with light jitter
      pool.sort((a, b) => {
        const ra = getProgressFor(a.id);
        const rb = getProgressFor(b.id);
        const scoreA = (ra.wrongCount || 0) * 10 + (isDueToday(ra, now) ? 4 : 0) + Math.random() * 2;
        const scoreB = (rb.wrongCount || 0) * 10 + (isDueToday(rb, now) ? 4 : 0) + Math.random() * 2;
        return scoreB - scoreA;
      });
      state.p5Questions = pool.slice(0, Math.min(10, pool.length));
    } else {
      state.p5Questions = shuffleArray(pool).slice(0, Math.min(10, pool.length));
    }

    state.p5Index = 0;
    state.p5Correct = 0;
    state.p5Answered = false;
    state.p5MissedItems = [];

    $('btn-p5-mode').textContent = state.p5Mode === 'priority' ? '錯題優先' : '隨機抽題';
    showView('part5');
    renderPart5Question();
  }

  function renderPart5Question() {
    const item = state.p5Questions[state.p5Index];
    if (!item) {
      renderPart5Summary();
      return;
    }

    state.p5Answered = false;
    $('p5-quiz-card').classList.remove('hidden');
    $('p5-dock').classList.remove('hidden');
    $('p5-summary').classList.add('hidden');
    $('p5-feedback').classList.add('hidden');
    $('p5-next-row').classList.add('hidden');

    $('p5-progress-text').textContent = `${state.p5Index + 1} / ${state.p5Questions.length}`;
    $('p5-score-text').textContent = `答對 ${state.p5Correct}`;
    $('p5-category').textContent = item.category;

    const accentEl = $('p5-accent');
    accentEl.textContent = item.audio.accent;
    accentEl.className = `accent-badge accent-${item.audio.accent}`;

    const rec = getProgressFor(item.id);
    const wrongPill = $('p5-wrong-pill');
    if ((rec.wrongCount || 0) > 0) {
      wrongPill.textContent = `曾錯 ${rec.wrongCount} 次`;
      wrongPill.classList.remove('hidden');
    } else {
      wrongPill.classList.add('hidden');
    }

    // Highlight blank
    const safeQ = escapeHtml(item.part5.question).replace(
      /_{3,}/g,
      '<span class="p5-blank" id="p5-blank-slot">_____</span>'
    );
    $('p5-question').innerHTML = safeQ;

    const letters = ['A', 'B', 'C', 'D'];
    const optionsContainer = $('p5-options');
    optionsContainer.innerHTML = '';

    item.part5.options.forEach((optText, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'p5-opt-btn';
      btn.dataset.idx = String(idx);
      btn.innerHTML = `<span class="p5-opt-letter">${letters[idx]}</span><span>${escapeHtml(optText)}</span>`;
      btn.addEventListener('click', () => handlePart5Answer(idx));
      optionsContainer.appendChild(btn);
    });
  }

  function handlePart5Answer(selectedIdx) {
    if (state.p5Answered) return;
    state.p5Answered = true;

    const item = state.p5Questions[state.p5Index];
    const correctIdx = item.part5.answer_index;
    const isCorrect = selectedIdx === correctIdx;

    // Synchronously play the correct example sentence inside user click gesture (iOS Safari safe!)
    playAudio(item.audio.example_file, item.example_en, item.audio.accent);

    // Fill blank visually
    const blankSlot = $('p5-blank-slot');
    if (blankSlot) {
      blankSlot.textContent = item.part5.options[correctIdx];
      blankSlot.classList.add('p5-blank-filled');
    }

    // Style options
    const buttons = $('p5-options').querySelectorAll('.p5-opt-btn');
    buttons.forEach((btn, idx) => {
      btn.disabled = true;
      if (idx === correctIdx) {
        btn.classList.add('opt-correct');
      } else if (idx === selectedIdx && !isCorrect) {
        btn.classList.add('opt-wrong');
      }
    });

    // Show explanation
    const statusEl = $('p5-feedback-status');
    if (isCorrect) {
      state.p5Correct += 1;
      statusEl.textContent = '✓ 答對了！自動朗讀完整商務例句';
      statusEl.className = 'p5-feedback-status is-correct';
    } else {
      statusEl.textContent = '✕ 答錯了・已自動排入今日待複習清單';
      statusEl.className = 'p5-feedback-status is-wrong';
      state.p5MissedItems.push(item);

      // Schedule into today's due review list & increment wrongCount
      const rec = getProgressFor(item.id);
      const updated = {
        ...rec,
        repetitions: 0,
        interval: 0,
        dueAt: Date.now(),
        wrongCount: (rec.wrongCount || 0) + 1,
        lastReviewedAt: Date.now(),
        status: 'learning'
      };
      state.progressMap[item.id] = updated;
      ToeicDB.saveProgress(updated);
    }

    $('p5-score-text').textContent = `答對 ${state.p5Correct}`;
    $('p5-explanation').textContent = item.part5.explanation;
    $('p5-translation').textContent = item.example_zh;
    $('p5-word-recap').innerHTML = `核心單字：<strong>${escapeHtml(item.word)}</strong> (${escapeHtml(item.pos)}) — ${escapeHtml(item.meaning_zh)}`;

    $('p5-feedback').classList.remove('hidden');
    $('p5-next-row').classList.remove('hidden');
    $('btn-p5-next').textContent =
      state.p5Index === state.p5Questions.length - 1 ? '查看成績摘要' : '下一題 →';
  }

  function renderPart5Summary() {
    stopAllAudio();
    $('p5-quiz-card').classList.add('hidden');
    $('p5-dock').classList.add('hidden');
    $('p5-summary').classList.remove('hidden');

    const total = state.p5Questions.length;
    const accuracy = total > 0 ? Math.round((state.p5Correct / total) * 100) : 0;

    $('p5-summary-title').textContent = `正確率 ${accuracy}%（${state.p5Correct} / ${total}）`;
    $('p5-summary-desc').textContent =
      state.p5MissedItems.length === 0
        ? '太棒了！本輪全對，多益商務語感非常穩固。'
        : `以下 ${state.p5MissedItems.length} 個答錯單字已自動加入今日閃卡待複習清單：`;

    const missedEl = $('p5-missed-list');
    missedEl.innerHTML = state.p5MissedItems
      .map(
        (it) => `
        <div class="missed-item">
          <div><strong>${escapeHtml(it.word)}</strong> <small>(${escapeHtml(it.pos)})</small></div>
          <span>${escapeHtml(it.meaning_zh)}</span>
        </div>`
      )
      .join('');
  }

  // =========================================================================
  // Category Vocabulary Overview + Detail Modal
  // =========================================================================

  function renderCategoryChips() {
    const categories = ['全部', '辦公室與會議', '人事與職場', '財務與採購', '差旅與設施', '業務與物流', '待加強'];
    const container = $('vocab-category-chips');
    container.innerHTML = '';

    for (const cat of categories) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `filter-chip${state.vocabCategory === cat ? ' active' : ''}`;
      btn.textContent = cat;
      btn.addEventListener('click', () => {
        state.vocabCategory = cat;
        renderCategoryChips();
        renderVocabList();
      });
      container.appendChild(btn);
    }
  }

  function getSrsLabel(rec) {
    if (isMastered(rec)) return { text: '已熟練', cls: 'srs-mastered' };
    if (rec.status === 'learning' || (rec.wrongCount || 0) > 0) return { text: '待加強', cls: 'srs-learning' };
    if (rec.status === 'review') return { text: '複習中', cls: 'srs-review' };
    return { text: '新字', cls: 'srs-new' };
  }

  function renderVocabList() {
    const query = state.vocabQuery.trim().toLowerCase();
    const filtered = state.vocab.filter((item) => {
      const rec = getProgressFor(item.id);
      if (state.vocabCategory === '待加強') {
        if (!((rec.wrongCount || 0) > 0 || rec.status === 'learning')) return false;
      } else if (state.vocabCategory !== '全部' && item.category !== state.vocabCategory) {
        return false;
      }

      if (query) {
        const hay = `${item.word} ${item.meaning_zh} ${item.category}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    $('vocab-count-sub').textContent = `顯示 ${filtered.length} / ${state.vocab.length} 字`;

    const listEl = $('vocab-list');
    listEl.innerHTML = '';

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-card"><p class="empty-desc">找不到符合條件的單字</p></div>';
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of filtered) {
      const rec = getProgressFor(item.id);
      const srs = getSrsLabel(rec);

      const row = document.createElement('div');
      row.className = 'vocab-item';
      row.innerHTML = `
        <div class="vocab-item-main">
          <div class="vocab-item-top">
            <span class="vocab-item-word">${escapeHtml(item.word)}</span>
            <span class="fc-pos">${escapeHtml(item.pos)}</span>
            <span class="accent-badge accent-${item.audio.accent}">${item.audio.accent}</span>
            <span class="srs-tag ${srs.cls}">${srs.text}</span>
          </div>
          <div class="vocab-item-meaning">${escapeHtml(item.meaning_zh)}</div>
        </div>
        <button type="button" class="vocab-play-btn" aria-label="播放 ${escapeHtml(item.word)}">🔊</button>
      `;

      row.querySelector('.vocab-play-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        playAudio(item.audio.word_file, item.word, item.audio.accent);
      });

      row.addEventListener('click', () => openDetailModal(item));
      fragment.appendChild(row);
    }

    listEl.appendChild(fragment);
  }

  function openDetailModal(item) {
    state.modalItem = item;
    const rec = getProgressFor(item.id);

    $('modal-word').textContent = item.word;
    $('modal-pos').textContent = item.pos;
    $('modal-phonetic').textContent = item.phonetic;
    const accentEl = $('modal-accent');
    accentEl.textContent = item.audio.accent;
    accentEl.className = `accent-badge accent-${item.audio.accent}`;

    $('modal-meaning').textContent = item.meaning_zh;
    const nextDue =
      rec.dueAt > Date.now()
        ? `下次複習：${new Date(rec.dueAt).toLocaleDateString('zh-TW')}`
        : '狀態：今日待複習';
    $('modal-srs-info').textContent = `${nextDue}・目前間隔 ${rec.interval} 天・答錯 ${rec.wrongCount || 0} 次`;

    $('modal-collocations').innerHTML = item.collocations
      .map((c) => `<li><strong>${escapeHtml(c.en)}</strong> — ${escapeHtml(c.zh)}</li>`)
      .join('');

    $('modal-confusables').innerHTML = item.confusables
      .map((c) => `<li><strong>${escapeHtml(c.word)}</strong>：${escapeHtml(c.diff_zh)}</li>`)
      .join('');

    $('modal-example-en').textContent = item.example_en;
    $('modal-example-zh').textContent = item.example_zh;

    $('detail-modal').classList.remove('hidden');
  }

  function closeDetailModal() {
    stopAllAudio();
    $('detail-modal').classList.add('hidden');
    state.modalItem = null;
  }

  // =========================================================================
  // Settings, Persistence & JSON Backup/Restore
  // =========================================================================

  function renderSettings() {
    updateCacheUI();
    const { supported, persisted } = state.persistStatus;
    const badge = $('settings-persist-badge');
    const desc = $('settings-persist-status');

    if (!supported) {
      desc.textContent = '目前瀏覽器未開放 StorageManager API，進度仍安全存於 IndexedDB。';
      badge.textContent = '標準模式';
      badge.className = 'status-dot';
    } else if (persisted) {
      desc.textContent = '已獲瀏覽器授予持久化儲存權限，降低資料被自動清除風險。';
      badge.textContent = '已保護 ✓';
      badge.className = 'status-dot ok';
    } else {
      desc.textContent = '由瀏覽器依主畫面 PWA 使用狀況自動管理，建議定期匯出備份。';
      badge.textContent = '瀏覽器管理';
      badge.className = 'status-dot';
    }
  }

  async function copyBackupJson() {
    try {
      const payload = await ToeicDB.exportBackup();
      const jsonStr = JSON.stringify(payload, null, 2);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(jsonStr);
        showToast('已複製進度 JSON 到剪貼簿');
      } else {
        $('import-json-text').value = jsonStr;
        $('import-json-text').select();
        document.execCommand('copy');
        showToast('已複製進度 JSON');
      }
    } catch (err) {
      showToast('複製失敗：' + err.message);
    }
  }

  async function downloadBackupJson() {
    try {
      const payload = await ToeicDB.exportBackup();
      const jsonStr = JSON.stringify(payload, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const dateTag = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `toeic-pwa-backup-${dateTag}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('已開始下載備份檔');
    } catch (err) {
      showToast('匯出失敗：' + err.message);
    }
  }

  async function restoreFromJsonString(raw) {
    const trimmed = (raw || '').trim();
    if (!trimmed) {
      showToast('請先貼上或選擇備份 JSON 內容');
      return;
    }
    try {
      const parsed = JSON.parse(trimmed);
      await ToeicDB.importBackup(parsed);
      state.progressMap = await ToeicDB.getAllProgress();
      const savedTheme = await ToeicDB.getMeta('theme', state.theme);
      applyTheme(savedTheme);
      $('import-json-text').value = '';
      showToast('學習進度已成功還原！');
      renderHome();
    } catch (err) {
      showToast('還原失敗：JSON 格式錯誤');
    }
  }

  async function handleResetProgress() {
    const confirmed = window.confirm('確定要重置所有 50 個單字的熟練度、排程與錯題紀錄嗎？此動作無法復原。');
    if (!confirmed) return;
    await ToeicDB.resetProgress();
    state.progressMap = {};
    showToast('已重置所有學習進度');
    renderHome();
  }

  // =========================================================================
  // Event Binding & Bootstrapping
  // =========================================================================

  function bindEvents() {
    // Back buttons
    document.querySelectorAll('[data-back]').forEach((btn) => {
      btn.addEventListener('click', () => showView(btn.dataset.back));
    });

    // Theme toggles
    $('btn-home-theme').addEventListener('click', toggleTheme);
    $('btn-settings-theme').addEventListener('click', toggleTheme);

    // Home entries
    $('btn-go-flashcard').addEventListener('click', () => startFlashcardSession(false));
    $('btn-go-part5').addEventListener('click', () => startPart5Session());
    $('btn-go-vocab').addEventListener('click', () => showView('vocab'));
    $('btn-go-settings').addEventListener('click', () => showView('settings'));
    $('btn-home-download-audio').addEventListener('click', downloadAllAudioOffline);

    // Flashcard interactions
    $('flashcard-card').addEventListener('click', flipFlashcard);
    $('flashcard-card').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        flipFlashcard();
      }
    });
    $('btn-fc-flip').addEventListener('click', flipFlashcard);

    $('btn-blind-toggle').addEventListener('click', async () => {
      state.blindMode = !state.blindMode;
      updateBlindToggleUI();
      await ToeicDB.setMeta('blindMode', state.blindMode);
      if (state.fcCurrent && !state.fcFlipped) {
        renderFlashcardCurrent();
      }
    });

    $('btn-fc-play-word').addEventListener('click', () => {
      if (!state.fcCurrent) return;
      playAudio(state.fcCurrent.audio.word_file, state.fcCurrent.word, state.fcCurrent.audio.accent);
    });

    $('btn-fc-play-example').addEventListener('click', () => {
      if (!state.fcCurrent) return;
      playAudio(state.fcCurrent.audio.example_file, state.fcCurrent.example_en, state.fcCurrent.audio.accent);
    });

    document.querySelectorAll('[data-rate]').forEach((btn) => {
      btn.addEventListener('click', () => rateCurrentFlashcard(btn.dataset.rate));
    });

    // Part 5 interactions
    $('btn-p5-mode').addEventListener('click', () => {
      state.p5Mode = state.p5Mode === 'priority' ? 'random' : 'priority';
      startPart5Session();
      showToast(state.p5Mode === 'priority' ? '已切換為：錯題與到期字優先' : '已切換為：全題庫隨機出題');
    });

    $('btn-p5-replay').addEventListener('click', () => {
      const item = state.p5Questions[state.p5Index];
      if (!item) return;
      playAudio(item.audio.example_file, item.example_en, item.audio.accent);
    });

    $('btn-p5-next').addEventListener('click', () => {
      stopAllAudio();
      state.p5Index += 1;
      renderPart5Question();
    });

    $('btn-p5-restart').addEventListener('click', startPart5Session);
    $('btn-p5-to-flashcard').addEventListener('click', () => startFlashcardSession(false));

    // Vocab overview & modal
    $('vocab-search').addEventListener('input', (e) => {
      state.vocabQuery = e.target.value;
      renderVocabList();
    });

    $('btn-close-modal').addEventListener('click', closeDetailModal);
    $('detail-modal').addEventListener('click', (e) => {
      if (e.target === $('detail-modal')) closeDetailModal();
    });

    $('btn-modal-play-word').addEventListener('click', () => {
      if (!state.modalItem) return;
      playAudio(state.modalItem.audio.word_file, state.modalItem.word, state.modalItem.audio.accent);
    });

    $('btn-modal-play-example').addEventListener('click', () => {
      if (!state.modalItem) return;
      playAudio(state.modalItem.audio.example_file, state.modalItem.example_en, state.modalItem.audio.accent);
    });

    // Settings & Backup
    $('btn-download-all-audio').addEventListener('click', downloadAllAudioOffline);
    $('btn-recheck-cache').addEventListener('click', async () => {
      await checkAudioCacheStatus();
      showToast(`已更新快取狀態：${state.cachedAudioCount}/${state.totalAudioCount}`);
    });
    $('btn-copy-json').addEventListener('click', copyBackupJson);
    $('btn-download-json').addEventListener('click', downloadBackupJson);
    $('btn-import-paste').addEventListener('click', () => {
      restoreFromJsonString($('import-json-text').value);
    });
    $('input-import-file').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => restoreFromJsonString(String(reader.result || ''));
      reader.readAsText(file, 'utf-8');
      e.target.value = '';
    });
    $('btn-reset-progress').addEventListener('click', handleResetProgress);

    // Online / offline listeners
    window.addEventListener('online', updateNetworkStatus);
    window.addEventListener('offline', updateNetworkStatus);
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
      navigator.serviceWorker.addEventListener('controllerchange', updateNetworkStatus);
    } catch (_) {
      // SW registration may fail on non-HTTPS non-localhost origins
    }
  }

  async function bootstrap() {
    bindEvents();
    await ToeicDB.open();

    // Load preferences & storage persistence
    const [savedTheme, savedBlind, progressMap, persistStatus] = await Promise.all([
      ToeicDB.getMeta('theme', 'dark'),
      ToeicDB.getMeta('blindMode', false),
      ToeicDB.getAllProgress(),
      ToeicDB.requestPersistence()
    ]);

    applyTheme(savedTheme);
    state.blindMode = Boolean(savedBlind);
    state.progressMap = progressMap;
    state.persistStatus = persistStatus;

    // Load 50-word TOEIC dataset via relative path
    const response = await fetch('./data/vocab.json');
    if (!response.ok) {
      throw new Error(`無法載入題庫 (${response.status})`);
    }
    state.vocab = await response.json();
    state.vocabMap = {};
    for (const item of state.vocab) {
      state.vocabMap[item.id] = item;
    }

    renderCategoryChips();
    renderHome();
    await registerServiceWorker();
    await checkAudioCacheStatus();
  }

  document.addEventListener('DOMContentLoaded', () => {
    bootstrap().catch((err) => {
      showToast('初始化失敗：' + err.message, 4000);
      console.error(err);
    });
  });
})();
