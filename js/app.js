import {
  MAX_URL_LENGTH,
  estimateUrlLength,
  getUrlTier,
  normalizePassword,
  validatePayload
} from './crypto.js';
import { encryptAsync, decryptAsync } from './crypto-client.js';

const EL = {
  logoLink: document.getElementById('logo-link'),

  urlMeter: document.getElementById('url-meter'),
  urlMeterTrack: document.getElementById('url-meter-track'),
  urlTierTip: document.getElementById('url-tier-tip'),
  urlCounter: document.getElementById('url-counter'),
  compressionNote: document.getElementById('compression-note'),

  encryptSection: document.getElementById('encrypt-section'),
  encryptText: document.getElementById('encrypt-text'),
  composeKey: document.getElementById('compose-key'),
  toggleComposeKey: document.getElementById('toggle-compose-key'),
  encryptSubmit: document.getElementById('encrypt-submit'),
  encryptStatus: document.getElementById('encrypt-status'),

  decryptSection: document.getElementById('decrypt-section'),
  shareStrip: document.getElementById('share-strip'),
  shareUrl: document.getElementById('share-url'),
  copyLinkBtn: document.getElementById('copy-link'),
  shareStatus: document.getElementById('share-status'),

  lockedPanel: document.getElementById('locked-panel'),
  unlockKey: document.getElementById('unlock-key'),
  toggleUnlockKey: document.getElementById('toggle-unlock-key'),
  decryptSubmit: document.getElementById('decrypt-submit'),
  decryptStatus: document.getElementById('decrypt-status'),

  unlockedPanel: document.getElementById('unlocked-panel'),
  decryptText: document.getElementById('decrypt-text'),
  copyTextBtn: document.getElementById('copy-text'),
  copyLinkUnlockedBtn: document.getElementById('copy-link-unlocked'),
  decryptPlaintextStats: document.getElementById('decrypt-plaintext-stats'),
  unlockedStatus: document.getElementById('unlocked-status'),

  errorSection: document.getElementById('error-section'),
  errorMessage: document.getElementById('error-message')
};

const DEFAULT_ENCRYPT_HINT = 'Key is never included in the URL.';
const DEFAULT_METER_TIP = '2k SMS/QR · 8k chat · 32k browser';

// Monotonic sequence counters (estimateSeq, encryptSeq, decryptSeq) discard stale
// async completions whenever the user edits input or switches views mid-operation.
const state = {
  estimateTimer: null,
  estimateSeq: 0,
  lastEstimatedUrlLength: 0,
  isEncrypting: false,
  encryptSeq: 0,

  currentPayload: '',
  decryptedPlaintext: '',
  isDecrypting: false,
  decryptSeq: 0
};

const copyTimers = new WeakMap();

window.addEventListener('hashchange', () => {
  routeFromHash();
});

// Re-lock an unlocked paste if the user re-navigates to the exact same URL (e.g. pressing
// Enter in the address bar). Paired with the trailing-slash hash rewrite in runDecrypt().
window.navigation?.addEventListener?.('navigate', (event) => {
  if (event.navigationType === 'traverse' || EL.unlockedPanel.hidden) return;
  let destUrl;
  try {
    destUrl = new URL(event.destination.url);
  } catch {
    return;
  }
  if (destUrl.origin + destUrl.pathname !== getBaseUrl()) return;
  if (destUrl.hash !== window.location.hash) return;
  const destPayload = parseHashPayload(destUrl.hash);
  if (destPayload && destPayload === state.currentPayload) {
    openDecryptMode(destPayload, { justEncrypted: false });
  }
});

function getBaseUrl() {
  return window.location.origin + window.location.pathname;
}

function parseHashPayload(hash) {
  const raw = hash.slice(1).trim();
  // Strip the trailing '/' appended on unlock (see runDecrypt).
  if (raw.length > 1 && raw.endsWith('/')) {
    return raw.slice(0, -1);
  }
  return raw;
}

function getHashPayload() {
  return parseHashPayload(window.location.hash);
}

