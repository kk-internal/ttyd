import { bind } from 'decko';
import type { IDisposable, ITerminalOptions } from '@xterm/xterm';
import { Terminal } from '@xterm/xterm';
import { CanvasAddon } from '@xterm/addon-canvas';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { WebglAddon } from '@xterm/addon-webgl';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ImageAddon } from '@xterm/addon-image';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { copyText, readText, showPasteDialog } from './addons/clipboard';
import { ExtraKeysAddon } from './addons/extra-keys';
import { OverlayAddon } from './addons/overlay';
import { TouchAddon } from './addons/touch';
import { ZmodemAddon } from './addons/zmodem';

import '@xterm/xterm/css/xterm.css';

interface TtydTerminal extends Terminal {
    fit(): void;
}

declare global {
    interface Window {
        term: TtydTerminal;
    }
}

enum Command {
    // server side
    OUTPUT = '0',
    SET_WINDOW_TITLE = '1',
    SET_PREFERENCES = '2',

    // client side
    INPUT = '0',
    RESIZE_TERMINAL = '1',
    PAUSE = '2',
    RESUME = '3',
}
type Preferences = ITerminalOptions & ClientOptions;

export type RendererType = 'dom' | 'canvas' | 'webgl';

export interface ClientOptions {
    rendererType: RendererType;
    disableLeaveAlert: boolean;
    disableResizeOverlay: boolean;
    enableZmodem: boolean;
    enableTrzsz: boolean;
    enableSixel: boolean;
    titleFixed?: string;
    isWindows: boolean;
    trzszDragInitTimeout: number;
    unicodeVersion: string;
    closeOnDisconnect: boolean;
    // KK: hide the extra-keys bar (Esc, Tab, Ctrl, arrows, ...) shown on touch devices
    disableExtraKeys: boolean;
}

export interface FlowControl {
    limit: number;
    highWater: number;
    lowWater: number;
}

export interface XtermOptions {
    wsUrl: string;
    tokenUrl: string;
    flowControl: FlowControl;
    clientOptions: ClientOptions;
    termOptions: ITerminalOptions;
}

// KK: font size limits for pinch-to-zoom and the A-/A+ keys, and where the user's choice is remembered
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 28;
const FONT_SIZE_STORAGE_KEY = 'kk-ttyd:fontSize';
// KK: default font size cap on phones (touch screens whose short side is below PHONE_MAX_SCREEN_WIDTH css px)
const PHONE_FONT_SIZE_MAX = 13;
const PHONE_MAX_SCREEN_WIDTH = 600;

function loadUserFontSize(): number | undefined {
    try {
        const v = Number.parseInt(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY) ?? '', 10);
        return v >= FONT_SIZE_MIN && v <= FONT_SIZE_MAX ? v : undefined;
    } catch {
        return undefined; // storage blocked (private mode, sandboxed iframe, ...)
    }
}

function saveUserFontSize(size: number) {
    try {
        window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(size));
    } catch {
        // not remembered, still applied for this page
    }
}

function toDisposable(f: () => void): IDisposable {
    return { dispose: f };
}

function addEventListener(target: EventTarget, type: string, listener: EventListener): IDisposable {
    target.addEventListener(type, listener);
    return toDisposable(() => target.removeEventListener(type, listener));
}

export class Xterm {
    private disposables: IDisposable[] = [];
    private textEncoder = new TextEncoder();
    private textDecoder = new TextDecoder();
    private written = 0;
    private pending = 0;

    private terminal: Terminal;
    private fitAddon = new FitAddon();
    private overlayAddon = new OverlayAddon();
    private clipboardAddon = new ClipboardAddon();
    private webLinksAddon = new WebLinksAddon();
    private touchAddon = new TouchAddon({
        copy: text => this.copyToClipboard(text),
        paste: () => this.pasteFromClipboard(),
        getFontSize: () => this.getFontSize(),
        setFontSize: size => this.setFontSize(size),
    });
    private extraKeysAddon?: ExtraKeysAddon;
    private webglAddon?: WebglAddon;
    private canvasAddon?: CanvasAddon;
    private zmodemAddon?: ZmodemAddon;

