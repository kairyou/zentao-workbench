// React Native augments global timer overloads, including the node:timers aliases.
// Backend timers always return Node handles regardless of renderer import order.
type Schedule = (callback: () => void, delay: number) => NodeJS.Timeout;

export function setTimeout(callback: () => void, delay: number): NodeJS.Timeout {
  const schedule: Schedule = globalThis.setTimeout;
  return schedule(callback, delay);
}

export function setInterval(callback: () => void, delay: number): NodeJS.Timeout {
  const schedule: Schedule = globalThis.setInterval;
  return schedule(callback, delay);
}
