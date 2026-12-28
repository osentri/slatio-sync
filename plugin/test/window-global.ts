// Obsidian runs in Electron, where window is the global object; Node tests need the same alias for the window timers.
globalThis.window ??= globalThis as unknown as Window & typeof globalThis;
