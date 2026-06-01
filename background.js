// ============================================================
// BACKGROUND SERVICE WORKER — Queue Manager & State Machine
// ============================================================

import { Logger } from './logger.js';

// ─── Constants ───────────────────────────────────────────────
const MAX_RETRIES = 3;
const PROMPT_TIMEOUT_DEFAULT = 120000; // 120s
const PAGE_RECOVER_TIMEOUT = 30000;    // 30s
const CHATGPT_URL = 'https://chatgpt.com/';

// ─── State ───────────────────────────────────────────────────
let state = {
  running: false,
  paused: false,
  queue: [],           // Array of JobItem
  currentIndex: -1,
  config: {
    downloadFolder: 'ChatGPT_Images',
    promptTimeout: PROMPT_TIMEOUT_DEFAULT,
    multiImageStrategy: 'first', // 'first' | 'all' | 'regenerate'
    retryWithSuffix: true,
  },
  stats: {
    total: 0,
    success: 0,
    failed: 0,
    skipped_policy: 0,
    multi_image: 0,
    retried: 0,
  },
  chatGptTabId: null,
  sessionLog: [],
};

// ─── Job Item Factory ─────────────────────────────────────────
function createJob(prompt, index) {
  return {
    id: index,
    prompt,
    status: 'pending',   // pending | running | success | failed | skipped
    retryCount: 0,
    skipReason: null,
    downloadedFiles: [],
    error: null,
    startedAt: null,
    completedAt: null,
  };
}

// ─── Helpers ──────────────────────────────────────────────────
function broadcastState() {
  const summary = {
    running: state.running,
    paused: state.paused,
    currentIndex: state.currentIndex,
    queue: state.queue.map(j => ({
      id: j.id,
      prompt: j.prompt.substring(0, 60) + (j.prompt.length > 60 ? '...' : ''),
      status: j.status,
      retryCount: j.retryCount,
      skipReason: j.skipReason,
      downloadedFiles: j.downloadedFiles,
    })),
    stats: state.stats,
  };
  chrome.runtime.sendMessage({ type: 'STATE_UPDATE', payload: summary }).catch(() => {});
}

async function getOrCreateChatGptTab() {
  // Try existing tab
  if (state.chatGptTabId) {
    try {
      const tab = await chrome.tabs.get(state.chatGptTabId);
      if (tab && (tab.url.includes('chatgpt.com') || tab.url.includes('chat.openai.com'))) {
        return state.chatGptTabId;
      }
    } catch (_) {}
  }

  // Find existing ChatGPT tab
  const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'] });
  if (tabs.length > 0) {
    state.chatGptTabId = tabs[0].id;
    return state.chatGptTabId;
  }

  // Create new tab
  const tab = await chrome.tabs.create({ url: CHATGPT_URL, active: true });
  state.chatGptTabId = tab.id;
  // Wait for page to load
  await waitForTabReady(tab.id, 15000);
  return state.chatGptTabId;
}

function waitForTabReady(tabId, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = setInterval(async () => {
      if (Date.now() - start > timeout) {
        clearInterval(check);
        reject(new Error('Tab load timeout'));
        return;
      }
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status === 'complete') {
          clearInterval(check);
          setTimeout(resolve, 1500); // Extra buffer for JS hydration
        }
      } catch (_) {
        clearInterval(check);
        reject(new Error('Tab not found'));
      }
    }, 500);
  });
}

function sendToContent(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message);
}

// ─── Main Queue Runner ────────────────────────────────────────
async function runQueue() {
  Logger.log('Queue started');

  while (state.currentIndex < state.queue.length - 1) {
    if (!state.running) break;

    // Pause handling
    while (state.paused && state.running) {
      await sleep(500);
    }
    if (!state.running) break;

    state.currentIndex++;
    const job = state.queue[state.currentIndex];

    if (job.status === 'skipped' || job.status === 'success') {
      broadcastState();
      continue;
    }

    await processJob(job);
    broadcastState();
  }

  if (state.running) {
    state.running = false;
    await exportReport();
    broadcastState();
    Logger.log('Queue completed');
    chrome.runtime.sendMessage({ type: 'QUEUE_COMPLETE', payload: state.stats }).catch(() => {});
  }
}

