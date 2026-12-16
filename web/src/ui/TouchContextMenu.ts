export type TouchMenuAction =
  | 'copy'
  | 'paste'
  | 'visual'
  | 'line-visual'
  | 'lsp-hover'
  | 'lsp-definition'
  | 'lsp-code-action'
  | 'dismiss';

export interface TouchContextMenuOptions {
  shell: HTMLElement;
  onAction: (action: TouchMenuAction) => void;
  getBottomObstructionPx?: () => number;
}

interface MenuItemSpec {
  action: TouchMenuAction;
  label: string;
  ariaLabel?: string;
}

const MENU_ITEMS: readonly MenuItemSpec[] = [
  { action: 'copy', label: 'Copy', ariaLabel: 'Copy selection to clipboard' },
  { action: 'paste', label: 'Paste', ariaLabel: 'Paste from clipboard' },
  { action: 'visual', label: 'Visual', ariaLabel: 'Character Visual mode' },
  { action: 'line-visual', label: 'Line Select', ariaLabel: 'Linewise Visual mode' },
  { action: 'lsp-hover', label: 'Hover', ariaLabel: 'LSP Hover documentation' },
  { action: 'lsp-definition', label: 'Definition', ariaLabel: 'LSP Go to Definition' },
  { action: 'lsp-code-action', label: 'Code Action', ariaLabel: 'LSP Code Action' },
  { action: 'dismiss', label: 'Close', ariaLabel: 'Close touch menu' },
];

function readSafeAreaInsets(): { top: number; right: number; bottom: number; left: number } {
  if (typeof document === 'undefined' || !document.documentElement) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const style = getComputedStyle(document.documentElement);
  const parsePx = (name: string): number => {
    const val = parseFloat(style.getPropertyValue(name));
    return Number.isFinite(val) && val > 0 ? val : 0;
  };
  return {
    top: parsePx('--safe-area-top'),
    right: parsePx('--safe-area-right'),
    bottom: parsePx('--safe-area-bottom'),
    left: parsePx('--safe-area-left'),
  };
}

/**
 * Safe-area-clamped floating context menu opened on canvas long-press with Copy, Paste,
 * Visual / Line Select, and LSP action buttons (`>= 44px` touch targets).
 */
export class TouchContextMenu {
  private readonly shell: HTMLElement;
  private readonly onAction: (action: TouchMenuAction) => void;
  private readonly getBottomObstructionPx?: () => number;
  private readonly menu: HTMLDivElement;
  private disposed = false;

  constructor(options: TouchContextMenuOptions) {
    this.shell = options.shell;
    this.onAction = options.onAction;
    this.getBottomObstructionPx = options.getBottomObstructionPx;

    this.menu = document.createElement('div');
    this.menu.id = 'editor-touch-menu';
    this.menu.className = 'touch-context-menu';
    this.menu.setAttribute('role', 'menu');
    this.menu.setAttribute('aria-label', 'Editor touch actions');
    this.menu.hidden = true;

    this.menu.addEventListener('pointerdown', this.preventFocusSteal);
    this.menu.addEventListener('mousedown', this.preventFocusSteal);

    for (const item of MENU_ITEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'touch-menu-btn';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.touchAction = item.action;
      btn.textContent = item.label;
      if (item.ariaLabel) {
        btn.setAttribute('aria-label', item.ariaLabel);
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const action = item.action;
        this.hide();
        this.onAction(action);
      });
      this.menu.append(btn);
    }

    this.shell.append(this.menu);
  }

  private preventFocusSteal = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
  };

  isOpen(): boolean {
    return !this.menu.hidden;
  }

  show(clientX: number, clientY: number): void {
    if (this.disposed) return;
    this.menu.hidden = false;
    this.menu.style.left = '0px';
    this.menu.style.top = '0px';

    const rect = this.menu.getBoundingClientRect();
    const vv = typeof window !== 'undefined' ? window.visualViewport ?? null : null;
    const vwLeft = vv ? vv.offsetLeft : 0;
    const vwTop = vv ? vv.offsetTop : 0;
    const vwWidth = vv ? vv.width : typeof window !== 'undefined' ? window.innerWidth : 390;
    const vwHeight = vv ? vv.height : typeof window !== 'undefined' ? window.innerHeight : 844;
    const safe = readSafeAreaInsets();
    const bottomObstruction = Math.max(0, this.getBottomObstructionPx?.() ?? 0);
    const bottomInset =
      bottomObstruction > 0 ? Math.max(safe.bottom, bottomObstruction) : safe.bottom;
    const margin = 8;

    const minX = vwLeft + safe.left + margin;
    const maxX = Math.max(minX, vwLeft + vwWidth - safe.right - rect.width - margin);
    const minY = vwTop + safe.top + margin;
    const maxY = Math.max(minY, vwTop + vwHeight - bottomInset - rect.height - margin);

    // Prefer opening slightly above the touch point so the finger does not occlude the menu
    const preferredX = clientX - rect.width / 2;
    const preferredY = clientY - rect.height - 16;
    const fallbackY = preferredY < minY ? clientY + 18 : preferredY;

    const clampedX = Math.max(minX, Math.min(maxX, preferredX));
    const clampedY = Math.max(minY, Math.min(maxY, fallbackY));

    this.menu.style.left = `${Math.round(clampedX)}px`;
    this.menu.style.top = `${Math.round(clampedY)}px`;
  }

  hide(): void {
    if (this.disposed || this.menu.hidden) return;
    this.menu.hidden = true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.menu.removeEventListener('pointerdown', this.preventFocusSteal);
    this.menu.removeEventListener('mousedown', this.preventFocusSteal);
    this.menu.remove();
  }
}