function routeFromHash() {
  const payload = getHashPayload();
  if (payload) {
    openDecryptMode(payload, { justEncrypted: false });
  } else {
    openEncryptMode();
  }
}

function setStatus(el, message = '', { error = false, hideWhenEmpty = false } = {}) {
  el.textContent = message;
  el.toggleAttribute('data-error', error);
  if (hideWhenEmpty) {
    el.hidden = !message;
  }
}

function bindStaticListeners() {
  EL.logoLink.addEventListener('click', (e) => {
    e.preventDefault();
    clearSensitiveFields();
    if (window.location.hash) {
      window.history.pushState(null, '', window.location.pathname);
    }
    openEncryptMode();
  });

  setupKeyToggle(EL.composeKey, EL.toggleComposeKey);
  setupKeyToggle(EL.unlockKey, EL.toggleUnlockKey);

  // Compose listeners
  EL.encryptText.addEventListener('input', () => {
    const hasText = EL.encryptText.value.length > 0;
    if (!hasText) {
      resetUrlMeter();
      updateEncryptSubmitState();
      return;
    }

    if (state.estimateTimer) clearTimeout(state.estimateTimer);
    state.estimateTimer = setTimeout(() => {
      refreshUrlEstimate(EL.encryptText.value);
    }, 60);
    updateEncryptSubmitState();
  });

  EL.encryptText.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !EL.encryptSubmit.disabled) {
      e.preventDefault();
      handleEncryptSubmit();
    }
  });

  EL.composeKey.addEventListener('input', () => {
    updateEncryptSubmitState();
  });

  EL.composeKey.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!EL.encryptSubmit.disabled) {
        handleEncryptSubmit();
      }
    }
  });

  EL.encryptSubmit.addEventListener('click', () => {
    handleEncryptSubmit();
  });

  // Decrypt listeners
  EL.unlockKey.addEventListener('input', () => {
    if (EL.decryptStatus.textContent) {
      setStatus(EL.decryptStatus);
    }
  });

  EL.unlockKey.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runDecrypt();
    }
  });

  EL.decryptSubmit.addEventListener('click', () => {
    runDecrypt();
  });

  EL.shareUrl.addEventListener('click', () => {
    EL.shareUrl.select();
  });

  EL.copyLinkBtn.addEventListener('click', () => {
    if (!state.currentPayload) return;
    copyToClipboard(`${getBaseUrl()}#${state.currentPayload}`, EL.copyLinkBtn, 'Copied', EL.shareStatus);
  });

  EL.copyLinkUnlockedBtn.addEventListener('click', () => {
    if (!state.currentPayload) return;
    copyToClipboard(`${getBaseUrl()}#${state.currentPayload}`, EL.copyLinkUnlockedBtn, 'Copied', EL.unlockedStatus);
  });

  EL.copyTextBtn.addEventListener('click', () => {
    if (!state.decryptedPlaintext) return;
    copyToClipboard(state.decryptedPlaintext, EL.copyTextBtn, 'Copied', EL.unlockedStatus);
  });
}

function setupKeyToggle(inputEl, toggleEl) {
  toggleEl.addEventListener('click', () => {
    const show = inputEl.type === 'password';
    inputEl.type = show ? 'text' : 'password';
    toggleEl.textContent = show ? 'Hide' : 'Show';
    toggleEl.setAttribute('aria-label', show ? 'Hide key' : 'Show key');
    toggleEl.setAttribute('aria-pressed', String(show));
    inputEl.focus();
  });
}

function resetKeyMask(inputEl, toggleEl) {
  inputEl.type = 'password';
  toggleEl.textContent = 'Show';
  toggleEl.setAttribute('aria-label', 'Show key');
  toggleEl.setAttribute('aria-pressed', 'false');
}

