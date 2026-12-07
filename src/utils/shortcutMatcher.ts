export const DEFAULT_TOGGLE_SHORTCUT = 'Alt+H';

export interface KeyEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

const MODIFIER_KEYS = new Set(['Control', 'Ctrl', 'Alt', 'Option', 'Shift', 'Meta', 'OS', 'Super']);

const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/i;

function canonicalBaseKey(e: KeyEventLike): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;

  if (e.code) {
    if (e.code.startsWith('Key') && e.code.length === 4) {
      return e.code.slice(3).toUpperCase();
    }
    if (e.code.startsWith('Digit') && e.code.length === 6) {
      return e.code.slice(5);
    }
    if (e.code === 'Space') return 'Space';
    if (e.code === 'Backquote') return '`';
    if (e.code === 'Slash') return '/';
    if (e.code === 'Backslash') return '\\';
    if (e.code === 'Period') return '.';
    if (e.code === 'Comma') return ',';
    if (FUNCTION_KEY_RE.test(e.code)) return e.code.toUpperCase();
  }

  if (e.key === ' ' || e.key === 'Spacebar') return 'Space';
  if (e.key === 'Escape' || e.key === 'Esc') return 'Escape';
  if (FUNCTION_KEY_RE.test(e.key)) return e.key.toUpperCase();
  if (e.key.length === 1) return e.key.toUpperCase();
  return e.key;
}

export function normalizeShortcutCombo(combo: string): string {
  const safeCombo = typeof combo === 'string' ? combo : '';
  const parts = safeCombo
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) return DEFAULT_TOGGLE_SHORTCUT;

  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let hasMeta = false;
  let keyToken = '';

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'ctrl' || lower === 'control') hasCtrl = true;
    else if (lower === 'alt' || lower === 'option' || lower === 'opt') hasAlt = true;
    else if (lower === 'shift') hasShift = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'super') {
      hasMeta = true;
    } else if (lower === 'space' || lower === 'spacebar') {
      keyToken = 'Space';
    } else if (lower === 'esc' || lower === 'escape') {
      keyToken = 'Escape';
    } else if (FUNCTION_KEY_RE.test(part)) {
      keyToken = part.toUpperCase();
    } else if (part.length === 1) {
      keyToken = part.toUpperCase();
    } else {
      keyToken = part;
    }
  }

  if (!keyToken) return DEFAULT_TOGGLE_SHORTCUT;

  const out: string[] = [];
  if (hasCtrl) out.push('Ctrl');
  if (hasAlt) out.push('Alt');
  if (hasShift) out.push('Shift');
  if (hasMeta) out.push('Cmd');
  out.push(keyToken);
  return out.join('+');
}

export function formatShortcutFromEvent(e: KeyEventLike): string | null {
  const base = canonicalBaseKey(e);
  if (!base) return null;

  const hasModifier = Boolean(e.ctrlKey || e.altKey || e.shiftKey || e.metaKey);
  const isStandaloneSafe = FUNCTION_KEY_RE.test(base);

  if (!hasModifier && !isStandaloneSafe) {
    return null;
  }

  const out: string[] = [];
  if (e.ctrlKey) out.push('Ctrl');
  if (e.altKey) out.push('Alt');
  if (e.shiftKey) out.push('Shift');
  if (e.metaKey) out.push('Cmd');
  out.push(base);
  return out.join('+');
}

export function matchesShortcut(e: KeyEventLike, targetCombo: string): boolean {
  const normalized = normalizeShortcutCombo(targetCombo || DEFAULT_TOGGLE_SHORTCUT);
  const parts = normalized.split('+');
  const expectedKey = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));

  const actualKey = canonicalBaseKey(e);
  if (!actualKey || actualKey.toLowerCase() !== expectedKey.toLowerCase()) {
    return false;
  }

  return (
    Boolean(e.ctrlKey) === mods.has('Ctrl') &&
    Boolean(e.altKey) === mods.has('Alt') &&
    Boolean(e.shiftKey) === mods.has('Shift') &&
    Boolean(e.metaKey) === mods.has('Cmd')
  );
}
