/**
 * TOEIC Offline PWA Main Application Controller (v2)
 * - Single global Audio element for iOS Safari unlock & anti-overlap
 * - SpeechSynthesis fallback mapped to US/UK/AU/CA
 * - Daily new-word quota (10/15/20/all) with local-date auto-reset
 * - Simplified SM-2 SRS Flashcards (primary mode)
 * - 3 Reinforcement Practice Modes (EN->ZH, Pure Listening, Collocation Cloze)
 * - Part 5 Cloze Quiz with wrong-word prioritization & auto-read
 * - Split Cache Storage: AUDIO_CACHE ('toeic-audio-v1') preserved across UI updates
 */
(function () {
  'use strict';

  const AUDIO_CACHE = 'toeic-audio-v1';
  const AUDIO_CONCURRENCY = 5;
  const LAST_SEEN_STORAGE_KEY = 'toeic_last_seen_map';
  const PART5_COOLDOWN_MS = 10 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const FIVE_MIN_MS = 5 * 60 * 1000;

  const ACCENT_LANG_MAP = {
    US: 'en-US',
    UK: 'en-GB',
    AU: 'en-AU',
    CA: 'en-CA'
  };

  const PRACTICE_MODE_TITLES = {
    en2zh: '看英選中（極速四選一）',
    listening: '純聽力盲測模式',
    collocation: '搭配詞挖空選字'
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

    // Daily new word quota & tracker (persisted in IndexedDB meta)
    dailyNewLimit: 10, // 10 | 15 | 20 | 'all'
    dailyNewTracker: { date: '', ids: [] },

    // Practice configuration (persisted in IndexedDB meta)
    practiceScope: 'today', // 'today' | 'learned' | 'all'
    practiceCount: 10, // 10 | 15 | 20

    // Offline audio cache state (AUDIO_CACHE)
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

    // Reinforcement practice session (Modes A / B / C)
    prMode: 'en2zh', // 'en2zh' | 'listening' | 'collocation'
    prListenType: 'word', // 'word' | 'example'
    prQuestions: [], // [{ item, options, answerIndex, cloze }]
    prIndex: 0,
    prCorrect: 0,
    prAnswered: false,
    prMissedItems: [],

    // Part 5 quiz session
    p5Mode: 'priority', // 'priority' | 'today' | 'random'
    p5Questions: [],
    p5Index: 0,
    p5Correct: 0,
    p5Answered: false,
    p5MissedItems: [],
    p5LastRoundIds: new Set(),
    p5CurrentRoundSeenIds: new Set(),

    // Lightweight quiz cooldown tracker persisted in localStorage (does not touch IndexedDB SRS)
    lastSeenMap: {},
    prLastRoundIds: new Set(),
    prCurrentRoundSeenIds: new Set(),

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

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

  function getLocalDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function getProgressFor(id) {
    return state.progressMap[id] || ToeicDB.createDefaultProgress(id);
  }

  function isNewWord(rec) {
    return !rec || rec.status === 'new' || !rec.lastReviewedAt;
  }

  function isMastered(rec) {
    return rec && rec.repetitions >= 2 && rec.interval >= 6;
  }

  function isDueToday(rec, now = Date.now()) {
    if (isNewWord(rec)) return true;
    return rec.dueAt <= now;
  }

  function formatRemainingTime(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  // =========================================================================
  // Daily New Word Quota & Tracker
  // =========================================================================

  function normalizeDailyLimit(val) {
    if (val === 'all' || val === 0) return 'all';
    const num = Number(val);
    if (num === 10 || num === 15 || num === 20) return num;
    return 10;
  }

  function ensureDailyTrackerFresh() {
    const today = getLocalDateKey();
    if (
      !state.dailyNewTracker ||
      state.dailyNewTracker.date !== today ||
      !Array.isArray(state.dailyNewTracker.ids)
    ) {
      state.dailyNewTracker = { date: today, ids: [] };
      ToeicDB.setMeta('dailyNewTracker', state.dailyNewTracker);
    }
    return state.dailyNewTracker;
  }

  function trackNewWordLearnedToday(wordId, wasNew) {
    if (!wasNew) return;
    const tracker = ensureDailyTrackerFresh();
    if (!tracker.ids.includes(wordId)) {
      tracker.ids = tracker.ids.concat(wordId);
      ToeicDB.setMeta('dailyNewTracker', tracker);
    }
  }

  function getDailyBreakdown(now = Date.now()) {
    const tracker = ensureDailyTrackerFresh();
    const dueOld = [];
    const unlearnedNew = [];
    const learnedAll = [];
    let masteredCount = 0;

    for (const item of state.vocab) {
      const rec = getProgressFor(item.id);
      if (isMastered(rec)) masteredCount += 1;

      if (isNewWord(rec)) {
        unlearnedNew.push(item);
      } else {
        learnedAll.push(item);
        if (rec.dueAt <= now) {
          dueOld.push(item);
        }
      }
    }

    dueOld.sort((a, b) => {
      const ra = getProgressFor(a.id);
      const rb = getProgressFor(b.id);
      if ((rb.wrongCount || 0) !== (ra.wrongCount || 0)) {
        return (rb.wrongCount || 0) - (ra.wrongCount || 0);
      }
      return (ra.dueAt || 0) - (rb.dueAt || 0);
    });

    const learnedTodayCount = tracker.ids.length;
    let todaysNew;
    let dailyTarget;

    if (state.dailyNewLimit === 'all') {
      todaysNew = unlearnedNew;
      dailyTarget = learnedTodayCount + unlearnedNew.length;
    } else {
      const remainingQuota = Math.max(0, state.dailyNewLimit - learnedTodayCount);
      todaysNew = unlearnedNew.slice(0, remainingQuota);
      dailyTarget = Math.min(state.dailyNewLimit, learnedTodayCount + unlearnedNew.length);
    }

    return {
      dueOld,
      todaysNew,
      unlearnedNew,
      learnedAll,
      totalDue: dueOld.length + todaysNew.length,
      learnedTodayCount,
      dailyTarget,
      masteredCount
    };
  }

  function setDailyNewLimit(limitValue) {
    state.dailyNewLimit = normalizeDailyLimit(limitValue);
    ToeicDB.setMeta('dailyNewLimit', state.dailyNewLimit);
    syncLimitButtonsUI();
    renderHome();
    renderSettings();
    const label = state.dailyNewLimit === 'all' ? '全部新字' : `每日 ${state.dailyNewLimit} 字`;
    showToast(`已切換每日新字上限：${label}`);
  }

  function syncLimitButtonsUI() {
    const valStr = String(state.dailyNewLimit);
    document.querySelectorAll('[data-daily-limit]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.dailyLimit === valStr);
    });
  }

  function normalizePracticeScope(val) {
    if (val === 'today' || val === 'learned' || val === 'all') return val;
    return 'today';
  }

  function syncPracticeConfigUI() {
    const todayData = getTodayNewWordsPool();
    const todayBtn = $('btn-scope-today');
    if (todayBtn) {
      todayBtn.textContent = todayData.isFallback
        ? `僅今日新字 (改複習 ${todayData.items.length})`
        : `僅今日新字 (${todayData.items.length})`;
    }

    document.querySelectorAll('[data-practice-scope]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.practiceScope === state.practiceScope);
    });
    const countStr = String(state.practiceCount);
    document.querySelectorAll('[data-practice-count]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.practiceCount === countStr);
    });
    const poolData = getPracticePoolData();
    const actualCount = Math.min(state.practiceCount, poolData.items.length);
    const hint = $('practice-pool-hint');
    if (hint) {
      hint.textContent =
        actualCount < state.practiceCount
          ? `可用 ${poolData.items.length} 字（本輪 ${actualCount} 題）`
          : `可用題庫：${poolData.items.length} 字`;
    }
  }

  // =========================================================================
  // Simplified SM-2 SRS Engine & Shared Wrong-Word Scheduling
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

  function recordWrongAnswerForReview(item) {
    const prevRec = getProgressFor(item.id);
    const wasNew = isNewWord(prevRec);
    const now = Date.now();
    const updated = {
      ...prevRec,
      repetitions: 0,
      interval: 0,
      dueAt: now,
      wrongCount: (prevRec.wrongCount || 0) + 1,
      lastReviewedAt: now,
      status: 'learning'
    };
    state.progressMap[item.id] = updated;
    trackNewWordLearnedToday(item.id, wasNew);
    ToeicDB.saveProgress(updated);
    return updated;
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
  // Offline Audio Cache Manager (Dedicated AUDIO_CACHE: toeic-audio-v1)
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
      const cache = await caches.open(AUDIO_CACHE);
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
      const cache = await caches.open(AUDIO_CACHE);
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

      // Batch download: 5 concurrent fetches into toeic-audio-v1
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
    const info = getDailyBreakdown(Date.now());
    const total = state.vocab.length;

    $('stat-due-count').textContent = String(info.totalDue);
    $('stat-due-old').textContent = String(info.dueOld.length);
    $('stat-due-new').textContent = String(info.todaysNew.length);

    const limitDisplay = state.dailyNewLimit === 'all' ? String(info.dailyTarget) : String(state.dailyNewLimit);
    $('stat-new-today').textContent = String(info.learnedTodayCount);
    $('stat-new-limit').textContent = limitDisplay;

    const newPct =
      info.dailyTarget > 0
        ? Math.min(100, Math.round((info.learnedTodayCount / info.dailyTarget) * 100))
        : 100;
    $('stat-new-bar').style.width = `${newPct}%`;

    $('stat-mastered-count').textContent = String(info.masteredCount);
    $('stat-total-count').textContent = String(total);
    const categoryCount = new Set(state.vocab.map((it) => it.category)).size;
    $('home-vocab-sub').textContent = `${categoryCount} 大主題 ${total} 字`;
    $('vocab-count-sub').textContent = `共 ${total} 字`;
    $('home-flashcard-badge').textContent = String(info.totalDue);
    $('home-flashcard-sub').textContent =
      info.totalDue > 0
        ? `到期複習 ${info.dueOld.length} 字 ＋ 今日新字 ${info.todaysNew.length} 字`
        : '今日進度已達標！可點此自由加練或挑戰強化模式';

    syncLimitButtonsUI();
    syncPracticeConfigUI();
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
  // Flashcard SRS Mode (Primary Mode with Daily New Quota)
  // =========================================================================

  function startFlashcardSession(forceAll = false) {
    let items;

    if (forceAll) {
      const nonMastered = state.vocab.filter((it) => !isMastered(getProgressFor(it.id)));
      items = shuffleArray(nonMastered.length > 0 ? nonMastered : state.vocab);
    } else {
      const info = getDailyBreakdown(Date.now());
      // Queue = ALL due old review words + remaining new words within daily limit
      items = info.dueOld.concat(info.todaysNew);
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
    const wasNew = isNewWord(prevRec);
    const updatedRec = applySm2Rating(prevRec, rating);

    state.progressMap[item.id] = updatedRec;
    trackNewWordLearnedToday(item.id, wasNew);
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

    const info = getDailyBreakdown(Date.now());
    $('fc-progress-text').textContent = '今日達標';
    $('fc-requeue-badge').textContent = '';
    $('fc-empty-icon').textContent = '🎉';
    $('fc-empty-title').textContent =
      state.fcTotalInitial === 0 ? '今日閃卡額度已完成！' : `本輪已完成 ${state.fcCompletedCount} 個單字！`;
    $('fc-empty-desc').textContent =
      info.unlearnedNew.length > 0
        ? `今日新字進度 ${info.learnedTodayCount} 字已達上限。建議試試看「強化練習模式」鞏固記憶，或點下方自由加練。`
        : `所有 ${state.vocab.length} 個單字的今日進度都已完成！建議用強化練習或 Part 5 檢驗實戰力。`;

    actionsEl.innerHTML = `
      <button type="button" class="btn-primary-large" id="btn-fc-to-en2zh">強化練習：看英選中</button>
      <button type="button" class="btn-secondary-large" id="btn-fc-practice-more">自由加練未熟練單字</button>
      <button type="button" class="btn-secondary-large" id="btn-fc-done-home">返回首頁儀表板</button>
    `;
    $('btn-fc-to-en2zh').addEventListener('click', () => startPracticeSession('en2zh'));
    $('btn-fc-practice-more').addEventListener('click', () => startFlashcardSession(true));
    $('btn-fc-done-home').addEventListener('click', () => showView('home'));
  }

  // =========================================================================
  // Reinforcement Practice Modes (A: EN->ZH, B: Listening, C: Collocation)
  // =========================================================================

  function getStartOfLocalTodayMs() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /**
   * Fixed daily new-word pool for 「僅今日新字」:
   * - Includes today's already-recorded new word IDs (dailyNewTracker.ids)
   * - Automatically fills remaining quota up to dailyNewLimit in original new-word order
   * - If all words in vocab.json were already learned before today, gracefully falls back
   *   to words reviewed today or most recently learned words.
   */
  function getTodayNewWordsPool() {
    const info = getDailyBreakdown(Date.now());
    const tracker = ensureDailyTrackerFresh();
    const seen = new Set();
    const items = [];

    for (const id of tracker.ids) {
      const item = state.vocabMap[id];
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }

    for (const item of info.todaysNew) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }

    if (items.length > 0) {
      return { items, isFallback: false, fallbackReason: '' };
    }

    // All words in vocab have been learned prior to today -> graceful fallback
    const todayStart = getStartOfLocalTodayMs();
    const reviewedToday = state.vocab.filter((it) => {
      const rec = getProgressFor(it.id);
      return rec.lastReviewedAt && rec.lastReviewedAt >= todayStart;
    });

    if (reviewedToday.length > 0) {
      return {
        items: reviewedToday,
        isFallback: true,
        fallbackReason: '所有題庫單字皆已學完！已自動退回今日已複習的單字。'
      };
    }

    const fallbackCap = state.dailyNewLimit === 'all' ? 20 : state.dailyNewLimit;
    const recentLearned = state.vocab
      .slice()
      .sort((a, b) => (getProgressFor(b.id).lastReviewedAt || 0) - (getProgressFor(a.id).lastReviewedAt || 0))
      .slice(0, Math.min(fallbackCap, state.vocab.length));

    return {
      items: recentLearned,
      isFallback: true,
      fallbackReason: '所有題庫單字皆已學完！已自動退回最近學過的單字。'
    };
  }

  function getPracticePoolData() {
    if (state.practiceScope === 'today') {
      return getTodayNewWordsPool();
    }

    if (state.practiceScope === 'all') {
      return { items: state.vocab.slice(), isFallback: false, fallbackReason: '' };
    }

    // 'learned' => learned words + today's new quota; pad from first 10 words if < 10
    const info = getDailyBreakdown(Date.now());
    const seen = new Set();
    const pool = [];

    for (const item of info.learnedAll.concat(info.todaysNew)) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        pool.push(item);
      }
    }

    const minSize = Math.min(10, state.vocab.length);
    for (const item of state.vocab) {
      if (pool.length >= minSize) break;
      if (!seen.has(item.id)) {
        seen.add(item.id);
        pool.push(item);
      }
    }

    return { items: pool, isFallback: false, fallbackReason: '' };
  }

  function getPracticePool() {
    return getPracticePoolData().items;
  }

  function buildWordInflectionRegex(word) {
    const w = word.toLowerCase();
    const forms = new Set([w, `${w}s`, `${w}es`, `${w}ed`, `${w}ing`]);

    if (w.endsWith('e') && w.length > 2) {
      const stem = w.slice(0, -1);
      forms.add(`${stem}ed`);
      forms.add(`${stem}ing`);
      forms.add(`${stem}es`);
    }
    if (w.endsWith('y') && w.length > 2) {
      const stem = w.slice(0, -1);
      forms.add(`${stem}ies`);
      forms.add(`${stem}ied`);
      forms.add(`${stem}ying`);
    }
    if (/[aeiou][^aeiouwxy]$/.test(w)) {
      const last = w[w.length - 1];
      forms.add(`${w}${last}ed`);
      forms.add(`${w}${last}ing`);
    }

    // Longest first so e.g. 'submitting' matches before 'submit'
    const sorted = Array.from(forms).sort((a, b) => b.length - a.length);
    return new RegExp(`\\b(${sorted.map(escapeRegExp).join('|')})\\b`, 'i');
  }

  function buildCollocationCloze(item) {
    const regex = buildWordInflectionRegex(item.word);
    const matchingCols = [];

    for (const col of item.collocations || []) {
      const m = regex.exec(col.en);
      if (m) {
        matchingCols.push({
          phrase: col.en.replace(regex, '_______'),
          matchedWord: m[0],
          zhHint: `搭配語意：${col.zh}`,
          source: 'collocation'
        });
      }
    }

    if (matchingCols.length > 0) {
      return matchingCols[Math.floor(Math.random() * matchingCols.length)];
    }

    // Fallback to example_en
    const exMatch = regex.exec(item.example_en || '');
    if (exMatch) {
      return {
        phrase: item.example_en.replace(regex, '_______'),
        matchedWord: exMatch[0],
        zhHint: `例句語意：${item.example_zh}`,
        source: 'example'
      };
    }

    // Final safety fallback to Part 5 question
    return {
      phrase: item.part5.question,
      matchedWord: item.word,
      zhHint: `例句語意：${item.example_zh}`,
      source: 'part5'
    };
  }

  function buildMeaningOptions(targetItem) {
    const distractors = [];
    const usedMeanings = new Set([targetItem.meaning_zh]);

    for (const candidate of shuffleArray(state.vocab)) {
      if (candidate.id === targetItem.id) continue;
      if (usedMeanings.has(candidate.meaning_zh)) continue;
      usedMeanings.add(candidate.meaning_zh);
      distractors.push(candidate.meaning_zh);
      if (distractors.length === 3) break;
    }

    const combined = shuffleArray([
      { text: targetItem.meaning_zh, isCorrect: true },
      ...distractors.map((text) => ({ text, isCorrect: false }))
    ]);

    return {
      options: combined.map((o) => o.text),
      answerIndex: combined.findIndex((o) => o.isCorrect)
    };
  }

  function buildWordOptions(targetItem) {
    // Draw 3 unique distractors from the FULL vocab.json (preferring same POS first)
    const usedWords = new Set([targetItem.word.toLowerCase()]);
    const distractors = [];
    const candidates = shuffleArray(
      state.vocab.filter((c) => c.id !== targetItem.id && c.pos === targetItem.pos)
    ).concat(
      shuffleArray(state.vocab.filter((c) => c.id !== targetItem.id && c.pos !== targetItem.pos))
    );

    for (const cand of candidates) {
      const key = cand.word.toLowerCase();
      if (usedWords.has(key)) continue;
      usedWords.add(key);
      distractors.push(cand.word);
      if (distractors.length === 3) break;
    }

    const combined = shuffleArray([
      { text: targetItem.word, isCorrect: true },
      ...distractors.map((text) => ({ text, isCorrect: false }))
    ]);

    return {
      options: combined.map((o) => o.text),
      answerIndex: combined.findIndex((o) => o.isCorrect)
    };
  }

  function playPracticeAudioForQuestion(q) {
    if (!q) return;
    const item = q.item;
    if (state.prMode === 'en2zh') {
      playAudio(item.audio.word_file, item.word, item.audio.accent);
    } else if (state.prMode === 'listening') {
      if (state.prListenType === 'example') {
        playAudio(item.audio.example_file, item.example_en, item.audio.accent);
      } else {
        playAudio(item.audio.word_file, item.word, item.audio.accent);
      }
    } else if (state.prMode === 'collocation') {
      playAudio(item.audio.word_file, item.word, item.audio.accent);
    }
  }

  // =========================================================================
  // Cooled-Tiered Deck Shuffle (localStorage: toeic_last_seen_map)
  // =========================================================================

  function loadLastSeenMap() {
    try {
      const raw = window.localStorage.getItem(LAST_SEEN_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveLastSeenMap() {
    try {
      window.localStorage.setItem(LAST_SEEN_STORAGE_KEY, JSON.stringify(state.lastSeenMap));
    } catch (_) {
      // Ignore storage quota or private mode errors gracefully
    }
  }

  function markWordSeenInQuiz(wordId) {
    if (!wordId) return;
    state.lastSeenMap[wordId] = Date.now();
    saveLastSeenMap();
  }

  /**
   * Partition items into Unseen (Tier 0) + chronological cooldown chunks,
   * applying Fisher-Yates shuffle inside each tier so words cycle evenly
   * across rounds without predictable ordering.
   */
  function tierShuffleByCooldown(items, tierSize) {
    const unseen = [];
    const seen = [];

    for (const item of items) {
      const ts = Number(state.lastSeenMap[item.id]) || 0;
      if (ts === 0) {
        unseen.push(item);
      } else {
        seen.push({ item, ts });
      }
    }

    const ordered = shuffleArray(unseen);

    if (seen.length > 0) {
      seen.sort((a, b) => a.ts - b.ts);
      const chunk = Math.max(1, tierSize || 10);
      for (let i = 0; i < seen.length; i += chunk) {
        const tierItems = seen.slice(i, i + chunk).map((entry) => entry.item);
        ordered.push(...shuffleArray(tierItems));
      }
    }

    return ordered;
  }

  /**
   * Ensure Q1 of the new round is not a word from avoidFirstIds when alternatives exist.
   */
  function applyFirstQuestionGuard(selected, avoidFirstIds) {
    if (!avoidFirstIds || avoidFirstIds.size === 0 || selected.length <= 1) {
      return selected;
    }
    if (!avoidFirstIds.has(selected[0].id)) {
      return selected;
    }
    const swapIdx = selected.findIndex((it, idx) => idx > 0 && !avoidFirstIds.has(it.id));
    if (swapIdx > 0) {
      const copy = selected.slice();
      [copy[0], copy[swapIdx]] = [copy[swapIdx], copy[0]];
      return copy;
    }
    return selected;
  }

  function drawCooledDeck(pool, count, avoidFirstIds) {
    const targetCount = Math.min(count, pool.length);
    if (targetCount <= 0) return [];
    const ranked = tierShuffleByCooldown(pool, Math.max(targetCount, 10));
    const drawn = shuffleArray(ranked.slice(0, targetCount));
    return applyFirstQuestionGuard(drawn, avoidFirstIds);
  }

  function buildPart5CooldownSet(now) {
    const recent = new Set(state.p5LastRoundIds);
    // Also honor recent quiz appearances across page reloads within cooldown window
    const recentEntries = Object.entries(state.lastSeenMap)
      .filter(([, ts]) => now - Number(ts) < PART5_COOLDOWN_MS)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 10);
    for (const [id] of recentEntries) {
      recent.add(id);
    }
    return recent;
  }

  function drawPart5PriorityDeck(pool, count, now) {
    const targetCount = Math.min(count, pool.length);
    if (targetCount <= 0) return [];

    const recentIds = buildPart5CooldownSet(now);
    const cooledWrong = [];
    const cooledDue = [];
    const cooledOther = [];
    const recentWrong = [];
    const recentOther = [];

    for (const item of pool) {
      const rec = getProgressFor(item.id);
      const isWrong = (rec.wrongCount || 0) > 0;
      const isRecent = recentIds.has(item.id);

      if (isRecent) {
        if (isWrong) recentWrong.push(item);
        else recentOther.push(item);
      } else if (isWrong) {
        cooledWrong.push(item);
      } else if (isDueToday(rec, now)) {
        cooledDue.push(item);
      } else {
        cooledOther.push(item);
      }
    }

    // Order cooled wrong words by higher wrongCount first, cooled-tier shuffled within ties
    const wrongGroups = new Map();
    for (const item of cooledWrong) {
      const wc = getProgressFor(item.id).wrongCount || 1;
      if (!wrongGroups.has(wc)) wrongGroups.set(wc, []);
      wrongGroups.get(wc).push(item);
    }
    const sortedCooledWrong = [];
    for (const wc of Array.from(wrongGroups.keys()).sort((a, b) => b - a)) {
      sortedCooledWrong.push(...tierShuffleByCooldown(wrongGroups.get(wc), targetCount));
    }

    const ranked = [
      ...sortedCooledWrong,
      ...tierShuffleByCooldown(cooledDue, targetCount),
      ...tierShuffleByCooldown(cooledOther, targetCount),
      ...tierShuffleByCooldown(recentWrong, targetCount),
      ...tierShuffleByCooldown(recentOther, targetCount)
    ];

    const drawn = shuffleArray(ranked.slice(0, targetCount));
    return applyFirstQuestionGuard(drawn, recentIds);
  }

  /**
   * Called synchronously inside a user click event so Mode A & Mode B can
   * immediately trigger audioPlayer.play() without iOS Safari muting it.
   */
  function startPracticeSession(mode) {
    state.prMode = mode;
    if (state.prCurrentRoundSeenIds.size > 0) {
      state.prLastRoundIds = new Set(state.prCurrentRoundSeenIds);
      state.prCurrentRoundSeenIds = new Set();
    }

    const poolData = getPracticePoolData();
    const pool = poolData.items;

    if (poolData.isFallback && poolData.fallbackReason) {
      showToast(poolData.fallbackReason, 3200);
    }

    // Cooled-tiered Fisher-Yates deck draw: unseen & least-recently-seen first, zero repeats per round
    const selected = drawCooledDeck(pool, state.practiceCount, state.prLastRoundIds);

    state.prQuestions = selected.map((item) => {
      if (mode === 'collocation') {
        const optData = buildWordOptions(item);
        return {
          item,
          options: optData.options,
          answerIndex: optData.answerIndex,
          cloze: buildCollocationCloze(item)
        };
      }
      const optData = buildMeaningOptions(item);
      return {
        item,
        options: optData.options,
        answerIndex: optData.answerIndex,
        cloze: null
      };
    });

    state.prIndex = 0;
    state.prCorrect = 0;
    state.prAnswered = false;
    state.prMissedItems = [];

    $('pr-mode-title').textContent = PRACTICE_MODE_TITLES[mode] || '強化練習';
    showView('practice');
    renderPracticeQuestion();

    // Synchronously trigger audio inside this click event for Mode A and Mode B
    if (mode === 'en2zh' || mode === 'listening') {
      playPracticeAudioForQuestion(state.prQuestions[0]);
    }
  }

  function syncListeningTypeUI() {
    $('btn-pr-listen-word').classList.toggle('active', state.prListenType === 'word');
    $('btn-pr-listen-example').classList.toggle('active', state.prListenType === 'example');
  }

  function renderPracticeQuestion() {
    const q = state.prQuestions[state.prIndex];
    if (!q) {
      renderPracticeSummary();
      return;
    }

    const item = q.item;
    state.prAnswered = false;
    state.prCurrentRoundSeenIds.add(item.id);
    markWordSeenInQuiz(item.id);

    $('pr-quiz-card').classList.remove('hidden');
    $('pr-dock').classList.remove('hidden');
    $('pr-summary').classList.add('hidden');
    $('pr-feedback').classList.add('hidden');
    $('pr-next-row').classList.add('hidden');

    $('pr-progress-text').textContent = `${state.prIndex + 1} / ${state.prQuestions.length}`;
    $('pr-score-text').textContent = `答對 ${state.prCorrect}`;
    $('pr-category').textContent = item.category;

    const accentEl = $('pr-accent');
    accentEl.textContent = item.audio.accent;
    accentEl.className = `accent-badge accent-${item.audio.accent}`;

    const rec = getProgressFor(item.id);
    const wrongPill = $('pr-wrong-pill');
    if ((rec.wrongCount || 0) > 0) {
      wrongPill.textContent = `曾錯 ${rec.wrongCount} 次`;
      wrongPill.classList.remove('hidden');
    } else {
      wrongPill.classList.add('hidden');
    }

    // Hide all mode prompt panels first
    $('pr-prompt-en2zh').classList.add('hidden');
    $('pr-prompt-listening').classList.add('hidden');
    $('pr-prompt-collocation').classList.add('hidden');

    if (state.prMode === 'en2zh') {
      $('pr-prompt-en2zh').classList.remove('hidden');
      $('pr-en-word').textContent = item.word;
      $('pr-en-pos').textContent = item.pos;
      $('pr-en-phonetic').textContent = item.phonetic;
      $('btn-pr-bottom-replay').textContent = '🔊 重播單字';
    } else if (state.prMode === 'listening') {
      $('pr-prompt-listening').classList.remove('hidden');
      $('pr-listen-blind').classList.remove('hidden');
      $('pr-listen-reveal').classList.add('hidden');
      syncListeningTypeUI();
      $('btn-pr-bottom-replay').textContent = '🎧 重播例句';
    } else if (state.prMode === 'collocation') {
      $('pr-prompt-collocation').classList.remove('hidden');
      $('pr-col-meaning').textContent = item.meaning_zh;
      $('pr-col-zh').textContent = q.cloze.zhHint;
      $('pr-col-phrase').innerHTML = escapeHtml(q.cloze.phrase).replace(
        /_{3,}/g,
        '<span class="p5-blank" id="pr-col-blank">_______</span>'
      );
      $('btn-pr-bottom-replay').textContent = '🔊 重播單字';
    }

    // Render 4 options
    const letters = ['A', 'B', 'C', 'D'];
    const optionsContainer = $('pr-options');
    optionsContainer.innerHTML = '';

    q.options.forEach((optText, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'p5-opt-btn';
      btn.dataset.idx = String(idx);
      btn.innerHTML = `<span class="p5-opt-letter">${letters[idx]}</span><span>${escapeHtml(optText)}</span>`;
      btn.addEventListener('click', () => handlePracticeAnswer(idx));
      optionsContainer.appendChild(btn);
    });
  }

  function handlePracticeAnswer(selectedIdx) {
    if (state.prAnswered) return;
    state.prAnswered = true;

    const q = state.prQuestions[state.prIndex];
    const item = q.item;
    const correctIdx = q.answerIndex;
    const isCorrect = selectedIdx === correctIdx;

    // Mode C: synchronously play word pronunciation upon selection
    if (state.prMode === 'collocation') {
      playAudio(item.audio.word_file, item.word, item.audio.accent);
    }

    // Style options
    const buttons = $('pr-options').querySelectorAll('.p5-opt-btn');
    buttons.forEach((btn, idx) => {
      btn.disabled = true;
      if (idx === correctIdx) {
        btn.classList.add('opt-correct');
      } else if (idx === selectedIdx && !isCorrect) {
        btn.classList.add('opt-wrong');
      }
    });

    // Mode-specific reveal
    if (state.prMode === 'listening') {
      $('pr-listen-blind').classList.add('hidden');
      $('pr-listen-reveal').classList.remove('hidden');
      $('pr-listen-word').textContent = item.word;
      $('pr-listen-pos').textContent = item.pos;
      $('pr-listen-phonetic').textContent = item.phonetic;
      $('pr-listen-meaning').textContent = item.meaning_zh;
    } else if (state.prMode === 'collocation') {
      const blankSlot = $('pr-col-blank');
      if (blankSlot) {
        blankSlot.textContent = q.cloze.matchedWord || item.word;
        blankSlot.classList.add('p5-blank-filled');
      }
    }

    // Feedback box
    const statusEl = $('pr-feedback-status');
    const answerEl = $('pr-feedback-answer');
    const fbEn = $('pr-feedback-en');
    const fbZh = $('pr-feedback-zh');

    if (isCorrect) {
      state.prCorrect += 1;
      statusEl.textContent = '✓ 答對了！';
      statusEl.className = 'p5-feedback-status is-correct';
    } else {
      statusEl.textContent = '✕ 答錯了・已計入錯題並排入今日待複習';
      statusEl.className = 'p5-feedback-status is-wrong';
      state.prMissedItems.push(item);
      recordWrongAnswerForReview(item);
    }

    if (state.prMode === 'en2zh' && isCorrect) {
      answerEl.classList.add('hidden');
      fbEn.textContent = '';
      fbZh.textContent = '';
      fbEn.classList.add('hidden');
      fbZh.classList.add('hidden');
    } else {
      if (state.prMode === 'en2zh') {
        answerEl.textContent = `正確中文：${item.meaning_zh}`;
        answerEl.classList.remove('hidden');
      } else if (state.prMode === 'collocation') {
        answerEl.textContent = `${item.word} (${item.pos}) ${item.phonetic}`;
        answerEl.classList.remove('hidden');
      } else {
        answerEl.classList.add('hidden');
      }
      fbEn.textContent = item.example_en;
      fbZh.textContent = item.example_zh;
      fbEn.classList.remove('hidden');
      fbZh.classList.remove('hidden');
    }

    $('pr-score-text').textContent = `答對 ${state.prCorrect}`;
    $('pr-feedback').classList.remove('hidden');
    $('pr-next-row').classList.remove('hidden');
    $('btn-pr-next').textContent =
      state.prIndex === state.prQuestions.length - 1 ? '查看練習摘要' : '下一題 →';
  }

  function renderPracticeSummary() {
    stopAllAudio();
    $('pr-quiz-card').classList.add('hidden');
    $('pr-dock').classList.add('hidden');
    $('pr-summary').classList.remove('hidden');

    const total = state.prQuestions.length;
    const accuracy = total > 0 ? Math.round((state.prCorrect / total) * 100) : 0;

    $('pr-summary-title').textContent = `正確率 ${accuracy}%（${state.prCorrect} / ${total}）`;
    $('pr-summary-desc').textContent =
      state.prMissedItems.length === 0
        ? '全數答對！這組商務單字已經非常熟練。'
        : `以下 ${state.prMissedItems.length} 個答錯單字已自動排入今日閃卡待複習清單：`;

    $('pr-missed-list').innerHTML = state.prMissedItems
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
  // Part 5 Cloze Quiz Mode
  // =========================================================================

  function startPart5Session() {
    const now = Date.now();
    if (state.p5CurrentRoundSeenIds.size > 0) {
      state.p5LastRoundIds = new Set(state.p5CurrentRoundSeenIds);
      state.p5CurrentRoundSeenIds = new Set();
    }

    if (state.p5Mode === 'today') {
      const todayData = getTodayNewWordsPool();
      if (todayData.isFallback && todayData.fallbackReason) {
        showToast(todayData.fallbackReason, 3200);
      }
      state.p5Questions = drawCooledDeck(todayData.items, 10, state.p5LastRoundIds);
    } else if (state.p5Mode === 'priority') {
      state.p5Questions = drawPart5PriorityDeck(state.vocab, 10, now);
    } else {
      state.p5Questions = drawCooledDeck(state.vocab, 10, state.p5LastRoundIds);
    }

    state.p5Index = 0;
    state.p5Correct = 0;
    state.p5Answered = false;
    state.p5MissedItems = [];

    const p5Labels = {
      priority: '錯題優先',
      today: '僅今日新字',
      random: '隨機抽題'
    };
    $('btn-p5-mode').textContent = p5Labels[state.p5Mode] || '錯題優先';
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
    state.p5CurrentRoundSeenIds.add(item.id);
    markWordSeenInQuiz(item.id);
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

    // Synchronously play example sentence inside user click gesture
    playAudio(item.audio.example_file, item.example_en, item.audio.accent);

    const blankSlot = $('p5-blank-slot');
    if (blankSlot) {
      blankSlot.textContent = item.part5.options[correctIdx];
      blankSlot.classList.add('p5-blank-filled');
    }

    const buttons = $('p5-options').querySelectorAll('.p5-opt-btn');
    buttons.forEach((btn, idx) => {
      btn.disabled = true;
      if (idx === correctIdx) {
        btn.classList.add('opt-correct');
      } else if (idx === selectedIdx && !isCorrect) {
        btn.classList.add('opt-wrong');
      }
    });

    const statusEl = $('p5-feedback-status');
    if (isCorrect) {
      state.p5Correct += 1;
      statusEl.textContent = '✓ 答對了！自動朗讀完整商務例句';
      statusEl.className = 'p5-feedback-status is-correct';
    } else {
      statusEl.textContent = '✕ 答錯了・已自動排入今日待複習清單';
      statusEl.className = 'p5-feedback-status is-wrong';
      state.p5MissedItems.push(item);
      recordWrongAnswerForReview(item);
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

    $('p5-missed-list').innerHTML = state.p5MissedItems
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
        : isNewWord(rec)
          ? '狀態：尚未學習'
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
    syncLimitButtonsUI();
    updateCacheUI();

    const info = getDailyBreakdown(Date.now());
    const limitText = state.dailyNewLimit === 'all' ? '全部' : `${state.dailyNewLimit} 字`;
    $('settings-daily-desc').textContent =
      `今日已學新字 ${info.learnedTodayCount} / ${state.dailyNewLimit === 'all' ? info.dailyTarget : state.dailyNewLimit}（目前上限：${limitText}，跨日自動重置）`;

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
      const [savedTheme, savedLimit, savedTracker] = await Promise.all([
        ToeicDB.getMeta('theme', state.theme),
        ToeicDB.getMeta('dailyNewLimit', 10),
        ToeicDB.getMeta('dailyNewTracker', { date: getLocalDateKey(), ids: [] })
      ]);
      applyTheme(savedTheme);
      state.dailyNewLimit = normalizeDailyLimit(savedLimit);
      state.dailyNewTracker = savedTracker;
      ensureDailyTrackerFresh();
      $('import-json-text').value = '';
      showToast('學習進度已成功還原！');
      renderHome();
    } catch (_) {
      showToast('還原失敗：JSON 格式錯誤');
    }
  }

  async function handleResetProgress() {
    const confirmed = window.confirm(`確定要重置所有 ${state.vocab.length} 個單字的熟練度、排程與錯題紀錄嗎？此動作無法復原。`);
    if (!confirmed) return;
    await ToeicDB.resetProgress();
    state.progressMap = {};
    state.dailyNewTracker = { date: getLocalDateKey(), ids: [] };
    await ToeicDB.setMeta('dailyNewTracker', state.dailyNewTracker);
    showToast('已重置所有學習進度');
    renderHome();
    renderSettings();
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

    // Daily new word limit switchers (synced across Home & Settings)
    document.querySelectorAll('[data-daily-limit]').forEach((btn) => {
      btn.addEventListener('click', () => setDailyNewLimit(btn.dataset.dailyLimit));
    });

    // Practice scope & count selectors on Home
    document.querySelectorAll('[data-practice-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.practiceScope = normalizePracticeScope(btn.dataset.practiceScope);
        ToeicDB.setMeta('practiceScope', state.practiceScope);
        syncPracticeConfigUI();
      });
    });

    document.querySelectorAll('[data-practice-count]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const num = Number(btn.dataset.practiceCount);
        state.practiceCount = num === 15 || num === 20 ? num : 10;
        ToeicDB.setMeta('practiceCount', state.practiceCount);
        syncPracticeConfigUI();
      });
    });

    // Home entries
    $('btn-go-flashcard').addEventListener('click', () => startFlashcardSession(false));
    $('btn-go-mode-en2zh').addEventListener('click', () => startPracticeSession('en2zh'));
    $('btn-go-mode-listening').addEventListener('click', () => startPracticeSession('listening'));
    $('btn-go-mode-collocation').addEventListener('click', () => startPracticeSession('collocation'));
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

    // Reinforcement Practice interactions (Modes A / B / C)
    $('btn-pr-en-replay').addEventListener('click', () => {
      const q = state.prQuestions[state.prIndex];
      if (!q) return;
      playAudio(q.item.audio.word_file, q.item.word, q.item.audio.accent);
    });

    $('btn-pr-listen-replay').addEventListener('click', () => {
      const q = state.prQuestions[state.prIndex];
      if (!q) return;
      playPracticeAudioForQuestion(q);
    });

    document.querySelectorAll('[data-listen-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.prListenType = btn.dataset.listenType === 'example' ? 'example' : 'word';
        syncListeningTypeUI();
        const q = state.prQuestions[state.prIndex];
        if (q) playPracticeAudioForQuestion(q);
      });
    });

    $('btn-pr-bottom-replay').addEventListener('click', () => {
      const q = state.prQuestions[state.prIndex];
      if (!q) return;
      if (state.prMode === 'listening') {
        playAudio(q.item.audio.example_file, q.item.example_en, q.item.audio.accent);
      } else {
        playAudio(q.item.audio.word_file, q.item.word, q.item.audio.accent);
      }
    });

    $('btn-pr-next').addEventListener('click', () => {
      state.prIndex += 1;
      if (state.prIndex >= state.prQuestions.length) {
        renderPracticeSummary();
        return;
      }
      renderPracticeQuestion();
      // Synchronous autoplay on Next click for Mode A and Mode B
      if (state.prMode === 'en2zh' || state.prMode === 'listening') {
        playPracticeAudioForQuestion(state.prQuestions[state.prIndex]);
      } else {
        stopAllAudio();
      }
    });

    $('btn-pr-restart').addEventListener('click', () => startPracticeSession(state.prMode));
    $('btn-pr-to-flashcard').addEventListener('click', () => startFlashcardSession(false));
    $('btn-pr-home').addEventListener('click', () => showView('home'));

    // Part 5 interactions (cycles priority -> today -> random)
    $('btn-p5-mode').addEventListener('click', () => {
      const order = ['priority', 'today', 'random'];
      const nextIdx = (order.indexOf(state.p5Mode) + 1) % order.length;
      state.p5Mode = order[nextIdx];
      startPart5Session();
      const toastMap = {
        priority: '已切換為：錯題與到期字優先',
        today: '已切換為：僅今日新字',
        random: '已切換為：全題庫隨機出題'
      };
      showToast(toastMap[state.p5Mode]);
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

    // Load preferences & existing progress cleanly without breaking v1 records
    const [
      savedTheme,
      savedBlind,
      savedLimit,
      savedTracker,
      savedScope,
      savedCount,
      progressMap,
      persistStatus
    ] = await Promise.all([
      ToeicDB.getMeta('theme', 'dark'),
      ToeicDB.getMeta('blindMode', false),
      ToeicDB.getMeta('dailyNewLimit', 10),
      ToeicDB.getMeta('dailyNewTracker', { date: getLocalDateKey(), ids: [] }),
      ToeicDB.getMeta('practiceScope', 'today'),
      ToeicDB.getMeta('practiceCount', 10),
      ToeicDB.getAllProgress(),
      ToeicDB.requestPersistence()
    ]);

    applyTheme(savedTheme);
    state.blindMode = Boolean(savedBlind);
    state.dailyNewLimit = normalizeDailyLimit(savedLimit);
    state.dailyNewTracker = savedTracker;
    ensureDailyTrackerFresh();
    state.practiceScope = normalizePracticeScope(savedScope);
    state.practiceCount = savedCount === 15 || savedCount === 20 ? savedCount : 10;
    state.progressMap = progressMap;
    state.persistStatus = persistStatus;
    state.lastSeenMap = loadLastSeenMap();

    // Load TOEIC dataset via relative path
    const response = await fetch('./data/vocab.json');
    if (!response.ok) {
      throw new Error(`無法載入題庫 (${response.status})`);
    }
    const rawData = await response.json();
    state.vocab = Array.isArray(rawData) ? rawData : rawData.words || [];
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
