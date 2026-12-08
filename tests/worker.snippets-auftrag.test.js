import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fixture } from './fixtures.js';
import worker from '../kleinanzeigen-duplizieren.user.js';

// Textbaustein per Auftrag aus dem Helper (#kaText=<id>) auf der echten
// Bearbeiten-Seite, und die Rueckmeldung auf der Bestaetigungsseite einer
// Bearbeitung (Fixture: Server-HTML, live gespeichert, anonymisiert).
// Eigene Datei: der Ablauf startet den Popup-Wegklicker mit echten Timern.

const {
    CONFIG, findSaveButton, findDescriptionField, saveSnippets, descriptionContainsSnippet,
    insertSnippetAndSave, handleConfirmationPage, textSnippetIdFromHash, init,
    TEXT_MARKER_KEY, LS_TEXT_RESULT_PREFIX, SNIPPET_BAR_ID
} = worker;

const EDIT_FORM = fixture('edit-page-form.html');
const AD = '1000000001';
const SNIP = { id: 'b1', name: 'Privatverkauf', text: 'Privatverkauf, keine Garantie und keine Rücknahme.' };
const result = () => localStorage.getItem(LS_TEXT_RESULT_PREFIX + AD);
const marker = () => sessionStorage.getItem(TEXT_MARKER_KEY);

function loadEditPage(hash) {
    window.history.replaceState({}, '', '/p-anzeige-bearbeiten.html?adId=' + AD + (hash || ''));
    document.head.innerHTML = '';
    document.body.innerHTML = EDIT_FORM;
}

// Was beim Klick auf "Anzeige speichern" im Formular steht.
function watchSaveClick() {
    const seen = { clicks: 0 };
    findSaveButton().addEventListener('click', () => {
        seen.clicks++;
        seen.description = findDescriptionField(document).value;
        const id = document.querySelector('input[name="adId"]');
        seen.adId = id ? id.value : null;
        seen.marker = marker();
    });
    return seen;
}

beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    CONFIG.DUPLICATE_READY_SETTLE_MS = 0;
    CONFIG.TEXT_SETTLE_MS = 0;
    CONFIG.SAVE_WATCHDOG_TIMEOUT_MS = 60 * 60 * 1000;
    CONFIG.POPUP_POLL_TIMEOUT_MS = 50;
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    saveSnippets([SNIP]);
});

afterEach(() => {
    vi.useRealTimers();
    delete global.fetch;
    window.history.replaceState({}, '', '/');
});

describe('textSnippetIdFromHash', () => {
    it.each([
        ['#kaText=b1', 'b1'],
        ['#kaText=bmh3k2x9a', 'bmh3k2x9a'],
        ['#kaText=', null],
        ['#kaText=a%22b', null],
        ['#kaText=' + 'x'.repeat(41), null],
        ['#smartRepublish', null],
        ['', null]
    ])('%s -> %s', (hash, id) => {
        expect(textSnippetIdFromHash(hash)).toBe(id);
    });
});

