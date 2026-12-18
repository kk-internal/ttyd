// KK: extra-keys bar for touch devices.
// Mobile soft keyboards have no Esc, Tab, Ctrl, Alt, arrows, Home/End or PgUp/PgDn, so a shell (or vim,
// less, tmux, ...) is barely usable on a phone. This addon renders a one-row bar under the terminal with
// those keys. Ctrl and Alt are sticky modifiers: tap once to apply them to the next key (from the bar or
// from the soft keyboard), tap twice to lock them, tap again to release.
import { bind } from 'decko';
import { IDisposable, ITerminalAddon, Terminal } from '@xterm/xterm';

type Modifier = 'ctrl' | 'alt';
type ModifierState = 'off' | 'once' | 'locked';

interface KeyDef {
    label: string;
    title: string;
    modifier?: Modifier;
    // paste from the clipboard instead of sending a sequence
    paste?: boolean;
    // change the font size by this many px
    fontStep?: number;
    // returns the sequence to send, given the active modifiers
    send?: (mods: Mods, app: boolean) => string;
}

interface Mods {
    ctrl: boolean;
    alt: boolean;
}

const DOUBLE_TAP_MS = 300;

// xterm-style modifier parameter: 1 + shift(1) + alt(2) + ctrl(4)
const modParam = (mods: Mods) => 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);

// cursor keys (A/B/C/D) and Home/End (H/F): SS3 in application cursor mode, CSI otherwise,
// CSI 1;<mod> when a modifier is held
const cursorKey =
    (final: string) =>
    (mods: Mods, app: boolean): string => {
        if (mods.ctrl || mods.alt) return `\x1b[1;${modParam(mods)}${final}`;
        return app ? `\x1bO${final}` : `\x1b[${final}`;
    };

// PgUp / PgDn: CSI <n> ~, CSI <n>;<mod> ~ with a modifier
const tildeKey =
    (n: number) =>
    (mods: Mods): string =>
        mods.ctrl || mods.alt ? `\x1b[${n};${modParam(mods)}~` : `\x1b[${n}~`;

// a printable character, with Ctrl/Alt applied
const charKey = (ch: string) => (mods: Mods) => applyMods(ch, mods);

const KEYS: KeyDef[] = [
    { label: 'Esc', title: 'Escape', send: () => '\x1b' },
    { label: 'Tab', title: 'Tab', send: mods => (mods.alt ? '\x1b\t' : '\t') },
    { label: 'Ctrl', title: 'Ctrl (tap: next key, double-tap: lock)', modifier: 'ctrl' },
    { label: 'Alt', title: 'Alt (tap: next key, double-tap: lock)', modifier: 'alt' },
    { label: '^C', title: 'Ctrl+C', send: () => '\x03' },
    { label: 'Paste', title: 'Paste from clipboard', paste: true },
    { label: '←', title: 'Left', send: cursorKey('D') },
    { label: '↓', title: 'Down', send: cursorKey('B') },
    { label: '↑', title: 'Up', send: cursorKey('A') },
    { label: '→', title: 'Right', send: cursorKey('C') },
    { label: 'Home', title: 'Home', send: cursorKey('H') },
    { label: 'End', title: 'End', send: cursorKey('F') },
    { label: 'PgUp', title: 'Page Up', send: tildeKey(5) },
    { label: 'PgDn', title: 'Page Down', send: tildeKey(6) },
    { label: '|', title: '|', send: charKey('|') },
    { label: '~', title: '~', send: charKey('~') },
    { label: '/', title: '/', send: charKey('/') },
    { label: '-', title: '-', send: charKey('-') },
    { label: 'A−', title: 'Smaller text', fontStep: -1 },
    { label: 'A+', title: 'Larger text', fontStep: 1 },
];

// Ctrl applied to a single character, the way a hardware keyboard sends it
function ctrlChar(ch: string): string {
    if (/^[a-zA-Z]$/.test(ch)) return String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);
    switch (ch) {
        case '@':
        case ' ':
        case '2':
            return '\x00';
        case '[':
        case '3':
            return '\x1b';
        case '\\':
        case '4':
            return '\x1c';
        case ']':
        case '5':
            return '\x1d';
        case '^':
        case '6':
            return '\x1e';
        case '_':
        case '-':
        case '7':
            return '\x1f';
        case '?':
        case '8':
            return '\x7f';
        default:
            return ch;
    }
}

function applyMods(ch: string, mods: Mods): string {
    let out = mods.ctrl ? ctrlChar(ch) : ch;
    if (mods.alt) out = '\x1b' + out;
    return out;
}

export class ExtraKeysAddon implements ITerminalAddon {
    private terminal: Terminal;
    private disposables: IDisposable[] = [];
    private bar?: HTMLElement;
    private modifierButtons: Record<Modifier, HTMLElement | undefined> = { ctrl: undefined, alt: undefined };
    private state: Record<Modifier, ModifierState> = { ctrl: 'off', alt: 'off' };
    private lastTap: Record<Modifier, number> = { ctrl: 0, alt: 0 };
    // set while the bar itself injects input, so transformInput() doesn't apply the modifiers twice
    private sending = false;
    private wasFocused = false;

