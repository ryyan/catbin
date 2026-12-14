import { encrypt, decrypt } from './crypto.js';

self.addEventListener('message', async (event) => {
  const { id, action, password, text, payload } = event.data ?? {};
  try {
    let result;
    if (action === 'encrypt') {
      result = await encrypt(password, text);
    } else if (action === 'decrypt') {
      result = await decrypt(password, payload);
    } else {
      throw new Error(`Unknown crypto worker action: ${String(action)}`);
    }
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: {
        name: err?.name ?? 'Error',
        message: err?.message ?? 'Crypto operation failed.',
        code: err?.code ?? ''
      }
    });
  }
});
