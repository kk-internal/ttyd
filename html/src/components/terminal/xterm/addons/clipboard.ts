// KK: clipboard helpers for touch devices.
// The async Clipboard API needs a secure context, and inside iframes it also needs the parent frames to
// delegate `clipboard-read` / `clipboard-write` (allow="..."). Labs embed the terminal in nested iframes,
// so every call has a fallback that works without any permission.

// Copy text to the clipboard. Must be called from a user gesture for the fallback to work.
export async function copyText(text: string): Promise<boolean> {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // blocked by permissions policy: fall through
        }
    }
    return execCommandCopy(text);
}

function execCommandCopy(text: string): boolean {
    const previous = document.activeElement as HTMLElement | null;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS ignores select()
    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch {
        ok = false;
    }
    ta.remove();
    previous?.focus({ preventScroll: true });
    return ok;
}

// Read text from the clipboard, or undefined if the browser won't let us.
export async function readText(): Promise<string | undefined> {
    if (!navigator.clipboard?.readText || !window.isSecureContext) return undefined;
    try {
        return await navigator.clipboard.readText();
    } catch {
        return undefined;
    }
}

// Fallback for paste: a dialog with a real textarea, where the platform's own long-press -> Paste always
// works. Calls onText with the pasted text, or nothing on cancel.
export function showPasteDialog(onText: (text: string) => void, onClose: () => void) {
    const backdrop = document.createElement('div');
    backdrop.className = 'kk-paste-dialog';
    backdrop.innerHTML = `
        <div class="kk-paste-dialog-box" role="dialog" aria-label="Paste into terminal">
            <label for="kk-paste-input">Long-press the box below and choose <b>Paste</b>, then tap Send.</label>
            <textarea id="kk-paste-input" rows="4" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
            <div class="kk-paste-dialog-buttons">
                <button type="button" data-action="cancel">Cancel</button>
                <button type="button" data-action="send" class="kk-primary">Send</button>
            </div>
        </div>`;
    const input = backdrop.querySelector('textarea') as HTMLTextAreaElement;
    const close = () => {
        backdrop.remove();
        onClose();
    };
    backdrop.addEventListener('click', e => {
        const target = e.target as HTMLElement;
        if (target === backdrop || target.dataset.action === 'cancel') {
            close();
        } else if (target.dataset.action === 'send') {
            const text = input.value;
            backdrop.remove();
            if (text) onText(text);
            onClose();
        }
    });
    document.body.appendChild(backdrop);
    input.focus();
}
