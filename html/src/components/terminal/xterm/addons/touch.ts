// KK: touch support for mobile browsers.
// xterm.js renders its screen on top of the native scroll viewport, so touch devices can't scroll
// the scrollback and taps don't reliably bring up the soft keyboard. This addon:
//   - scrolls the scrollback on vertical swipes (with momentum)
//   - sends arrow keys on swipes in the alternate screen (less, vim, man, ...)
//   - focuses the terminal on tap, which opens the soft keyboard
//   - long-press selects the word under the finger, dragging extends the selection, and a small
//     Copy / Paste menu shows up when the finger is lifted (xterm has no touch selection of its own)
//   - two-finger pinch changes the font size
import { bind } from 'decko';
import { IDisposable, ITerminalAddon, Terminal } from '@xterm/xterm';

const TAP_MAX_MOVE = 10; // px
const TAP_MAX_DURATION = 300; // ms
const LONG_PRESS_MS = 450;
const MOMENTUM_FRICTION = 0.95;
const MOMENTUM_MIN_VELOCITY = 0.05; // px per ms
const MENU_MARGIN = 8; // px

export interface TouchAddonOptions {
    copy: (text: string) => void;
    paste: () => void;
    getFontSize: () => number;
    setFontSize: (size: number) => void;
}

function touchDistance(touches: TouchList): number {
    return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
}

interface Cell {
    col: number;
    row: number; // absolute buffer row
}

export class TouchAddon implements ITerminalAddon {
    private terminal: Terminal;
    private disposables: IDisposable[] = [];

    private startX = 0;
    private startY = 0;
    private startTime = 0;
    private lastX = 0;
    private lastY = 0;
    private lastTime = 0;
    private velocity = 0;
    private remainder = 0;
    private moved = false;
    private momentumFrame?: number;

    private touching = false;
    private longPressTimer?: number;
    private selecting = false;
    // selection anchor as linear buffer offsets (row * cols + col), inclusive
    private anchorStart = 0;
    private anchorEnd = 0;
    private menu?: HTMLElement;
    private targetListeners = new Map<EventTarget, IDisposable>();
    private multiTouch = false; // the current gesture had more than one finger
    private pinching = false;
    private pinchStartDistance = 1;
    private pinchStartFontSize = 0;

    constructor(private options: TouchAddonOptions) {}

    activate(terminal: Terminal): void {
        this.terminal = terminal;
        const element = terminal.element;
        if (!element) return;

        element.style.touchAction = 'none';
        this.listen(element, 'touchstart', this.onTouchStart);
        // the long-press is ours: no native context menu / callout while a finger is down
        this.listen(element, 'contextmenu', this.onContextMenu);
        this.listen(element, 'gesturestart', this.onGesture);
        this.listen(element, 'gesturechange', this.onGesture);
        this.disposables.push(
            terminal.onSelectionChange(() => {
                if (!terminal.hasSelection()) this.hideMenu();
            }),
            terminal.onScroll(() => this.hideMenu()),
            terminal.onResize(() => this.hideMenu())
        );
    }

    dispose(): void {
        this.stopMomentum();
        this.cancelLongPress();
        this.hideMenu();
        this.untrackTargets();
        for (const d of this.disposables) d.dispose();
        this.disposables.length = 0;
    }

    private listen<E extends Event>(element: HTMLElement, type: string, handler: (e: E) => void) {
        const listener = handler as EventListener;
        // capture + non-passive so we see the events before xterm and can block page bounce
        element.addEventListener(type, listener, { capture: true, passive: false });
        this.disposables.push({ dispose: () => element.removeEventListener(type, listener, true) });
    }