    constructor(
        private container: HTMLElement,
        private onLayoutChange: () => void,
        private onPaste: () => void,
        private onFontStep: (delta: number) => void
    ) {}

    activate(terminal: Terminal): void {
        this.terminal = terminal;
    }

    dispose(): void {
        this.hide();
        for (const d of this.disposables) d.dispose();
        this.disposables.length = 0;
    }

    get visible(): boolean {
        return this.bar !== undefined;
    }

    @bind
    public show() {
        if (this.bar) return;
        const bar = document.createElement('div');
        bar.className = 'kk-extra-keys';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', 'Extra keys');

        for (const key of KEYS) {
            const button = document.createElement('button');
            button.type = 'button';
            button.tabIndex = -1;
            button.textContent = key.label;
            button.title = key.title;
            button.setAttribute('aria-label', key.title);
            if (key.modifier) {
                button.classList.add('kk-extra-keys-modifier');
                button.setAttribute('aria-pressed', 'false');
                this.modifierButtons[key.modifier] = button;
            }
            // keep focus (and the soft keyboard) on xterm's textarea: a button taking focus would close it
            button.addEventListener('mousedown', this.onMouseDown);
            button.addEventListener('click', e => this.onClick(e, key));
            bar.appendChild(button);
        }

        this.container.insertAdjacentElement('afterend', bar);
        document.body.classList.add('kk-has-extra-keys');
        this.bar = bar;
        this.syncColors();
        this.onLayoutChange();
    }

    @bind
    public hide() {
        if (!this.bar) return;
        this.bar.remove();
        this.bar = undefined;
        this.modifierButtons = { ctrl: undefined, alt: undefined };
        this.state = { ctrl: 'off', alt: 'off' };
        document.body.classList.remove('kk-has-extra-keys');
        this.onLayoutChange();
    }

    // match the bar to the terminal theme
    @bind
    public syncColors() {
        if (!this.bar) return;
        const theme = this.terminal.options.theme;
        if (theme?.background) this.bar.style.backgroundColor = theme.background;
        if (theme?.foreground) this.bar.style.color = theme.foreground;
    }

    // Apply the sticky modifiers to input typed on the (soft) keyboard. Called on every onData before
    // it is sent to the server.
    @bind
    public transformInput(data: string): string {
        if (this.sending || !this.bar || data.length === 0) return data;
        const mods = this.activeMods();
        if (!mods.ctrl && !mods.alt) return data;
        // only plain characters: escape sequences (hardware arrows, ...) already carry their own meaning
        if (data.charCodeAt(0) === 0x1b) return data;
        // keyboards may commit several characters at once (autocomplete), apply the modifier to the first
        const first = String.fromCodePoint(data.codePointAt(0) as number);
        const out = applyMods(first, mods) + data.slice(first.length);
        this.releaseOnce();
        return out;
    }

    @bind
    private onMouseDown(e: MouseEvent) {
        e.preventDefault();
        this.wasFocused = this.terminal.textarea !== undefined && document.activeElement === this.terminal.textarea;
    }

    private onClick(e: MouseEvent, key: KeyDef) {
        e.preventDefault();
        if (key.modifier) {
            this.toggleModifier(key.modifier);
        } else if (key.paste) {
            this.releaseOnce();
            this.onPaste();
            return; // onPaste restores focus itself (it may show a dialog first)
        } else if (key.fontStep) {
            this.onFontStep(key.fontStep);
        } else if (key.send) {
            const app = this.terminal.modes.applicationCursorKeysMode;
            this.send(key.send(this.activeMods(), app));
            this.releaseOnce();
        }
        // Never call focus() while xterm's textarea still has it: on Android, focus() after any user gesture
        // brings the soft keyboard back even when the user had closed it, which hides this bar in the lab
        // iframe. The mousedown preventDefault keeps the focus anyway, so this only restores a lost one.
        if (this.wasFocused && document.activeElement !== this.terminal.textarea) this.terminal.focus();
    }

    private send(data: string) {
        this.sending = true;
        try {
            // goes through xterm's onData like typed input: respects disableStdin, scrolls to the bottom
            this.terminal.input(data, true);
        } finally {
            this.sending = false;
        }
    }

    private toggleModifier(mod: Modifier) {
        const now = Date.now();
        const doubleTap = now - this.lastTap[mod] < DOUBLE_TAP_MS;
        this.lastTap[mod] = now;
        const current = this.state[mod];
        let next: ModifierState;
        if (current === 'off') next = 'once';
        else if (current === 'once' && doubleTap) next = 'locked';
        else next = 'off';
        this.setModifier(mod, next);
    }

    private setModifier(mod: Modifier, value: ModifierState) {
        this.state[mod] = value;
        const button = this.modifierButtons[mod];
        if (!button) return;
        button.classList.toggle('kk-active', value !== 'off');
        button.classList.toggle('kk-locked', value === 'locked');
        button.setAttribute('aria-pressed', value === 'off' ? 'false' : 'true');
    }

    private activeMods(): Mods {
        return { ctrl: this.state.ctrl !== 'off', alt: this.state.alt !== 'off' };
    }

    private releaseOnce() {
        for (const mod of ['ctrl', 'alt'] as Modifier[]) {
            if (this.state[mod] === 'once') this.setModifier(mod, 'off');
        }
    }
}