function clearSensitiveFields() {
  EL.encryptText.value = '';
  EL.composeKey.value = '';
  EL.decryptText.value = '';
  EL.unlockKey.value = '';
  state.decryptedPlaintext = '';
  state.currentPayload = '';
  resetKeyMask(EL.composeKey, EL.toggleComposeKey);
  resetKeyMask(EL.unlockKey, EL.toggleUnlockKey);
}

function openEncryptMode() {
  state.encryptSeq++;
  state.isEncrypting = false;
  state.decryptSeq++;
  state.isDecrypting = false;
  state.decryptedPlaintext = '';
  state.currentPayload = '';

  EL.urlMeter.hidden = false;
  EL.decryptSection.hidden = true;
  EL.errorSection.hidden = true;
  EL.encryptSection.hidden = false;

  setStatus(EL.encryptStatus, DEFAULT_ENCRYPT_HINT);

  if (EL.encryptText.value.length > 0) {
    refreshUrlEstimate(EL.encryptText.value);
  } else {
    resetUrlMeter();
  }

  updateEncryptSubmitState();
  EL.encryptText.focus();
}

function openDecryptMode(payload, { justEncrypted = false } = {}) {
  if (state.estimateTimer) clearTimeout(state.estimateTimer);
  state.estimateSeq++;
  state.encryptSeq++;
  state.isEncrypting = false;

  const validation = validatePayload(payload);
  if (!validation.valid) {
    showErrorView(validation.error);
    return;
  }

  if (window.location.hash !== `#${payload}`) {
    window.history.replaceState(null, '', `#${payload}`);
  }

  state.currentPayload = payload;
  state.decryptedPlaintext = '';
  state.decryptSeq++;
  state.isDecrypting = false;

  const fullUrl = `${getBaseUrl()}#${payload}`;
  EL.urlMeter.hidden = false;
  renderUrlMeter(fullUrl.length, {
    compressionText: validation.compressed ? '(compressed)' : ''
  });

  EL.encryptSection.hidden = true;
  EL.errorSection.hidden = true;
  EL.decryptSection.hidden = false;

  EL.decryptText.value = '';
  EL.unlockKey.value = '';
  resetKeyMask(EL.unlockKey, EL.toggleUnlockKey);
  EL.decryptSubmit.disabled = false;
  setStatus(EL.decryptStatus);
  setStatus(EL.shareStatus, '', { hideWhenEmpty: true });
  setStatus(EL.unlockedStatus, '', { hideWhenEmpty: true });

  EL.unlockedPanel.hidden = true;
  EL.lockedPanel.hidden = false;

  // Immediately after encrypting, "Copy link" is the primary CTA and "Unlock" steps
  // down to secondary visual weight; when opening an existing link, "Unlock" is primary.
  EL.decryptSubmit.toggleAttribute('data-secondary', justEncrypted);

  if (justEncrypted) {
    EL.shareStrip.hidden = false;
    EL.shareUrl.value = fullUrl;
    EL.copyLinkBtn.focus();
  } else {
    EL.shareStrip.hidden = true;
    EL.unlockKey.focus();
  }
}

function showErrorView(message) {
  state.encryptSeq++;
  state.isEncrypting = false;
  state.decryptSeq++;
  state.isDecrypting = false;
  EL.urlMeter.hidden = true;
  EL.encryptSection.hidden = true;
  EL.decryptSection.hidden = true;
  EL.errorSection.hidden = false;
  EL.errorMessage.textContent = message;
}

// Piecewise non-linear scale: each tier (0–2k, 2k–4k, 4k–8k, 8k–32k) occupies 25% of
// the track width, matching the 25% / 50% / 75% divider positions in style.css.
function computeMeterPercent(urlLength) {
  if (urlLength <= 0) return 0;
  if (urlLength <= 2_000) return (urlLength / 2_000) * 25;
  if (urlLength <= 4_000) return 25 + ((urlLength - 2_000) / 2_000) * 25;
  if (urlLength <= 8_000) return 50 + ((urlLength - 4_000) / 4_000) * 25;
  if (urlLength <= MAX_URL_LENGTH) {
    return 75 + ((urlLength - 8_000) / (MAX_URL_LENGTH - 8_000)) * 25;
  }
  return 100;
}