describe('Auftrag auf der Bearbeiten-Seite', () => {
    it('hängt an, lässt das adId-Feld stehen, setzt den Marker und speichert', async () => {
        loadEditPage('#kaText=b1');
        const before = findDescriptionField(document).value;
        const seen = watchSaveClick();

        await insertSnippetAndSave('b1');

        expect(seen.clicks).toBe(1);
        expect(seen.adId).toBe(AD);
        expect(seen.description.startsWith(before.replace(/\s+$/, ''))).toBe(true);
        expect(descriptionContainsSnippet(seen.description, SNIP.text)).toBe(true);
        expect(JSON.parse(seen.marker).v).toBe(AD);
        expect(result()).toBeNull();
    });

    it('Text schon enthalten: meldet ok:already_present und speichert nicht', async () => {
        loadEditPage('#kaText=b1');
        const f = findDescriptionField(document);
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        set.call(f, f.value + '\n\n' + SNIP.text);
        const seen = watchSaveClick();

        await insertSnippetAndSave('b1');

        expect(seen.clicks).toBe(0);
        expect(result()).toBe('ok:already_present');
        expect(marker()).toBeNull();
    });

    it('unbekannter Baustein: Fehler, nichts gespeichert', async () => {
        loadEditPage('#kaText=zz');
        const seen = watchSaveClick();
        await insertSnippetAndSave('zz');
        expect(seen.clicks).toBe(0);
        expect(result()).toBe('error:snippet_missing');
    });

    it('zu lang: Fehler mit Länge, nichts gespeichert', async () => {
        saveSnippets([{ id: 'big', name: 'Lang', text: 'x'.repeat(3990) }]);
        loadEditPage('#kaText=big');
        const before = findDescriptionField(document).value;
        const seen = watchSaveClick();
        await insertSnippetAndSave('big');
        expect(seen.clicks).toBe(0);
        expect(result()).toMatch(/^error:too_long:\d+$/);
        expect(findDescriptionField(document).value).toBe(before);
    });

    it('ohne adId-Feld: Fehler, nichts gespeichert (sonst Neuanlage)', async () => {
        loadEditPage('#kaText=b1');
        document.querySelector('input[name="adId"]').remove();
        const seen = watchSaveClick();
        await insertSnippetAndSave('b1');
        expect(seen.clicks).toBe(0);
        expect(result()).toBe('error:precondition_failed:adid_input_missing');
    });

    it('verwirft das Formular den Text wieder: Fehler, nichts gespeichert', async () => {
        CONFIG.TEXT_SETTLE_MS = 30;
        loadEditPage('#kaText=b1');
        const f = findDescriptionField(document);
        const original = f.value;
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        f.addEventListener('input', () => setTimeout(() => set.call(f, original), 5));
        const seen = watchSaveClick();

        await insertSnippetAndSave('b1');

        expect(seen.clicks).toBe(0);
        expect(result()).toBe('error:insert_lost');
    });

    it('ohne Navigation nach dem Klick: Watchdog meldet save_failed und räumt den Marker ab', async () => {
        CONFIG.SAVE_WATCHDOG_TIMEOUT_MS = 20;
        loadEditPage('#kaText=b1');
        await insertSnippetAndSave('b1');
        expect(marker()).not.toBeNull();
        await new Promise((r) => setTimeout(r, 60));
        expect(result()).toBe('error:save_failed');
        expect(marker()).toBeNull();
    });

    it('init mit #kaText= startet den Auftrag statt der Textbaustein-Leiste', async () => {
        loadEditPage('#kaText=b1');
        const seen = watchSaveClick();
        init();
        await vi.waitFor(() => expect(seen.clicks).toBe(1));
        expect(document.getElementById(SNIPPET_BAR_ID)).toBeNull();
    });
});

describe('Rückmeldung auf der Bestätigungsseite', () => {
    function setConfirmation(search, title, bodyFixture) {
        window.history.replaceState({}, '', '/p-anzeige-aufgeben-bestaetigung.html' + search);
        document.title = title;
        document.body.innerHTML = fixture(bodyFixture);
    }
    const setMarker = (id) => sessionStorage.setItem(TEXT_MARKER_KEY, JSON.stringify({ v: id, ts: Date.now() }));
    const deletes = () => global.fetch.mock.calls.filter((c) => String(c[0]).includes('loeschen'));

    it('Bestätigung der Bearbeitung derselben Anzeige: ok, nichts gelöscht', async () => {
        setMarker(AD);
        setConfirmation('?adId=' + AD + '&uuid=00000000-0000-4000-8000-000000000000&edited=true',
            'Deine Änderungen gehen bald online | kleinanzeigen.de', 'bestaetigung-bearbeitet.html');
        await handleConfirmationPage();
        expect(result()).toBe('ok');
        expect(marker()).toBeNull();
        expect(deletes()).toHaveLength(0);
    });

    it('Bestätigung für eine andere adId: save_unconfirmed', async () => {
        setMarker(AD);
        setConfirmation('?adId=1000000002&uuid=x&edited=true',
            'Deine Änderungen gehen bald online | kleinanzeigen.de', 'bestaetigung-bearbeitet.html');
        await handleConfirmationPage();
        expect(result()).toBe('error:save_unconfirmed');
    });

    it('Bestätigung einer Neuanlage: save_unconfirmed', async () => {
        setMarker(AD);
        setConfirmation('?adId=' + AD, 'Geschafft | kleinanzeigen.de', 'bestaetigung-ok.html');
        await handleConfirmationPage();
        expect(result()).toBe('error:save_unconfirmed');
    });

    it('Fehlerseite: save_unconfirmed', async () => {
        setMarker(AD);
        setConfirmation('?adId=' + AD + '&edited=true', 'Fehler | 400', 'bestaetigung-fehler.html');
        await handleConfirmationPage();
        expect(result()).toBe('error:save_unconfirmed');
    });

    it('ohne Marker keine Rückmeldung', async () => {
        setConfirmation('?adId=' + AD + '&edited=true',
            'Deine Änderungen gehen bald online | kleinanzeigen.de', 'bestaetigung-bearbeitet.html');
        await handleConfirmationPage();
        expect(result()).toBeNull();
    });
});