    private socket?: WebSocket;
    private token: string;
    private opened = false;
    private title?: string;
    private titleFixed?: string;
    // KK: the size overlay pops up every time the soft keyboard opens/closes, hide it on touch devices
    private isTouch = window.matchMedia('(pointer: coarse)').matches;
    private resizeOverlay = !this.isTouch;
    // KK: font size picked by pinch / A-/A+ on this device; wins over the default, url and server font size
    private userFontSize = this.isTouch ? loadUserFontSize() : undefined;
    private reconnect = true;
    private doReconnect = true;
    private closeOnDisconnect = false;

    private writeFunc = (data: ArrayBuffer) => this.writeData(new Uint8Array(data));

    constructor(
        private options: XtermOptions,
        private sendCb: () => void
    ) {}

    dispose() {
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables.length = 0;
    }

    @bind
    private register<T extends IDisposable>(d: T): T {
        this.disposables.push(d);
        return d;
    }

    @bind
    public sendFile(files: FileList) {
        this.zmodemAddon?.sendFile(files);
    }

    @bind
    public async refreshToken() {
        try {
            const resp = await fetch(this.options.tokenUrl);
            if (resp.ok) {
                const json = await resp.json();
                this.token = json.token;
            }
        } catch (e) {
            console.error(`[ttyd] fetch ${this.options.tokenUrl}: `, e);
        }
    }

    @bind
    private onWindowUnload(event: BeforeUnloadEvent) {
        event.preventDefault();
        if (this.socket?.readyState === WebSocket.OPEN) {
            const message = 'Close terminal? this will also terminate the command.';
            event.returnValue = message;
            return message;
        }
        return undefined;
    }

    @bind
    public open(parent: HTMLElement) {
        this.terminal = new Terminal(this.options.termOptions);
        const { terminal, fitAddon, overlayAddon, clipboardAddon, webLinksAddon } = this;
        window.term = terminal as TtydTerminal;
        window.term.fit = () => {
            this.fitAddon.fit();
        };

        terminal.loadAddon(fitAddon);
        terminal.loadAddon(overlayAddon);
        terminal.loadAddon(clipboardAddon);
        terminal.loadAddon(webLinksAddon);

        // KK: apply terminal options from the url (fontSize, theme, ...) before the first fit. They're
        // otherwise only applied once the server sends its preferences, which is after the shell was
        // spawned with the size measured at the default font, so the first screen wraps at the wrong width.
        const { clientOptions } = this.options;
        const urlOptions = this.parseOptsFromUrlQuery(window.location.search);
        for (const [key, value] of Object.entries(urlOptions)) {
            if (key in clientOptions) continue;
            terminal.options[key] = value instanceof Object ? { ...terminal.options[key], ...value } : value;
        }

        if (this.userFontSize !== undefined) terminal.options.fontSize = this.userFontSize;

        terminal.open(parent);
        terminal.loadAddon(this.touchAddon);
        // KK: extra-keys bar on touch devices, shown before the first fit so the shell starts at the final size
        if (this.isTouch) {
            this.extraKeysAddon = new ExtraKeysAddon(
                parent,
                () => this.fitAddon.fit(),
                this.pasteFromClipboard,
                delta => this.setFontSize(this.getFontSize() + delta)
            );
            terminal.loadAddon(this.extraKeysAddon);
            if (!(urlOptions.disableExtraKeys ?? clientOptions.disableExtraKeys)) this.extraKeysAddon.show();
        }
        this.syncBackground();
        fitAddon.fit();
    }

    private getFontSize(): number {
        return this.terminal.options.fontSize ?? 13;
    }

