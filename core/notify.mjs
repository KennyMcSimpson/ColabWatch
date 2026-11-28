// Non-blocking desktop notification dispatcher (Windows WinRT Toast via static PS1, shell: false).
// Text is passed exclusively via environment variables to completely eliminate CLI switch injection.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

function sanitizeNotificationText(text, maxLen) {
  return String(text ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function sendDesktopNotification({ title, body, notifyScript, enabled = true }) {
  if (!enabled) {
    return { sent: false, skipped: true, reason: 'disabled' };
  }
  const safeTitle = sanitizeNotificationText(title, 120) || 'ColabWatch';
  const safeBody = sanitizeNotificationText(body, 300);

  if (process.platform !== 'win32') {
    return { sent: false, skipped: true, reason: `unsupported-platform:${process.platform}` };
  }
  if (!notifyScript || !fs.existsSync(notifyScript)) {
    return { sent: false, skipped: false, reason: 'missing-notify-script' };
  }

  try {
    const res = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        notifyScript,
      ],
      {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 8000,
        env: {
          ...process.env,
          COLAB_WATCH_NOTIFY_TITLE: safeTitle,
          COLAB_WATCH_NOTIFY_BODY: safeBody,
        },
      }
    );
    if (res.error) {
      return { sent: false, skipped: false, reason: res.error.message };
    }
    return {
      sent: res.status === 0,
      skipped: false,
      exitCode: res.status,
      method: (res.stdout || '').trim() || 'powershell',
    };
  } catch (err) {
    return { sent: false, skipped: false, reason: err.message };
  }
}
