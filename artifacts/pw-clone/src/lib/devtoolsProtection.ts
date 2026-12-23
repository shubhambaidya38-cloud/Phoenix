// DevTools protection is disabled so developers can freely inspect and debug the site.

export function getInspectionStrikes(): number {
  return 0;
}

export function detectAndCleanEruda(): boolean {
  return false;
}

export function isInspectionToolActive(): boolean {
  return false;
}

export function initDevToolsProtection(): void {
  // No-op: developer tools, shortcuts (F12, Ctrl+Shift+I/J/C/K, Ctrl+U), and right-click are enabled.
}
