/**
 * Offloads PBKDF2 + AES-GCM work to a singleton module Web Worker so the UI stays
 * responsive. If worker creation or messaging fails, all in-flight and future jobs
 * permanently fall back to running directly on the main thread.
 */

import {
  encrypt as directEncrypt,
  decrypt as directDecrypt
} from './crypto.js';

let worker = null;
let workerDisabled = false;
let nextRequestId = 1;
const pending = new Map();

function reviveError(serialized) {
  const err = new Error(serialized?.message ?? 'Crypto operation failed.');
  if (serialized?.name) {
    err.name = serialized.name;
  }
  if (serialized?.code) {
    err.code = serialized.code;
  }
  return err;
}

function runDirect(request) {
  if (request.action === 'encrypt') {
    return directEncrypt(request.password, request.text);
  }
  return directDecrypt(request.password, request.payload);
}

function fallbackAllPending() {
  workerDisabled = true;
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // Ignore termination errors.
    }
    worker = null;
  }

  const jobs = Array.from(pending.values());
  pending.clear();
  for (const job of jobs) {
    runDirect(job.request).then(job.resolve, job.reject);
  }
}

function getWorker() {
  if (workerDisabled || typeof Worker !== 'function') {
    return null;
  }
  if (worker) {
    return worker;
  }

  try {
    const instance = new Worker(new URL('./crypto-worker.js', import.meta.url), {
      type: 'module'
    });

    instance.addEventListener('message', (event) => {
      const { id, ok, result, error } = event.data ?? {};
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      if (ok) {
        job.resolve(result);
      } else {
        job.reject(reviveError(error));
      }
    });

    instance.addEventListener('error', () => {
      fallbackAllPending();
    });

    instance.addEventListener('messageerror', () => {
      fallbackAllPending();
    });

    worker = instance;
    return worker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

function dispatch(request) {
  const activeWorker = getWorker();
  if (!activeWorker) {
    return runDirect(request);
  }

  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    pending.set(id, { request, resolve, reject });
    try {
      activeWorker.postMessage({ id, ...request });
    } catch {
      pending.delete(id);
      fallbackAllPending();
      runDirect(request).then(resolve, reject);
    }
  });
}

export function encryptAsync(password, text) {
  return dispatch({ action: 'encrypt', password, text });
}

export function decryptAsync(password, payload) {
  return dispatch({ action: 'decrypt', password, payload });
}