    // KK: font size from pinch-to-zoom / A-/A+: refit (which resizes the PTY) and remember it on this device
    @bind
    private setFontSize(size: number) {
        size = Math.min(Math.max(Math.round(size), FONT_SIZE_MIN), FONT_SIZE_MAX);
        if (size === this.getFontSize()) return;
        this.terminal.options.fontSize = size;
        this.fitAddon.fit();
        this.userFontSize = size;
        saveUserFontSize(size);
        this.overlayAddon.showOverlay(`${size}px`, 500);
    }

    // KK: copy for the touch selection menu
    @bind
    private async copyToClipboard(text: string) {
        if (!text) return;
        const ok = await copyText(text);
        this.overlayAddon.showOverlay(ok ? 'Copied' : 'Copy failed', 600);
    }

    // KK: paste for the extra-keys bar and the touch selection menu. Uses the Clipboard API when the
    // browser (and every parent iframe's permissions policy) allows it, else a dialog with a native textarea.
    @bind
    private async pasteFromClipboard() {
        const { terminal } = this;
        const wasFocused = document.activeElement === terminal.textarea;
        const text = await readText();
        if (text !== undefined) {
            if (text) terminal.paste(text);
            // not while the textarea still has focus: on Android that reopens a closed soft keyboard
            if (wasFocused && document.activeElement !== terminal.textarea) terminal.focus();
            return;
        }
        showPasteDialog(
            pasted => terminal.paste(pasted),
            () => terminal.focus()
        );
    }

    // KK: paint the page with the terminal background so the padding around xterm doesn't show white
    @bind
    private syncBackground() {
        const background = this.terminal.options.theme?.background;
        if (background) document.body.style.backgroundColor = background;
        this.extraKeysAddon?.syncColors();
    }

    // KK: on mobile the soft keyboard shrinks the visual viewport but not the layout viewport,
    // so the prompt ends up hidden behind the keyboard. Size the page to the visual viewport instead.
    @bind
    private onVisualViewportResize() {
        const vv = window.visualViewport;
        if (!vv) return;
        document.documentElement.style.height = `${vv.height}px`;
        window.scrollTo(0, 0);
        this.fitAddon.fit();
        this.terminal.scrollToBottom();
    }

    @bind
    private initListeners() {
        const { terminal, fitAddon, overlayAddon, register, sendData } = this;
        register(
            terminal.onTitleChange(data => {
                if (data && data !== '' && !this.titleFixed) {
                    document.title = data + ' | ' + this.title;
                }
            })
        );
        register(
            terminal.onData(data => sendData(this.extraKeysAddon ? this.extraKeysAddon.transformInput(data) : data))
        );
        register(terminal.onBinary(data => sendData(Uint8Array.from(data, v => v.charCodeAt(0)))));
        register(
            terminal.onResize(({ cols, rows }) => {
                const msg = JSON.stringify({ columns: cols, rows: rows });
                this.socket?.send(this.textEncoder.encode(Command.RESIZE_TERMINAL + msg));
                if (this.resizeOverlay) overlayAddon.showOverlay(`${cols}x${rows}`, 300);
            })
        );
        register(
            terminal.onSelectionChange(() => {
                // KK: on touch the selection is built up while dragging; copying happens from the menu
                if (this.isTouch) return;
                if (this.terminal.getSelection() === '') return;
                try {
                    document.execCommand('copy');
                } catch (e) {
                    return;
                }
                this.overlayAddon?.showOverlay('\u2702', 200);
            })
        );
        register(addEventListener(window, 'resize', () => fitAddon.fit()));
        if (this.isTouch && window.visualViewport) {
            register(addEventListener(window.visualViewport, 'resize', this.onVisualViewportResize));
        }
        register(addEventListener(window, 'beforeunload', this.onWindowUnload));
    }