async function processJob(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  broadcastState();

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (!state.running) return;

    Logger.log(`Job #${job.id} — attempt ${attempt + 1}/${MAX_RETRIES + 1}`);

    try {
      const tabId = await getOrCreateChatGptTab();
      await ensureContentScriptReady(tabId);

      // Build prompt with retry suffix if configured
      let promptToSend = job.prompt;
      if (attempt === 1 && state.config.retryWithSuffix) {
        promptToSend += ', high quality, detailed illustration';
      } else if (attempt === 2) {
        // New conversation on attempt 3
        await sendToContent(tabId, { type: 'NEW_CONVERSATION' });
        await sleep(2000);
        promptToSend = job.prompt;
      }

      const result = await sendPromptAndWait(tabId, job, promptToSend);

      if (result.success) {
        job.status = 'success';
        job.completedAt = Date.now();
        job.downloadedFiles = result.files;
        state.stats.success++;
        if (result.multiImage) state.stats.multi_image++;
        Logger.log(`Job #${job.id} ✅ success — files: ${result.files.join(', ')}`);
        return;
      }

      if (result.policyViolation) {
        job.status = 'skipped';
        job.skipReason = 'policy_violation';
        state.stats.skipped_policy++;
        Logger.log(`Job #${job.id} 🚫 policy violation`);
        return;
      }

      // Retriable failure
      job.retryCount++;
      state.stats.retried++;
      Logger.log(`Job #${job.id} ⚠️ retrying — reason: ${result.error}`);
      await sleep(3000);

    } catch (err) {
      Logger.error(`Job #${job.id} exception: ${err.message}`);
      job.retryCount++;
      state.stats.retried++;

      // Tab might have crashed — try to recover
      if (err.message.includes('No tab') || err.message.includes('Cannot access')) {
        Logger.log('Tab lost — attempting recovery...');
        state.chatGptTabId = null;
        await sleep(5000);
      } else {
        await sleep(3000);
      }
    }
  }

  // All retries exhausted
  job.status = 'failed';
  job.completedAt = Date.now();
  state.stats.failed++;
  Logger.log(`Job #${job.id} ❌ failed after ${MAX_RETRIES + 1} attempts`);
}

async function sendPromptAndWait(tabId, job, prompt) {
  const timeout = state.config.promptTimeout;
  const multiStrategy = state.config.multiImageStrategy;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve({ success: false, error: 'timeout' });
    }, timeout + 5000);

    function cleanup() {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(listener);
    }

    function listener(msg) {
      if (msg.type !== 'GENERATION_RESULT' || msg.jobId !== job.id) return;
      cleanup();

      if (msg.policyViolation) {
        resolve({ success: false, policyViolation: true });
        return;
      }

      if (msg.timeout || msg.error) {
        resolve({ success: false, error: msg.error || 'timeout' });
        return;
      }

      if (msg.images && msg.images.length > 0) {
        const isMulti = msg.images.length > 1;
        let imagesToDownload = msg.images;

        if (isMulti) {
          if (multiStrategy === 'first') {
            imagesToDownload = [msg.images[0]];
          } else if (multiStrategy === 'regenerate') {
            resolve({ success: false, error: 'multi_image_regenerate' });
            return;
          }
          // 'all' → keep all
        }

        downloadImages(imagesToDownload, job).then(files => {
          resolve({ success: true, files, multiImage: isMulti });
        });
        return;
      }

      resolve({ success: false, error: 'no_images_detected' });
    }

    chrome.runtime.onMessage.addListener(listener);

    // Send prompt to content script
    sendToContent(tabId, {
      type: 'SEND_PROMPT',
      jobId: job.id,
      prompt,
      timeout,
    }).catch(err => {
      cleanup();
      resolve({ success: false, error: err.message });
    });
  });
}