    // touchmove/touchend/touchcancel are always dispatched to the node the touch started on, even after it
    // was removed from the document. xterm's DOM renderer rebuilds its row spans whenever the selection
    // changes, so listeners on the terminal element would stop seeing the touch mid-gesture (no drag, no
    // menu). Listen on each finger's start target itself for the duration of the gesture.
    private trackTarget(target: EventTarget) {
        if (this.targetListeners.has(target)) return;
        const opts = { passive: false };
        const move = this.onTouchMove as EventListener;
        const end = this.onTouchEnd as EventListener;
        const cancel = this.onTouchCancel as EventListener;
        target.addEventListener('touchmove', move, opts);
        target.addEventListener('touchend', end, opts);
        target.addEventListener('touchcancel', cancel, opts);
        this.targetListeners.set(target, {
            dispose: () => {
                target.removeEventListener('touchmove', move);
                target.removeEventListener('touchend', end);
                target.removeEventListener('touchcancel', cancel);
            },
        });
    }

    private untrackTargets() {
        for (const d of this.targetListeners.values()) d.dispose();
        this.targetListeners.clear();
    }

    @bind
    private onTouchStart(e: TouchEvent) {
        if (e.touches.length === 1) {
            this.untrackTargets();
            if (e.target) this.trackTarget(e.target);
            this.stopMomentum();
            const t = e.touches[0];
            this.touching = true;
            this.multiTouch = false;
            this.pinching = false;
            this.startX = this.lastX = t.clientX;
            this.startY = this.lastY = t.clientY;
            this.startTime = this.lastTime = e.timeStamp;
            this.velocity = 0;
            this.remainder = 0;
            this.moved = false;
            this.selecting = false;
            this.cancelLongPress();
            this.longPressTimer = window.setTimeout(this.onLongPress, LONG_PRESS_MS);
            return;
        }

        // a second finger: pinch to change the font size. Anything the first finger started is abandoned.
        if (e.target) this.trackTarget(e.target);
        e.preventDefault();
        this.cancelLongPress();
        this.stopMomentum();
        this.multiTouch = true;
        this.moved = true;
        if (this.selecting) {
            this.selecting = false;
            this.terminal.clearSelection();
        }
        this.hideMenu();
        if (e.touches.length === 2) {
            this.pinching = true;
            this.pinchStartDistance = Math.max(touchDistance(e.touches), 1);
            this.pinchStartFontSize = this.options.getFontSize();
        } else {
            this.pinching = false;
        }
    }

    @bind
    private onTouchMove(e: TouchEvent) {
        if (this.multiTouch) {
            // the finger left after a pinch, or 3+ fingers: never scroll or select
            e.preventDefault();
            e.stopPropagation();
            if (this.pinching && e.touches.length === 2) this.pinchTo(touchDistance(e.touches));
            return;
        }
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        this.lastX = t.clientX;
        if (this.selecting) {
            e.preventDefault();
            e.stopPropagation();
            this.lastY = t.clientY;
            this.extendSelection(t.clientX, t.clientY);
            return;
        }
        if (!this.moved) {
            const dist = Math.hypot(t.clientX - this.startX, t.clientY - this.startY);
            if (dist < TAP_MAX_MOVE) return;
            this.moved = true;
            this.cancelLongPress();
        }
        e.preventDefault();
        e.stopPropagation();

        const dy = this.lastY - t.clientY; // positive = finger moved up = scroll down
        const dt = Math.max(e.timeStamp - this.lastTime, 1);
        this.velocity = dy / dt;
        this.lastY = t.clientY;
        this.lastTime = e.timeStamp;
        this.scrollBy(dy);
    }

    @bind
    private onTouchEnd(e: TouchEvent) {
        if (e.touches.length > 0) {
            if (e.touches.length < 2) this.pinching = false;
            return;
        }
        this.untrackTargets();
        this.touching = false;
        this.cancelLongPress();
        if (this.multiTouch) {
            this.multiTouch = false;
            this.pinching = false;
            e.preventDefault();
            return;
        }
        if (this.selecting) {
            this.selecting = false;
            e.preventDefault();
            this.showMenu();
            return;
        }
        const duration = e.timeStamp - this.startTime;
        if (!this.moved && duration < TAP_MAX_DURATION) {
            // a tap while text is selected just dismisses the selection
            if (this.terminal.hasSelection()) {
                e.preventDefault();
                this.terminal.clearSelection();
                return;
            }
            // focus inside the user gesture so iOS/Android open the soft keyboard
            this.terminal.focus();
            return;
        }
        if (this.moved) {
            e.preventDefault();
            this.startMomentum();
        }
    }

