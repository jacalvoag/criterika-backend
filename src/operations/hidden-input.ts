import { emitKeypressEvents } from 'node:readline';

/** Requires a real terminal. Never falls back to echoed input, argv or environment secrets. */
export function hiddenInput(
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('INPUT_CANCELLED'));
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY || !output.isTTY)
    return Promise.reject(new Error('TERMINAL_REQUIRED'));
  emitKeypressEvents(input);
  const raw = input.isRaw;
  input.setRawMode(true);
  input.resume();
  output.write(label);
  return new Promise((resolve, reject) => {
    let value = '';
    const cleanup = () => {
      input.removeListener('keypress', onKey);
      input.removeListener('end', onEnd);
      process.removeListener('SIGTERM', onEnd);
      process.removeListener('SIGINT', onEnd);
      signal?.removeEventListener('abort', onEnd);
      input.setRawMode(raw);
      input.pause();
      output.write('\n');
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('INPUT_CANCELLED'));
    };
    const onKey = (
      text: string | undefined,
      key: { name?: string; ctrl?: boolean; meta?: boolean },
    ) => {
      if (key.ctrl && ['c', 'd'].includes(key.name ?? '')) return onEnd();
      if (key.name === 'return' || key.name === 'enter') {
        cleanup();
        resolve(value);
        value = '';
        return;
      }
      if (key.name === 'backspace') {
        value = Array.from(value).slice(0, -1).join('');
        return;
      }
      if (
        text &&
        !key.ctrl &&
        !key.meta &&
        Array.from(text).every((character) => {
          const code = character.codePointAt(0)!;
          return code >= 32 && code !== 127;
        })
      ) {
        if (Array.from(value + text).length > 1024) {
          cleanup();
          value = '';
          reject(new Error('INPUT_TOO_LONG'));
          return;
        }
        value += text;
      }
    };
    input.on('keypress', onKey);
    input.once('end', onEnd);
    process.once('SIGTERM', onEnd);
    process.once('SIGINT', onEnd);
    signal?.addEventListener('abort', onEnd, { once: true });
  });
}
