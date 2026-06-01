// ============================================================
// CONTENT SCRIPT — DOM Interaction with ChatGPT
// ============================================================

(function () {
    'use strict';
  
    // ─── Guard: Only run once ──────────────────────────────────
    if (window.__chatgptAutomatorLoaded) return;
    window.__chatgptAutomatorLoaded = true;
  
    // ─── State ────────────────────────────────────────────────
    let currentJob = null;
    let pollingInterval = null;
    let timeoutHandle = null;
    let generationStartTime = null;
    let lastKnownImageCount = 0;
  
    // ─── Policy violation patterns ────────────────────────────
    const POLICY_PATTERNS = [
      "i'm sorry",
      "i can't create",
      "i cannot create",
      "i'm unable to",
      "i cannot generate",
      "violates our",
      "content policy",
      "against our policy",
      "i'm not able to",
      "against content",
      "not appropriate",
      "harmful content",
      "i can't assist",
      "i cannot assist",
      "i won't be able",
    ];
  
    const ERROR_PATTERNS = [
      "something went wrong",
      "try again",
      "error generating",
      "generation failed",
      "network error",
    ];
  
    // ─── DOM Selectors (ChatGPT UI — updated selectors) ───────
    const SELECTORS = {
      // Prompt input area
      promptEditor: [
        '#prompt-textarea',
        'div[contenteditable="true"][data-id="root"]',
        'div[contenteditable="true"]',
        'textarea[placeholder]',
      ],
      // Send button
      sendButton: [
        'button[data-testid="send-button"]',
        'button[aria-label="Send prompt"]',
        'button[aria-label="Send message"]',
        '[data-testid="fruitjuice-send-button"]',
        'button.btn-primary',
      ],
      // Stop generating button
      stopButton: [
        'button[aria-label="Stop streaming"]',
        'button[data-testid="stop-button"]',
      ],
      // Response messages container
      messageContainer: [
        '[data-message-author-role="assistant"]',
        '.agent-turn',
        '[data-testid^="conversation-turn"]',
      ],
      // Images inside response
      responseImage: [
        '[data-message-author-role="assistant"] img[src*="oaiusercontent"]',
        '[data-message-author-role="assistant"] img[src*="blob:"]',
        '.agent-turn img[src*="oaiusercontent"]',
        '.agent-turn img[src*="blob"]',
        '[data-message-author-role="assistant"] img:not([src*="avatar"])',
      ],
      // New chat button
      newChatButton: [
        'a[href="/"]',
        'nav a[href="/"]',
        'button[aria-label="New chat"]',
        '[data-testid="create-new-chat-button"]',
      ],
      // Loading / generating indicator
      generatingIndicator: [
        '.result-streaming',
        '[data-testid="stop-button"]',
        'button[aria-label="Stop streaming"]',
        '.animate-spin',
      ],
    };
  
    // ─── Utility: Try multiple selectors ──────────────────────
    function querySelector(selectors) {
      if (typeof selectors === 'string') return document.querySelector(selectors);
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) return el;
      }
      return null;
    }
  
    function querySelectorAll(selectors) {
      if (typeof selectors === 'string') return [...document.querySelectorAll(selectors)];
      for (const sel of selectors) {
        const els = [...document.querySelectorAll(sel)];
        if (els.length > 0) return els;
      }
      return [];
    }
  
    // ─── DOM Helpers ──────────────────────────────────────────
    function getPromptInput() {
      return querySelector(SELECTORS.promptEditor);
    }
  
    function getSendButton() {
      return querySelector(SELECTORS.sendButton);
    }
  
    function isGenerating() {
      return !!querySelector(SELECTORS.generatingIndicator);
    }
  
    function getLastAssistantMessage() {
      const messages = querySelectorAll(SELECTORS.messageContainer);
      return messages.length > 0 ? messages[messages.length - 1] : null;
    }
  
    function getImagesFromLastMessage() {
      const last = getLastAssistantMessage();
      if (!last) return [];
  
      // Look for images
      const imgs = [...last.querySelectorAll('img')].filter(img => {
        const src = img.src || '';
        const alt = img.alt || '';
        // Exclude avatars, icons, UI elements
        if (img.width < 50 || img.height < 50) return false;
        if (src.includes('avatar') || src.includes('icon') || src.includes('logo')) return false;
        if (src.startsWith('data:image/svg')) return false;
        return src.includes('oaiusercontent') || src.includes('blob:') || src.includes('https://') && img.naturalWidth > 100;
      });
  
      return imgs;
    }
  
    function getLastMessageText() {
      const last = getLastAssistantMessage();
      if (!last) return '';
      return last.innerText || last.textContent || '';
    }
  
    function detectPolicyViolation(text) {
      const lower = text.toLowerCase();
      return POLICY_PATTERNS.some(p => lower.includes(p));
    }
  
    function detectError(text) {
      const lower = text.toLowerCase();
      return ERROR_PATTERNS.some(p => lower.includes(p));
    }
  
    // ─── Type into prompt area ─────────────────────────────────
    async function typePrompt(text) {
      const input = getPromptInput();
      if (!input) throw new Error('Prompt input not found');
  
      // Focus
      input.click();
      input.focus();
      await sleep(300);
  
      // Clear existing content
      if (input.tagName === 'TEXTAREA') {
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        nativeInputValueSetter.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(200);
        nativeInputValueSetter.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (input.contentEditable === 'true') {
        // ContentEditable div
        input.innerHTML = '';
        input.focus();
        await sleep(100);
  
        // Use execCommand for better compatibility
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
        await sleep(100);
  
        // Insert text
        document.execCommand('insertText', false, text);
  
        // Trigger React synthetic events
        input.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
      }
  
      await sleep(500);
      return true;
    }
  
    // ─── Submit prompt ────────────────────────────────────────
    async function submitPrompt() {
      const sendBtn = getSendButton();
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
        return true;
      }
  
      // Fallback: Enter key
      const input = getPromptInput();
      if (input) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
        return true;
      }
  
      throw new Error('Send button not found');
    }
  
    // ─── Wait for generation to complete ─────────────────────
    function waitForGenerationComplete(jobId, timeout) {
      return new Promise((resolve) => {
        let settled = false;
        let pollCount = 0;
        const POLL_INTERVAL = 1500;
        const startMessages = querySelectorAll(SELECTORS.messageContainer).length;
  
        function finish(result) {
          if (settled) return;
          settled = true;
          clearInterval(pollingInterval);
          clearTimeout(timeoutHandle);
          pollingInterval = null;
          timeoutHandle = null;
          resolve(result);
        }
  
        // Timeout handler
        timeoutHandle = setTimeout(() => {
          finish({ timeout: true, jobId });
        }, timeout);
  
        // Poll for completion
        pollingInterval = setInterval(() => {
          pollCount++;
  
          // Check if new message appeared
          const currentMessages = querySelectorAll(SELECTORS.messageContainer).length;
          const stillGenerating = isGenerating();
  
          // If generation stopped
          if (!stillGenerating && currentMessages > startMessages) {
            // Give a moment for DOM to fully render
            setTimeout(() => {
              const text = getLastMessageText();
              const images = getImagesFromLastMessage();
  
              if (detectPolicyViolation(text)) {
                finish({ policyViolation: true, jobId });
                return;
              }
  
              if (images.length > 0) {
                // Extract image URLs (convert to blob or use src)
                const imageData = images.map(img => ({
                  url: img.src,
                  width: img.naturalWidth || img.width,
                  height: img.naturalHeight || img.height,
                }));
                finish({ images: imageData, jobId });
                return;
              }
  
              if (detectError(text)) {
                finish({ error: 'generation_error', jobId });
                return;
              }
  
              // Text response without image — might still be generating
              if (pollCount > 10) {
                finish({ error: 'no_image_in_response', jobId });
              }
            }, 2000);
            return;
          }
  
          // Check for policy violation mid-generation
          if (!stillGenerating && currentMessages <= startMessages && pollCount > 5) {
            const text = getLastMessageText();
            if (detectPolicyViolation(text)) {
              finish({ policyViolation: true, jobId });
            }
          }
  
        }, POLL_INTERVAL);
      });
    }
  
    // ─── Open new conversation ────────────────────────────────
    async function openNewConversation() {
      const newChatBtn = querySelector(SELECTORS.newChatButton);
      if (newChatBtn) {
        newChatBtn.click();
        await sleep(2000);
        return true;
      }
      // Fallback: navigate
      window.location.href = 'https://chatgpt.com/';
      await sleep(3000);
      return true;
    }
  
    function sleep(ms) {
      return new Promise(r => setTimeout(r, ms));
    }
  
    // ─── Wait for ChatGPT to be ready ─────────────────────────
    async function waitForChatGPTReady(timeout = 15000) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        const input = getPromptInput();
        if (input) return true;
        await sleep(500);
      }
      return false;
    }
  
    // ─── Message Listener ─────────────────────────────────────
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      switch (msg.type) {
  
        case 'PING':
          sendResponse({ pong: true, ready: !!getPromptInput() });
          break;
  
        case 'SEND_PROMPT': {
          const { jobId, prompt, timeout } = msg;
          currentJob = { jobId, prompt, timeout };
  
          (async () => {
            try {
              // Ensure ChatGPT is ready
              const ready = await waitForChatGPTReady(10000);
              if (!ready) {
                chrome.runtime.sendMessage({
                  type: 'GENERATION_RESULT',
                  jobId,
                  error: 'chatgpt_not_ready',
                });
                sendResponse({ ok: false });
                return;
              }
  
              // Type prompt
              await typePrompt(prompt);
              await sleep(500);
  
              // Submit
              await submitPrompt();
              generationStartTime = Date.now();
  
              // Wait for result
              const result = await waitForGenerationComplete(jobId, timeout);
  
              // Send result back to background
              chrome.runtime.sendMessage({
                type: 'GENERATION_RESULT',
                jobId,
                ...result,
              });
  
              sendResponse({ ok: true });
            } catch (err) {
              chrome.runtime.sendMessage({
                type: 'GENERATION_RESULT',
                jobId,
                error: err.message,
              });
              sendResponse({ ok: false, error: err.message });
            }
          })();
  
          return true; // async
        }
  
        case 'NEW_CONVERSATION':
          openNewConversation().then(() => sendResponse({ ok: true }));
          return true;
  
        case 'CHECK_READY':
          sendResponse({ ready: !!getPromptInput() });
          break;
      }
  
      return true;
    });
  
    // ─── Detect page reload during generation ─────────────────
    window.addEventListener('beforeunload', () => {
      if (currentJob) {
        chrome.runtime.sendMessage({ type: 'PAGE_RELOADED', jobId: currentJob?.jobId });
      }
    });
  
    // ─── Observe URL changes (SPA navigation) ─────────────────
    let lastUrl = location.href;
    new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        chrome.runtime.sendMessage({ type: 'PAGE_NAVIGATED', url: location.href }).catch(() => {});
      }
    }).observe(document, { subtree: true, childList: true });
  
    console.log('[ChatGPT Automator] Content script loaded ✅');
  })();