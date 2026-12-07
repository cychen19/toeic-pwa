/**
 * IndexedDB Persistence Layer for TOEIC Offline PWA
 * Stores per-word SRS progress and user preferences cleanly on-device.
 */
(function (global) {
  'use strict';

  const DB_NAME = 'toeic_pwa_db';
  const DB_VERSION = 1;
  const STORE_PROGRESS = 'progress';
  const STORE_META = 'meta';

  let dbInstance = null;

  function open() {
    if (dbInstance) return Promise.resolve(dbInstance);
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_PROGRESS)) {
          db.createObjectStore(STORE_PROGRESS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        dbInstance = request.result;
        dbInstance.onversionchange = () => {
          dbInstance.close();
          dbInstance = null;
        };
        resolve(dbInstance);
      };

      request.onerror = () => reject(request.error);
    });
  }

  function createDefaultProgress(id) {
    return {
      id,
      repetitions: 0,
      interval: 0,
      easeFactor: 2.5,
      dueAt: 0,
      wrongCount: 0,
      lastReviewedAt: null,
      status: 'new'
    };
  }

  async function getProgress(id) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROGRESS, 'readonly');
      const req = tx.objectStore(STORE_PROGRESS).get(id);
      req.onsuccess = () => resolve(req.result || createDefaultProgress(id));
      req.onerror = () => reject(req.error);
    });
  }

  async function getAllProgress() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROGRESS, 'readonly');
      const req = tx.objectStore(STORE_PROGRESS).getAll();
      req.onsuccess = () => {
        const map = {};
        for (const row of req.result || []) {
          map[row.id] = row;
        }
        resolve(map);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function saveProgress(record) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROGRESS, 'readwrite');
      tx.objectStore(STORE_PROGRESS).put(record);
      tx.oncomplete = () => resolve(record);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getMeta(key, defaultValue = null) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : defaultValue);
      req.onerror = () => reject(req.error);
    });
  }

  async function getAllMeta() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).getAll();
      req.onsuccess = () => {
        const obj = {};
        for (const row of req.result || []) {
          obj[row.key] = row.value;
        }
        resolve(obj);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function setMeta(key, value) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put({ key, value });
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function exportBackup() {
    const [progress, meta] = await Promise.all([getAllProgress(), getAllMeta()]);
    return {
      app: 'toeic-pwa',
      version: 1,
      exportedAt: new Date().toISOString(),
      progress,
      meta
    };
  }

  async function importBackup(payload) {
    if (!payload || typeof payload !== 'object' || typeof payload.progress !== 'object') {
      throw new Error('JSON 格式不正確，缺少 progress 欄位');
    }

    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_PROGRESS, STORE_META], 'readwrite');
      const progressStore = tx.objectStore(STORE_PROGRESS);
      const metaStore = tx.objectStore(STORE_META);

      progressStore.clear();
      for (const [id, rec] of Object.entries(payload.progress)) {
        if (!rec || typeof rec !== 'object') continue;
        progressStore.put({
          id: rec.id || id,
          repetitions: Number(rec.repetitions) || 0,
          interval: Number(rec.interval) || 0,
          easeFactor: Math.max(1.3, Number(rec.easeFactor) || 2.5),
          dueAt: Number(rec.dueAt) || 0,
          wrongCount: Number(rec.wrongCount) || 0,
          lastReviewedAt: rec.lastReviewedAt || null,
          status: rec.status || 'new'
        });
      }

      if (payload.meta && typeof payload.meta === 'object') {
        for (const [key, value] of Object.entries(payload.meta)) {
          metaStore.put({ key, value });
        }
      }

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function resetProgress() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROGRESS, 'readwrite');
      tx.objectStore(STORE_PROGRESS).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function requestPersistence() {
    if (!navigator.storage || typeof navigator.storage.persist !== 'function') {
      return { supported: false, persisted: false };
    }
    try {
      const already =
        typeof navigator.storage.persisted === 'function'
          ? await navigator.storage.persisted()
          : false;
      if (already) return { supported: true, persisted: true };
      const granted = await navigator.storage.persist();
      return { supported: true, persisted: Boolean(granted) };
    } catch (_) {
      return { supported: true, persisted: false };
    }
  }

  global.ToeicDB = {
    open,
    createDefaultProgress,
    getProgress,
    getAllProgress,
    saveProgress,
    getMeta,
    setMeta,
    exportBackup,
    importBackup,
    resetProgress,
    requestPersistence
  };
})(window);