function resetUrlMeter() {
  state.estimateSeq++;
  state.lastEstimatedUrlLength = 0;
  EL.urlCounter.textContent = `0 / ${MAX_URL_LENGTH.toLocaleString()} URL chars`;
  EL.urlCounter.removeAttribute('data-error');
  EL.compressionNote.hidden = true;
  EL.compressionNote.textContent = '';
  EL.urlMeterTrack.style.setProperty('--progress', '0%');
  EL.urlMeterTrack.dataset.tier = 'idle';
  EL.urlMeterTrack.setAttribute('aria-valuenow', '0');
  EL.urlTierTip.textContent = DEFAULT_METER_TIP;
  EL.urlTierTip.removeAttribute('data-error');
}

function renderUrlMeter(urlLength, { compressionText = '' } = {}) {
  const tier = getUrlTier(urlLength);
  const pct = computeMeterPercent(urlLength);
  const isOverflow = urlLength > MAX_URL_LENGTH;

  EL.urlCounter.textContent = `${urlLength.toLocaleString()} / ${MAX_URL_LENGTH.toLocaleString()} URL chars`;
  EL.urlCounter.toggleAttribute('data-error', isOverflow);

  if (compressionText) {
    EL.compressionNote.textContent = compressionText;
    EL.compressionNote.hidden = false;
  } else {
    EL.compressionNote.hidden = true;
    EL.compressionNote.textContent = '';
  }

  EL.urlMeterTrack.style.setProperty('--progress', `${pct.toFixed(2)}%`);
  EL.urlMeterTrack.dataset.tier = tier.id;
  EL.urlMeterTrack.setAttribute('aria-valuenow', String(Math.min(urlLength, MAX_URL_LENGTH)));

  EL.urlTierTip.toggleAttribute('data-error', isOverflow);
  if (isOverflow) {
    const overBy = urlLength - MAX_URL_LENGTH;
    EL.urlTierTip.textContent = `Over 32k limit (+${overBy.toLocaleString()} chars)`;
  } else {
    EL.urlTierTip.textContent = tier.tip;
  }
}

async function refreshUrlEstimate(text) {
  const seq = ++state.estimateSeq;
  try {
    const est = await estimateUrlLength(text, getBaseUrl());
    if (seq !== state.estimateSeq) return;

    state.lastEstimatedUrlLength = est.urlLength;
    renderUrlMeter(est.urlLength, {
      compressionText:
        est.compressed && est.savedPercent > 0 ? `(${est.savedPercent}% compressed)` : ''
    });

    updateEncryptSubmitState();
  } catch (err) {
    if (seq !== state.estimateSeq) return;
    setStatus(EL.encryptStatus, `Error: ${err.message}`, { error: true });
  }
}

function updateEncryptSubmitState() {
  const hasText = EL.encryptText.value.length > 0;
  const hasKey = normalizePassword(EL.composeKey.value).length > 0;
  const withinLimit = state.lastEstimatedUrlLength <= MAX_URL_LENGTH;
  EL.encryptSubmit.disabled = state.isEncrypting || !(hasText && hasKey && withinLimit);
}

async function handleEncryptSubmit() {
  const plaintext = EL.encryptText.value;
  const key = EL.composeKey.value;
  if (!plaintext || normalizePassword(key).length === 0 || state.isEncrypting) return;

  const seq = ++state.encryptSeq;
  state.isEncrypting = true;
  updateEncryptSubmitState();
  setStatus(EL.encryptStatus, 'Encrypting...');

  try {
    const payload = await encryptAsync(key, plaintext);
    if (seq !== state.encryptSeq) return;
    const fullUrl = `${getBaseUrl()}#${payload}`;
    if (fullUrl.length > MAX_URL_LENGTH) {
      throw new Error(
        `Generated URL (${fullUrl.length.toLocaleString()} chars) exceeds the ${MAX_URL_LENGTH.toLocaleString()}-char limit.`
      );
    }

    window.history.pushState(null, '', `#${payload}`);

    EL.encryptText.value = '';
    EL.composeKey.value = '';
    resetKeyMask(EL.composeKey, EL.toggleComposeKey);
    resetUrlMeter();

    openDecryptMode(payload, { justEncrypted: true });
  } catch (err) {
    if (seq !== state.encryptSeq) return;
    setStatus(EL.encryptStatus, `Error: ${err.message}`, { error: true });
  } finally {
    if (seq === state.encryptSeq) {
      state.isEncrypting = false;
      updateEncryptSubmitState();
    }
  }
}

