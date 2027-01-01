/** The owner interface schedules functions; it never interprets timer strings. */
export function afterDelay(callback: () => void, ms: number): () => void {
  const id = window.setTimeout(callback, ms);
  return () => window.clearTimeout(id);
}

/** Runs `callback` every `ms`; the returned function stops it. */
export function every(callback: () => void, ms: number): () => void {
  const id = window.setInterval(callback, ms);
  return () => window.clearInterval(id);
}
