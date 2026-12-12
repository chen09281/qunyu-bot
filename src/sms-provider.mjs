/** Test-only adapter. A production provider must confirm acceptance before resolving send(). */
export function createMockSmsProvider({ fail = false, delayMs = 0 } = {}) {
  const messages = new Map();
  return {
    async send({ phone, code, signal }) {
      if (delayMs) await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('Mock SMS aborted'));
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('Mock SMS aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) throw new Error('Mock SMS aborted');
      if (fail) throw new Error('Mock SMS send failure');
      for (const [key, message] of messages) if (message.expiresAt <= Date.now()) messages.delete(key);
      while (messages.size >= 1000) messages.delete(messages.keys().next().value);
      messages.set(phone, { code, expiresAt: Date.now() + 5 * 60_000 });
      return { accepted: true };
    },
    takeCode(phone) {
      const message = messages.get(phone);
      messages.delete(phone);
      return message?.expiresAt > Date.now() ? message.code : undefined;
    }
  };
}