    @bind
    private onTouchCancel() {
        this.untrackTargets();
        this.touching = false;
        this.selecting = false;
        this.multiTouch = false;
        this.pinching = false;
        this.cancelLongPress();
        this.stopMomentum();
    }

    // ---------- pinch to zoom ----------

    private pinchTo(distance: number) {
        const scale = distance / this.pinchStartDistance;
        const size = Math.round(this.pinchStartFontSize * scale);
        // setFontSize clamps and ignores no-op changes, so the PTY is only resized on whole-pixel steps
        this.options.setFontSize(size);
    }

    // Safari fires its own (non-standard) gesture events for pinch and zooms the page unless they're cancelled
    @bind
    private onGesture(e: Event) {
        e.preventDefault();
    }

    @bind
    private onContextMenu(e: Event) {
        if (this.touching || this.selecting) {
            e.preventDefault();
            e.stopPropagation();
        }
    }

    // ---------- selection ----------

    @bind
    private onLongPress() {
        this.longPressTimer = undefined;
        if (!this.touching || this.moved) return;
        const cell = this.cellAt(this.startX, this.startY);
        if (!cell) return;
        this.selecting = true;
        this.moved = true; // not a tap anymore
        this.hideMenu();

        const { start, end } = this.wordAt(cell);
        const cols = this.terminal.cols;
        this.anchorStart = cell.row * cols + start;
        this.anchorEnd = cell.row * cols + end;
        this.selectRange(this.anchorStart, this.anchorEnd);
        navigator.vibrate?.(10);
    }

    private cancelLongPress() {
        if (this.longPressTimer !== undefined) window.clearTimeout(this.longPressTimer);
        this.longPressTimer = undefined;
    }

    private extendSelection(x: number, y: number) {
        const screen = this.screenRect();
        if (!screen) return;
        // drag near the top/bottom edge scrolls, so the selection can grow past the visible rows
        const cellHeight = screen.height / this.terminal.rows;
        if (y < screen.top + cellHeight / 2) this.terminal.scrollLines(-1);
        else if (y > screen.bottom - cellHeight / 2) this.terminal.scrollLines(1);

        const cell = this.cellAt(x, y);
        if (!cell) return;
        const offset = cell.row * this.terminal.cols + cell.col;
        if (offset < this.anchorStart) this.selectRange(offset, this.anchorEnd);
        else this.selectRange(this.anchorStart, Math.max(offset, this.anchorEnd));
    }

    private selectRange(from: number, to: number) {
        const cols = this.terminal.cols;
        this.terminal.select(from % cols, Math.floor(from / cols), to - from + 1);
    }

    // word = run of non-blank characters around the cell; a blank cell selects just itself
    private wordAt(cell: Cell): { start: number; end: number } {
        const line = this.terminal.buffer.active.getLine(cell.row);
        const isBlank = (col: number) => {
            const c = line?.getCell(col);
            return !c || c.getChars().trim() === '';
        };
        if (isBlank(cell.col)) return { start: cell.col, end: cell.col };
        let start = cell.col;
        let end = cell.col;
        while (start > 0 && !isBlank(start - 1)) start--;
        while (end < this.terminal.cols - 1 && !isBlank(end + 1)) end++;
        return { start, end };
    }

    private screenRect(): DOMRect | undefined {
        const screen = this.terminal.element?.querySelector('.xterm-screen') as HTMLElement | null;
        return screen?.getBoundingClientRect();
    }

    private cellAt(x: number, y: number): Cell | undefined {
        const rect = this.screenRect();
        if (!rect || rect.width === 0 || rect.height === 0) return undefined;
        const { cols, rows } = this.terminal;
        const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
        const col = clamp(Math.floor(((x - rect.left) / rect.width) * cols), cols - 1);
        const row = clamp(Math.floor(((y - rect.top) / rect.height) * rows), rows - 1);
        return { col, row: row + this.terminal.buffer.active.viewportY };
    }

