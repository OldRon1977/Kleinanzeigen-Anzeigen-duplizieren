import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import helper from '../helper.user.js';
import worker from '../kleinanzeigen-duplizieren.user.js';
import { fixture } from './fixtures.js';

// Textbaustein auf die Auswahl anwenden: Vorpruefung gegen die echte
// Bearbeiten-Seite, Ablauf ueber die Tabs, Abschnitt im Auswahl-Fenster.

const {
    LS_SNIPPET_KEY, TEXT_HASH_PREFIX, LS_TEXT_RESULT_PREFIX,
    loadSnippets, descriptionContainsSnippet, appendSnippetText, precheckSnippet,
    runTextInsert, renderConfirm, processOne, requestTextStop
} = helper;

const EDIT_FORM = fixture('edit-page-form.html');
const SNIP = { id: 'b1', name: 'Privatverkauf', text: 'Privatverkauf, keine Garantie und keine Rücknahme.' };
const noGap = () => 0;

function editDoc(extraText) {
    const doc = new DOMParser().parseFromString(EDIT_FORM, 'text/html');
    if (extraText) {
        const t = doc.querySelector('textarea[name="description"]');
        t.value = t.value + extraText;
    }
    return doc;
}

beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
});

describe('gleiche Regeln wie im Hauptscript', () => {
    it.each([
        ['Jacke\r\n\r\nPrivatverkauf,  keine Garantie\r\nund keine Rücknahme.', SNIP.text],
        ['Jacke', SNIP.text],
        ['', 'x'],
        ['a  b', 'a b']
    ])('descriptionContainsSnippet(%j)', (desc, text) => {
        expect(descriptionContainsSnippet(desc, text)).toBe(worker.descriptionContainsSnippet(desc, text));
    });

    it.each([['Jacke.\n\n ', ' Privat. '], ['', 'x'], ['a', 'b']])('appendSnippetText(%j)', (desc, text) => {
        expect(appendSnippetText(desc, text)).toBe(worker.appendSnippetText(desc, text));
    });

    it('liest, was das Hauptscript speichert', () => {
        worker.saveSnippets([SNIP, { id: 'b2', name: 'Versand', text: 'Versand möglich.' }]);
        expect(localStorage.getItem(LS_SNIPPET_KEY)).not.toBeNull();
        expect(loadSnippets()).toEqual(worker.loadSnippets());
    });

    it('verwirft IDs, die nicht in den Hash passen', () => {
        localStorage.setItem(LS_SNIPPET_KEY, JSON.stringify([SNIP, { id: 'a b"', name: 'x', text: 'y' }]));
        expect(loadSnippets()).toEqual([SNIP]);
    });
});

describe('precheckSnippet auf der echten Bearbeiten-Seite', () => {
    it('Text fehlt: Tab öffnen', () => {
        expect(precheckSnippet(editDoc(), SNIP)).toEqual({ action: 'open' });
    });

    it('Text schon enthalten: überspringen', () => {
        expect(precheckSnippet(editDoc('\n\n' + SNIP.text), SNIP).action).toBe('skip');
    });

    it('Ergebnis über maxlength: überspringen mit Länge', () => {
        const r = precheckSnippet(editDoc(), { id: 'x', name: 'x', text: 'x'.repeat(4000) });
        expect(r.action).toBe('skip');
        expect(r.reason).toMatch(/zu lang \(\d+ von 4000 Zeichen\)/);
    });

    it('ohne Beschreibung: Fehler', () => {
        const doc = new DOMParser().parseFromString('<form></form>', 'text/html');
        expect(precheckSnippet(doc, SNIP).action).toBe('fail');
    });
});

describe('runTextInsert', () => {
    const ads = [
        { adId: '1', title: 'A' }, { adId: '2', title: 'B' }, { adId: '3', title: 'C' },
        { adId: '4', title: 'D' }, { adId: '5', title: 'E' }
    ];

    it('prüft vorab, öffnet nur nötige Tabs und ordnet die Ergebnisse zu', async () => {
        const fetchDoc = vi.fn(async (id) => {
            if (id === '2') return editDoc('\n\n' + SNIP.text);
            if (id === '5') throw new Error('Bearbeiten-Seite: HTTP 500');
            return editDoc();
        });
        const answers = { 1: { ok: true }, 3: { ok: true, warning: 'already_present' }, 4: { ok: false, code: 'save_unconfirmed', error: 'save_unconfirmed' } };
        const process = vi.fn(async (item) => answers[item.adId]);
        const gap = vi.fn(() => 0);

        const state = await runTextInsert(ads, SNIP, null, { fetchDoc, process, gapMs: gap });

        expect(process.mock.calls.map((c) => c[0].adId)).toEqual(['1', '3', '4']);
        expect(process.mock.calls[0][1]).toEqual({ hash: TEXT_HASH_PREFIX + 'b1', prefix: LS_TEXT_RESULT_PREFIX });
        expect(state.done.map((d) => d.adId)).toEqual(['1']);
        expect(state.skipped.map((d) => [d.adId, d.reason])).toEqual([['2', 'Text schon enthalten'], ['3', 'Text schon enthalten']]);
        expect(state.failed.map((d) => [d.adId, d.error])).toEqual([['4', 'Speichern nicht bestätigt'], ['5', 'Bearbeiten-Seite: HTTP 500']]);
        // Pause nur zwischen zwei geöffneten Tabs, nicht davor.
        expect(gap).toHaveBeenCalledTimes(2);
    });

    it('Stop: keine weitere Anzeige nach dem Klick', async () => {
        const process = vi.fn(async () => { requestTextStop(); return { ok: true }; });
        const fetchDoc = vi.fn(async () => editDoc());
        const state = await runTextInsert(ads, SNIP, null, { fetchDoc, process, gapMs: noGap });
        expect(process).toHaveBeenCalledTimes(1);
        expect(fetchDoc).toHaveBeenCalledTimes(1);
        expect(state.aborted).toBe(true);
        expect(state.done).toHaveLength(1);
    });
});