async function downloadImages(images, job) {
  const folder = state.config.downloadFolder;
  const files = [];

  for (let i = 0; i < images.length; i++) {
    const imgData = images[i];
    const paddedId = String(job.id + 1).padStart(3, '0');
    const slug = job.prompt
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .substring(0, 40);
    const suffix = images.length > 1 ? `_${i + 1}` : '';
    const filename = `${folder}/${paddedId}_${slug}${suffix}.png`;

    try {
      const downloadId = await chrome.downloads.download({
        url: imgData.url,
        filename,
        saveAs: false,
      });
      files.push(filename);
      Logger.log(`Downloaded: ${filename} (id: ${downloadId})`);
    } catch (err) {
      Logger.error(`Download failed for ${filename}: ${err.message}`);
    }
  }

  return files;
}

async function ensureContentScriptReady(tabId) {
  // Ping content script with retry
  for (let i = 0; i < 5; i++) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
      if (response && response.pong) return;
    } catch (_) {}

    // Inject script if not ready
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js'],
      });
    } catch (_) {}
    await sleep(1500);
  }
  throw new Error('Content script not responding');
}

async function exportReport() {
  const report = {
    generated_at: new Date().toISOString(),
    stats: state.stats,
    details: state.queue.map(j => ({
      index: j.id + 1,
      prompt: j.prompt,
      status: j.status,
      retryCount: j.retryCount,
      skipReason: j.skipReason,
      downloadedFiles: j.downloadedFiles,
      duration_ms: j.completedAt && j.startedAt ? j.completedAt - j.startedAt : null,
    })),
    log: Logger.getLog(),
  };

  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);

  await chrome.downloads.download({
    url,
    filename: `${state.config.downloadFolder}/report_${Date.now()}.json`,
    saveAs: false,
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── Message Handlers ─────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {

    case 'START_QUEUE': {
      if (state.running) { sendResponse({ ok: false, reason: 'already_running' }); return; }

      const { prompts, config } = msg.payload;
      state.queue = prompts.map((p, i) => createJob(p, i));
      state.currentIndex = -1;
      state.running = true;
      state.paused = false;
      state.config = { ...state.config, ...config };
      state.stats = { total: prompts.length, success: 0, failed: 0, skipped_policy: 0, multi_image: 0, retried: 0 };
      Logger.clear();

      broadcastState();
      runQueue();
      sendResponse({ ok: true });
      break;
    }

    case 'PAUSE_QUEUE':
      state.paused = true;
      broadcastState();
      sendResponse({ ok: true });
      break;

    case 'RESUME_QUEUE':
      state.paused = false;
      broadcastState();
      sendResponse({ ok: true });
      break;

    case 'STOP_QUEUE':
      state.running = false;
      state.paused = false;
      broadcastState();
      sendResponse({ ok: true });
      break;

    case 'RETRY_JOB': {
      const job = state.queue.find(j => j.id === msg.jobId);
      if (job) {
        job.status = 'pending';
        job.retryCount = 0;
        job.error = null;
      }
      sendResponse({ ok: true });
      break;
    }

    case 'GET_STATE':
      sendResponse({ state: {
        running: state.running,
        paused: state.paused,
        currentIndex: state.currentIndex,
        queue: state.queue.map(j => ({
          id: j.id,
          prompt: j.prompt.substring(0, 60) + (j.prompt.length > 60 ? '...' : ''),
          status: j.status,
          retryCount: j.retryCount,
          skipReason: j.skipReason,
        })),
        stats: state.stats,
      }});
      break;

    case 'UPDATE_CONFIG':
      state.config = { ...state.config, ...msg.config };
      sendResponse({ ok: true });
      break;

    case 'GENERATION_RESULT':
      // Forwarded from content script — handled in sendPromptAndWait listener
      break;

    case 'PAGE_RELOADED':
      Logger.log(`ChatGPT page reloaded on tab ${_sender.tab?.id}`);
      break;
  }

  return true; // Keep channel open for async
});

// ─── Tab monitoring ───────────────────────────────────────────
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === state.chatGptTabId) {
    state.chatGptTabId = null;
    Logger.log('ChatGPT tab was closed');
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === state.chatGptTabId && changeInfo.status === 'loading') {
    Logger.log('ChatGPT tab is reloading...');
  }
});