/**
 * What the status bar hover shows about updates: whether this build checks an
 * internal feed (Marketplace builds do not, VS Code updates them), and a newer
 * compatible version found but not installed yet. UpdateController writes it;
 * the hover reads it and re-renders on change. Kept free of the vscode API so
 * either side can be tested alone.
 */
class UpdateStatus {
  private feed = false;
  private latest?: string;
  private readonly listeners = new Set<() => void>();

  get hasFeed(): boolean {
    return this.feed;
  }

  get available(): string | undefined {
    return this.latest;
  }

  configure(hasFeed: boolean, available?: string): void {
    const next = hasFeed ? available : undefined;
    if (hasFeed === this.feed && next === this.latest) return;
    this.feed = hasFeed;
    this.latest = next;
    this.notify();
  }

  set(available: string | undefined): void {
    if (available === this.latest) return;
    this.latest = available;
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
}

export const updateStatus = new UpdateStatus();