describe('processOne mit Auftrag', () => {
    let tab;
    beforeEach(() => {
        vi.useFakeTimers();
        tab = { closed: false };
        globalThis.GM_openInTab = vi.fn(() => ({ close() { tab.closed = true; }, get closed() { return tab.closed; } }));
    });
    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.GM_openInTab;
    });

    it('öffnet mit #kaText= und wartet auf ka-text-result-', async () => {
        const p = processOne({ adId: '1000000001', title: 'A' }, { hash: '#kaText=b1', prefix: LS_TEXT_RESULT_PREFIX });
        expect(String(globalThis.GM_openInTab.mock.calls[0][0]))
            .toBe('https://www.kleinanzeigen.de/p-anzeige-bearbeiten.html?adId=1000000001#kaText=b1');
        localStorage.setItem('ka-batch-result-1000000001', 'ok'); // fremder Schlüssel zählt nicht
        await vi.advanceTimersByTimeAsync(1500);
        localStorage.setItem(LS_TEXT_RESULT_PREFIX + '1000000001', 'ok');
        await vi.advanceTimersByTimeAsync(1500);
        const res = await p;
        expect(res.ok).toBe(true);
        expect(tab.closed).toBe(true);
        expect(localStorage.getItem(LS_TEXT_RESULT_PREFIX + '1000000001')).toBeNull();
    });
});

describe('Abschnitt im Auswahl-Fenster', () => {
    const MATCHES = [
        { adId: '1001', title: 'Fahrrad', endText: '', daysLeft: 40, ageDays: 20 },
        { adId: '1002', title: 'Stuhl', endText: '', daysLeft: 50, ageDays: 10 }
    ];
    const overlay = () => document.getElementById('ka-batch-overlay');
    const textButton = () => overlay().querySelector('button[data-ka-action="text"]');
    const buttonByText = (t) => Array.from(overlay().querySelectorAll('button')).find((b) => b.textContent === t);

    afterEach(() => vi.restoreAllMocks());

    it('ohne Bausteine: Hinweis, kein Knopf', async () => {
        await renderConfirm(MATCHES, [], () => {}, { source: 'json', onText: vi.fn() });
        expect(overlay().querySelector('[data-ka-text="none"]')).not.toBeNull();
        expect(textButton()).toBeNull();
    });

    it('wendet den gewählten Baustein auf die Auswahl an', async () => {
        worker.saveSnippets([SNIP, { id: 'b2', name: 'Versand', text: 'Versand möglich.' }]);
        const onText = vi.fn();
        await renderConfirm(MATCHES, [], () => {}, { source: 'json', onText });

        expect(textButton().disabled).toBe(true);
        expect(textButton().textContent).toBe('In Auswahl einfügen (0)');
        buttonByText('Alle').click();
        expect(textButton().textContent).toBe('In Auswahl einfügen (2)');

        const select = overlay().querySelector('select[data-ka-text="select"]');
        select.value = 'b2';
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        textButton().click();

        expect(confirm.mock.calls[0][0]).toContain('"Versand" an 2 Anzeige(n)');
        expect(onText).toHaveBeenCalledTimes(1);
        expect(onText.mock.calls[0][0].map((m) => m.adId)).toEqual(['1001', '1002']);
        expect(onText.mock.calls[0][1].id).toBe('b2');
    });

    it('Abbruch in der Rückfrage startet nichts', async () => {
        worker.saveSnippets([SNIP]);
        const onText = vi.fn();
        await renderConfirm(MATCHES, [], () => {}, { source: 'json', onText });
        buttonByText('Alle').click();
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        textButton().click();
        expect(onText).not.toHaveBeenCalled();
    });
});