    @bind
    public writeData(data: string | Uint8Array) {
        const { terminal, textEncoder } = this;
        const { limit, highWater, lowWater } = this.options.flowControl;

        this.written += data.length;
        if (this.written > limit) {
            terminal.write(data, () => {
                this.pending = Math.max(this.pending - 1, 0);
                if (this.pending < lowWater) {
                    this.socket?.send(textEncoder.encode(Command.RESUME));
                }
            });
            this.pending++;
            this.written = 0;
            if (this.pending > highWater) {
                this.socket?.send(textEncoder.encode(Command.PAUSE));
            }
        } else {
            terminal.write(data);
        }
    }

    @bind
    public sendData(data: string | Uint8Array) {
        const { socket, textEncoder } = this;
        if (socket?.readyState !== WebSocket.OPEN) return;

        if (typeof data === 'string') {
            const payload = new Uint8Array(data.length * 3 + 1);
            payload[0] = Command.INPUT.charCodeAt(0);
            const stats = textEncoder.encodeInto(data, payload.subarray(1));
            socket.send(payload.subarray(0, (stats.written as number) + 1));
        } else {
            const payload = new Uint8Array(data.length + 1);
            payload[0] = Command.INPUT.charCodeAt(0);
            payload.set(data, 1);
            socket.send(payload);
        }
    }

    @bind
    public connect() {
        this.socket = new WebSocket(this.options.wsUrl, ['tty']);
        const { socket, register } = this;

        socket.binaryType = 'arraybuffer';
        register(addEventListener(socket, 'open', this.onSocketOpen));
        register(addEventListener(socket, 'message', this.onSocketData as EventListener));
        register(addEventListener(socket, 'close', this.onSocketClose as EventListener));
        register(addEventListener(socket, 'error', () => (this.doReconnect = false)));
    }

    @bind
    private onSocketOpen() {
        console.log('[ttyd] websocket connection opened');

        const { textEncoder, terminal, overlayAddon } = this;
        const msg = JSON.stringify({ AuthToken: this.token, columns: terminal.cols, rows: terminal.rows });
        this.socket?.send(textEncoder.encode(msg));

        if (this.opened) {
            terminal.reset();
            terminal.options.disableStdin = false;
            overlayAddon.showOverlay('Reconnected', 300);
        } else {
            this.opened = true;
        }

        this.doReconnect = this.reconnect;
        this.initListeners();
        terminal.focus();
    }

    @bind
    private onSocketClose(event: CloseEvent) {
        console.log(`[ttyd] websocket connection closed with code: ${event.code}`);

        const { refreshToken, connect, doReconnect, overlayAddon } = this;
        overlayAddon.showOverlay('Connection Closed');
        this.dispose();

        // 1000: CLOSE_NORMAL
        if (event.code !== 1000 && doReconnect) {
            overlayAddon.showOverlay('Reconnecting...');
            refreshToken().then(connect);
        } else if (this.closeOnDisconnect) {
            window.close();
        } else {
            const { terminal } = this;
            const keyDispose = terminal.onKey(e => {
                const event = e.domEvent;
                if (event.key === 'Enter') {
                    keyDispose.dispose();
                    overlayAddon.showOverlay('Reconnecting...');
                    refreshToken().then(connect);
                }
            });
            overlayAddon.showOverlay('Press ⏎ to Reconnect');
        }
    }

    @bind
    private parseOptsFromUrlQuery(query: string): Preferences {
        const { terminal } = this;
        const { clientOptions } = this.options;
        const prefs = {} as Preferences;
        const queryObj = Array.from(new URLSearchParams(query) as unknown as Iterable<[string, string]>);

        for (const [k, queryVal] of queryObj) {
            let v = clientOptions[k];
            if (v === undefined) v = terminal.options[k];
            switch (typeof v) {
                case 'boolean':
                    prefs[k] = queryVal === 'true' || queryVal === '1';
                    break;
                case 'number':
                case 'bigint':
                    prefs[k] = Number.parseInt(queryVal, 10);
                    break;
                case 'string':
                    prefs[k] = queryVal;
                    break;
                case 'object':
                    prefs[k] = JSON.parse(queryVal);
                    break;
                default:
                    console.warn(`[ttyd] maybe unknown option: ${k}=${queryVal}, treating as string`);
                    prefs[k] = queryVal;
                    break;
            }
        }

        return prefs;
    }