async function runDecrypt() {
  const key = EL.unlockKey.value;
  if (!state.currentPayload || state.isDecrypting) return;

  if (normalizePassword(key).length === 0) {
    setStatus(EL.decryptStatus, 'Key required.', { error: true });
    EL.unlockKey.focus();
    return;
  }

  const seq = ++state.decryptSeq;
  state.isDecrypting = true;
  EL.decryptSubmit.disabled = true;
  setStatus(EL.decryptStatus, 'Decrypting...');

  try {
    const plaintext = await decryptAsync(key, state.currentPayload);
    if (seq !== state.decryptSeq) return;

    state.decryptedPlaintext = plaintext;
    EL.decryptText.value = plaintext;
    EL.unlockKey.value = '';
    resetKeyMask(EL.unlockKey, EL.toggleUnlockKey);

    const lineCount = plaintext.length === 0 ? 0 : plaintext.split(/\r\n|\r|\n/).length;
    const charCount = plaintext.length;
    EL.decryptPlaintextStats.textContent = `${lineCount.toLocaleString()} ${lineCount === 1 ? 'line' : 'lines'}, ${charCount.toLocaleString()} ${charCount === 1 ? 'char' : 'chars'}`;

    EL.shareStrip.hidden = true;
    EL.lockedPanel.hidden = true;
    EL.unlockedPanel.hidden = false;
    setStatus(EL.decryptStatus);
    setStatus(EL.unlockedStatus, '', { hideWhenEmpty: true });

    // Append a trailing '/' while unlocked so pasting the canonical '#<payload>' URL
    // triggers hashchange and re-locks the paste; parseHashPayload strips it back off.
    window.history.replaceState(null, '', `#${state.currentPayload}/`);
  } catch (err) {
    if (seq !== state.decryptSeq) return;

    state.decryptedPlaintext = '';
    EL.decryptText.value = '';
    const msg =
      err?.code === 'INVALID_KEY' || err?.name === 'OperationError'
        ? 'Incorrect key.'
        : `Decryption failed: ${err.message}`;
    setStatus(EL.decryptStatus, msg, { error: true });
    EL.unlockKey.focus();
  } finally {
    if (seq === state.decryptSeq) {
      state.isDecrypting = false;
      EL.decryptSubmit.disabled = false;
    }
  }
}

async function copyToClipboard(text, buttonEl, successLabel, statusEl) {
  if (!buttonEl.dataset.defaultLabel) {
    buttonEl.dataset.defaultLabel = buttonEl.textContent;
  }
  const originalText = buttonEl.dataset.defaultLabel;

  try {
    await navigator.clipboard.writeText(text);

    if (statusEl) {
      setStatus(statusEl, '', { hideWhenEmpty: true });
    }

    const existingTimer = copyTimers.get(buttonEl);
    if (existingTimer) clearTimeout(existingTimer);

    buttonEl.textContent = successLabel;
    const timerId = setTimeout(() => {
      buttonEl.textContent = originalText;
      copyTimers.delete(buttonEl);
    }, 1800);
    copyTimers.set(buttonEl, timerId);
  } catch {
    if (statusEl) {
      setStatus(statusEl, 'Clipboard permission denied.', { error: true, hideWhenEmpty: true });
    }
  }
}

// ES modules are deferred by spec, so the DOM is already parsed here.
bindStaticListeners();
routeFromHash();