    // ---------- Copy / Paste menu ----------

    private showMenu() {
        if (!this.terminal.hasSelection()) return;
        this.hideMenu();
        const menu = document.createElement('div');
        menu.className = 'kk-selection-menu';
        menu.setAttribute('role', 'menu');
        const addButton = (label: string, action: () => void) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.tabIndex = -1;
            button.textContent = label;
            button.setAttribute('role', 'menuitem');
            button.addEventListener('mousedown', e => e.preventDefault());
            button.addEventListener('click', e => {
                e.preventDefault();
                action();
            });
            menu.appendChild(button);
        };
        addButton('Copy', () => {
            this.options.copy(this.terminal.getSelection());
            this.terminal.clearSelection();
        });
        addButton('Paste', () => {
            this.terminal.clearSelection();
            this.options.paste();
        });
        document.body.appendChild(menu);
        this.menu = menu;
        this.positionMenu(menu);
    }

    private positionMenu(menu: HTMLElement) {
        const rect = this.screenRect();
        const pos = this.terminal.getSelectionPosition();
        if (!rect || !pos) return;
        const cellHeight = rect.height / this.terminal.rows;
        const viewportY = this.terminal.buffer.active.viewportY;
        const vw = window.visualViewport?.width ?? window.innerWidth;
        const vh = window.visualViewport?.height ?? window.innerHeight;
        const { width, height } = menu.getBoundingClientRect();

        // above the first selected row if there's room, else below the last one, else at the finger
        const selTop = rect.top + (pos.start.y - viewportY) * cellHeight;
        const selBottom = rect.top + (pos.end.y - viewportY + 1) * cellHeight;
        let top = selTop - height - MENU_MARGIN;
        if (top < MENU_MARGIN) top = selBottom + MENU_MARGIN;
        if (top + height > vh - MENU_MARGIN) top = Math.max(this.lastY - height - 2 * MENU_MARGIN, MENU_MARGIN);
        const left = Math.min(Math.max(this.lastX - width / 2, MENU_MARGIN), vw - width - MENU_MARGIN);
        menu.style.top = `${Math.round(top)}px`;
        menu.style.left = `${Math.round(left)}px`;
    }

    private hideMenu() {
        this.menu?.remove();
        this.menu = undefined;
    }

    // ---------- scrolling ----------

    private startMomentum() {
        if (Math.abs(this.velocity) < MOMENTUM_MIN_VELOCITY) return;
        let last = performance.now();
        const step = (now: number) => {
            const dt = now - last;
            last = now;
            this.scrollBy(this.velocity * dt);
            this.velocity *= Math.pow(MOMENTUM_FRICTION, dt / 16);
            this.momentumFrame =
                Math.abs(this.velocity) >= MOMENTUM_MIN_VELOCITY ? requestAnimationFrame(step) : undefined;
        };
        this.momentumFrame = requestAnimationFrame(step);
    }

    @bind
    private stopMomentum() {
        if (this.momentumFrame !== undefined) cancelAnimationFrame(this.momentumFrame);
        this.momentumFrame = undefined;
    }

    private scrollBy(px: number) {
        const lineHeight = this.lineHeight();
        this.remainder += px;
        const lines = Math.trunc(this.remainder / lineHeight);
        if (lines === 0) return;
        this.remainder -= lines * lineHeight;

        const { terminal } = this;
        if (terminal.buffer.active.type === 'alternate') {
            // full-screen apps have no scrollback; emulate the wheel -> arrow keys behaviour
            const app = terminal.modes.applicationCursorKeysMode;
            const key = lines > 0 ? (app ? '\x1bOB' : '\x1b[B') : app ? '\x1bOA' : '\x1b[A';
            terminal.input(key.repeat(Math.abs(lines)));
            return;
        }
        terminal.scrollLines(lines);
    }

    private lineHeight(): number {
        const screen = this.terminal.element?.querySelector('.xterm-screen') as HTMLElement | null;
        const h = screen ? screen.clientHeight / this.terminal.rows : 0;
        return h > 0 ? h : 16;
    }
}