    @bind
    private onSocketData(event: MessageEvent) {
        const { textDecoder } = this;
        const rawData = event.data as ArrayBuffer;
        const cmd = String.fromCharCode(new Uint8Array(rawData)[0]);
        const data = rawData.slice(1);
        let output = '';
        switch (cmd) {
            case Command.OUTPUT:
                // KK: surface `kk_output@` markers to the console for lab checks
                output = textDecoder.decode(data);
                if (output.includes('kk_output@') && !output.includes('kk_output@$')) {
                    console.log(`[ttyd] ${output}`);
                }
                this.writeFunc(data);
                break;
            case Command.SET_WINDOW_TITLE:
                this.title = textDecoder.decode(data);
                document.title = this.title;
                break;
            case Command.SET_PREFERENCES:
                this.applyPreferences({
                    ...this.options.clientOptions,
                    ...JSON.parse(textDecoder.decode(data)),
                    ...this.parseOptsFromUrlQuery(window.location.search),
                } as Preferences);
                break;
            default:
                console.warn(`[ttyd] unknown command: ${cmd}`);
                break;
        }
    }

    @bind
    private applyPreferences(prefs: Preferences) {
        const { terminal, fitAddon, register } = this;
        // KK: the user's own font size choice on this device beats the server's / url's
        if (this.userFontSize !== undefined) prefs.fontSize = this.userFontSize;
        // KK: on phones, cap the server's font size (labs start ttyd with `-t fontSize 16`, which leaves
        // only ~39 columns on a phone). A size from the url or the user is left alone, as are desktops and
        // tablets. Uses the screen's short side so rotating the phone doesn't change the size.
        else if (
            this.isTouch &&
            Math.min(window.screen.width, window.screen.height) < PHONE_MAX_SCREEN_WIDTH &&
            typeof prefs.fontSize === 'number' &&
            prefs.fontSize > PHONE_FONT_SIZE_MAX &&
            !('fontSize' in this.parseOptsFromUrlQuery(window.location.search))
        ) {
            console.log(`[ttyd] phone screen: fontSize ${prefs.fontSize} -> ${PHONE_FONT_SIZE_MAX}`);
            prefs.fontSize = PHONE_FONT_SIZE_MAX;
        }
        if (prefs.enableZmodem || prefs.enableTrzsz) {
            this.zmodemAddon = new ZmodemAddon({
                zmodem: prefs.enableZmodem,
                trzsz: prefs.enableTrzsz,
                windows: prefs.isWindows,
                trzszDragInitTimeout: prefs.trzszDragInitTimeout,
                onSend: this.sendCb,
                sender: this.sendData,
                writer: this.writeData,
            });
            this.writeFunc = data => this.zmodemAddon?.consume(data);
            terminal.loadAddon(register(this.zmodemAddon));
        }

        for (const [key, value] of Object.entries(prefs)) {
            switch (key) {
                case 'rendererType':
                    this.setRendererType(value);
                    break;
                case 'disableLeaveAlert':
                    if (value) {
                        window.removeEventListener('beforeunload', this.onWindowUnload);
                        console.log('[ttyd] Leave site alert disabled');
                    }
                    break;
                case 'disableResizeOverlay':
                    if (value) {
                        console.log('[ttyd] Resize overlay disabled');
                        this.resizeOverlay = false;
                    }
                    break;
                case 'disableReconnect':
                    if (value) {
                        console.log('[ttyd] Reconnect disabled');
                        this.reconnect = false;
                        this.doReconnect = false;
                    }
                    break;
                case 'disableExtraKeys':
                    if (value && this.extraKeysAddon?.visible) {
                        console.log('[ttyd] Extra keys bar disabled');
                        this.extraKeysAddon.hide();
                    }
                    break;
                case 'enableZmodem':
                    if (value) console.log('[ttyd] Zmodem enabled');
                    break;
                case 'enableTrzsz':
                    if (value) console.log('[ttyd] trzsz enabled');
                    break;
                case 'trzszDragInitTimeout':
                    if (value) console.log(`[ttyd] trzsz drag init timeout: ${value}`);
                    break;
                case 'enableSixel':
                    if (value) {
                        terminal.loadAddon(register(new ImageAddon()));
                        console.log('[ttyd] Sixel enabled');
                    }
                    break;
                case 'closeOnDisconnect':
                    if (value) {
                        console.log('[ttyd] close on disconnect enabled (Reconnect disabled)');
                        this.closeOnDisconnect = true;
                        this.reconnect = false;
                        this.doReconnect = false;
                    }
                    break;
                case 'titleFixed':
                    if (!value || value === '') return;
                    console.log(`[ttyd] setting fixed title: ${value}`);
                    this.titleFixed = value;
                    document.title = value;
                    break;
                case 'isWindows':
                    if (value) console.log('[ttyd] is windows');
                    break;
                case 'unicodeVersion':
                    switch (value) {
                        case 6:
                        case '6':
                            console.log('[ttyd] setting Unicode version: 6');
                            break;
                        case 11:
                        case '11':
                        default:
                            console.log('[ttyd] setting Unicode version: 11');
                            terminal.loadAddon(new Unicode11Addon());
                            terminal.unicode.activeVersion = '11';
                            break;
                    }
                    break;
                default:
                    console.log(`[ttyd] option: ${key}=${JSON.stringify(value)}`);
                    if (terminal.options[key] instanceof Object) {
                        terminal.options[key] = Object.assign({}, terminal.options[key], value);
                    } else {
                        terminal.options[key] = value;
                    }
                    if (key.indexOf('font') === 0) fitAddon.fit();
                    if (key === 'theme') this.syncBackground();
                    break;
            }
        }
    }

