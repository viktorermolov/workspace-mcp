/** The owner interface schedules functions; it never interprets timer strings. */
export function afterDelay(callback: () => void, ms: number): void {
  window.setTimeout(callback, ms);
}