    @bind
    private setRendererType(value: RendererType) {
        const { terminal } = this;
        const disposeCanvasRenderer = () => {
            try {
                this.canvasAddon?.dispose();
            } catch {
                // ignore
            }
            this.canvasAddon = undefined;
        };
        const disposeWebglRenderer = () => {
            try {
                this.webglAddon?.dispose();
            } catch {
                // ignore
            }
            this.webglAddon = undefined;
        };
        const enableCanvasRenderer = () => {
            if (this.canvasAddon) return;
            this.canvasAddon = new CanvasAddon();
            disposeWebglRenderer();
            try {
                this.terminal.loadAddon(this.canvasAddon);
                console.log('[ttyd] canvas renderer loaded');
            } catch (e) {
                console.log('[ttyd] canvas renderer could not be loaded, falling back to dom renderer', e);
                disposeCanvasRenderer();
            }
        };
        const enableWebglRenderer = () => {
            if (this.webglAddon) return;
            this.webglAddon = new WebglAddon();
            disposeCanvasRenderer();
            try {
                this.webglAddon.onContextLoss(() => {
                    this.webglAddon?.dispose();
                });
                terminal.loadAddon(this.webglAddon);
                console.log('[ttyd] WebGL renderer loaded');
            } catch (e) {
                // KK: fall back to the dom renderer, not canvas: the canvas addon sizes its layers for
                // devicePixelRatio 1 but draws glyphs at the real ratio, so on high-dpi phones the text
                // comes out 2-3x too big and clipped.
                console.log('[ttyd] WebGL renderer could not be loaded, falling back to dom renderer', e);
                disposeWebglRenderer();
            }
        };

        switch (value) {
            case 'canvas':
                enableCanvasRenderer();
                break;
            case 'webgl':
                enableWebglRenderer();
                break;
            case 'dom':
                disposeWebglRenderer();
                disposeCanvasRenderer();
                console.log('[ttyd] dom renderer loaded');
                break;
            default:
                break;
        }
    }
}
