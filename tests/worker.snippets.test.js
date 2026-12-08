import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker from '../kleinanzeigen-duplizieren.user.js';
import { fixture } from './fixtures.js';

// Textbausteine: Speicher, Einfuegen in die echte Beschreibung der
// Bearbeiten-Seite und von "Anzeige aufgeben" Schritt 2, Leiste und Dialog.

const {
    SNIPPET_STORAGE_KEY, SNIPPET_BAR_ID, SNIPPET_DIALOG_ID, DESCRIPTION_MAX_LENGTH,
    loadSnippets, saveSnippets, descriptionContainsSnippet, appendSnippetText,
    findDescriptionField, insertSnippet, insertSnippetWithFeedback,
    createSnippetBar, openSnippetManager, init
} = worker;

const EDIT_FORM = fixture('edit-page-form.html');
const STEP2_FORM = fixture('post-ad-step2-form.html');

const HAFTUNG = { id: 'b1', name: 'Privatverkauf', text: 'Privatverkauf, keine Garantie und keine Rücknahme.' };
const VERSAND = { id: 'b2', name: 'Versand', text: 'Versand gegen Aufpreis möglich.' };

// React merkt sich den letzten Wert ueber einen eigenen Setter auf dem
// Element. Ein el.value = x laeuft durch diesen Setter, React sieht keine
// Aenderung und setzt beim naechsten Render den alten Wert. Nachgebildet wird
// genau das: direkte Zuweisung wird mitgezaehlt, der Wert kommt beim "Render"
// zurueck, wenn kein input-Event mit dem neuen Wert ankam.
function reactLikeField(el) {
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    let state = desc.get.call(el);
    const tracker = { direct: 0 };
    Object.defineProperty(el, 'value', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(v) { tracker.direct++; desc.set.call(this, v); }
    });
    el.addEventListener('input', () => { state = desc.get.call(el); });
    tracker.rerender = () => { desc.set.call(el, state); };
    return tracker;
}

beforeEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    localStorage.clear();
});

describe('Speicher', () => {
    it('liest gespeicherte Bausteine zurück', () => {
        expect(saveSnippets([HAFTUNG, VERSAND])).toBe(true);
        expect(loadSnippets()).toEqual([HAFTUNG, VERSAND]);
        expect(JSON.parse(localStorage.getItem(SNIPPET_STORAGE_KEY))).toHaveLength(2);
    });

    it('leerer oder kaputter Speicher ergibt eine leere Liste', () => {
        expect(loadSnippets()).toEqual([]);
        localStorage.setItem(SNIPPET_STORAGE_KEY, '{kaputt');
        expect(loadSnippets()).toEqual([]);
        localStorage.setItem(SNIPPET_STORAGE_KEY, '{"a":1}');
        expect(loadSnippets()).toEqual([]);
    });

    it('verwirft Einträge ohne Text oder in falscher Form', () => {
        localStorage.setItem(SNIPPET_STORAGE_KEY, JSON.stringify([
            HAFTUNG, { id: 'x', name: 'leer', text: '   ' }, { name: 'ohne id', text: 'a' }, null, 'text'
        ]));
        expect(loadSnippets()).toEqual([HAFTUNG]);
    });
});

describe('Text anhängen und wiedererkennen', () => {
    it('hängt mit einer Leerzeile an und entfernt Leerraum am Ende', () => {
        expect(appendSnippetText('Schöne Jacke.\n\n  ', ' Privat. ')).toBe('Schöne Jacke.\n\nPrivat.');
        expect(appendSnippetText('', 'Privat.')).toBe('Privat.');
    });

    it('erkennt den Baustein trotz anderer Umbrüche und Leerzeichen', () => {
        const desc = 'Jacke\r\n\r\nPrivatverkauf,  keine Garantie\r\nund keine Rücknahme.';
        expect(descriptionContainsSnippet(desc, HAFTUNG.text)).toBe(true);
        expect(descriptionContainsSnippet(desc, VERSAND.text)).toBe(false);
        expect(descriptionContainsSnippet(desc, '   ')).toBe(false);
    });
});

describe.each([
    ['Bearbeiten-Seite', EDIT_FORM],
    ['Anzeige aufgeben Schritt 2', STEP2_FORM]
])('Einfügen in die echte Beschreibung (%s)', (_, html) => {
    beforeEach(() => { document.body.innerHTML = html; });

    it('findet das Beschreibungsfeld mit maxlength 4000', () => {
        const f = findDescriptionField(document);
        expect(f).not.toBeNull();
        expect(f.maxLength).toBe(DESCRIPTION_MAX_LENGTH);
    });

    it('fügt über den nativen Setter ein, React behält den Wert', () => {
        const f = findDescriptionField(document);
        const before = f.value;
        const react = reactLikeField(f);
        const events = [];
        f.addEventListener('input', () => events.push('input'));
        f.addEventListener('change', () => events.push('change'));

        const r = insertSnippet(f, HAFTUNG);

        expect(r.status).toBe('inserted');
        expect(react.direct).toBe(0);
        expect(events).toEqual(['input', 'change']);
        react.rerender();
        expect(f.value).toBe(appendSnippetText(before, HAFTUNG.text));
        expect(f.value.endsWith('\n\n' + HAFTUNG.text) || before.trim() === '').toBe(true);
    });

    it('fügt denselben Baustein kein zweites Mal ein', () => {
        const f = findDescriptionField(document);
        insertSnippet(f, HAFTUNG);
        const once = f.value;
        const events = [];
        f.addEventListener('input', () => events.push('input'));
        expect(insertSnippet(f, HAFTUNG).status).toBe('already_present');
        expect(f.value).toBe(once);
        expect(events).toEqual([]);
    });

    it('ändert nichts, wenn das Ergebnis über maxlength läge', () => {
        const f = findDescriptionField(document);
        const before = f.value;
        const big = { id: 'b3', name: 'Lang', text: 'x'.repeat(DESCRIPTION_MAX_LENGTH + 1) };
        const r = insertSnippet(f, big);
        expect(r.status).toBe('too_long');
        expect(r.max).toBe(DESCRIPTION_MAX_LENGTH);
        expect(f.value).toBe(before);
    });
});

describe('Einfügen ohne Feld und mit Rückmeldung', () => {
    it('meldet fehlendes Beschreibungsfeld', () => {
        expect(insertSnippet(null, HAFTUNG).status).toBe('no_field');
        insertSnippetWithFeedback(HAFTUNG);
        expect(document.querySelector('.ka-notification.error').textContent).toMatch(/Keine Beschreibung/);
    });

    it('nimmt ohne maxlength-Attribut 4000 Zeichen als Grenze', () => {
        document.body.innerHTML = '<form><textarea name="description"></textarea></form>';
        const f = findDescriptionField(document);
        expect(insertSnippet(f, { id: 'a', name: 'a', text: 'x'.repeat(4001) }).status).toBe('too_long');
        expect(insertSnippet(f, { id: 'a', name: 'a', text: 'x'.repeat(4000) }).status).toBe('inserted');
    });
});

describe('Leiste und Auswahl', () => {
    beforeEach(() => { document.body.innerHTML = EDIT_FORM; });

    it('Klick auf einen Baustein im Menü fügt genau diesen ein', () => {
        saveSnippets([HAFTUNG, VERSAND]);
        createSnippetBar();
        const bar = document.getElementById(SNIPPET_BAR_ID);
        bar.querySelector('.ka-snippet-toggle').click();
        const items = Array.from(bar.querySelectorAll('.ka-snippet-item'));
        expect(items.map(b => b.textContent)).toEqual(['Privatverkauf', 'Versand', 'Verwalten …']);
        expect(bar.querySelector('.ka-snippet-toggle').getAttribute('aria-expanded')).toBe('true');

        items[1].click();

        const f = findDescriptionField(document);
        expect(descriptionContainsSnippet(f.value, VERSAND.text)).toBe(true);
        expect(descriptionContainsSnippet(f.value, HAFTUNG.text)).toBe(false);
        expect(bar.querySelector('.ka-snippet-menu')).toBeNull();
        expect(document.querySelector('.ka-notification.success').textContent).toMatch(/selbst speichern/);
    });

    it('ohne Bausteine öffnet der Knopf direkt die Verwaltung', () => {
        createSnippetBar();
        document.querySelector('.ka-snippet-toggle').click();
        expect(document.getElementById(SNIPPET_DIALOG_ID)).not.toBeNull();
        expect(document.querySelector('.ka-snippet-menu')).toBeNull();
    });

    it('legt die Leiste nur einmal an und außerhalb des Formulars', () => {
        createSnippetBar();
        createSnippetBar();
        expect(document.querySelectorAll('#' + SNIPPET_BAR_ID)).toHaveLength(1);
        expect(document.getElementById(SNIPPET_BAR_ID).closest('form')).toBeNull();
    });
});

describe('Verwaltung', () => {
    function rows() { return Array.from(document.querySelectorAll('.ka-snippet-row')); }
    function type(el, v) { el.value = v; el.dispatchEvent(new Event('input')); }

    it('speichert neue und geänderte Bausteine, leere fallen weg', () => {
        saveSnippets([HAFTUNG]);
        openSnippetManager();
        expect(rows()).toHaveLength(1);
        type(rows()[0].querySelector('.ka-snippet-text'), 'Privatverkauf ohne Garantie.');

        document.querySelector('.ka-snippet-add').click();
        type(rows()[1].querySelector('.ka-snippet-name'), '  ');
        type(rows()[1].querySelector('.ka-snippet-text'), ' Nur Abholung. ');
        document.querySelector('.ka-snippet-add').click(); // bleibt leer

        document.querySelector('.ka-snippet-save').click();

        const saved = loadSnippets();
        expect(saved.map(s => [s.name, s.text])).toEqual([
            ['Privatverkauf', 'Privatverkauf ohne Garantie.'],
            ['Baustein 2', 'Nur Abholung.']
        ]);
        expect(saved[0].id).toBe('b1');
        expect(JSON.parse(localStorage.getItem(SNIPPET_STORAGE_KEY))).toHaveLength(2);
        expect(document.getElementById(SNIPPET_DIALOG_ID)).toBeNull();
    });

    it('Entfernen und Abbrechen lassen den Speicher unverändert', () => {
        saveSnippets([HAFTUNG, VERSAND]);
        openSnippetManager();
        rows()[0].querySelector('.ka-snippet-del').click();
        expect(rows()).toHaveLength(1);
        document.querySelector('.ka-snippet-cancel').click();
        expect(loadSnippets()).toEqual([HAFTUNG, VERSAND]);
    });

    it('Entfernen und Speichern löscht den Baustein', () => {
        saveSnippets([HAFTUNG, VERSAND]);
        openSnippetManager();
        rows()[0].querySelector('.ka-snippet-del').click();
        document.querySelector('.ka-snippet-save').click();
        expect(loadSnippets()).toEqual([VERSAND]);
    });

    it('Escape schließt ohne Speichern', () => {
        openSnippetManager();
        type(rows()[0].querySelector('.ka-snippet-text'), 'neu');
        document.getElementById(SNIPPET_DIALOG_ID).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(document.getElementById(SNIPPET_DIALOG_ID)).toBeNull();
        expect(loadSnippets()).toEqual([]);
    });

    it('Text mit HTML wird als Text angezeigt, nicht als Markup', () => {
        saveSnippets([{ id: 'h', name: '<img src=x onerror=alert(1)>', text: '<b>fett</b>' }]);
        createSnippetBar();
        document.querySelector('.ka-snippet-toggle').click();
        expect(document.querySelector('.ka-snippet-menu img')).toBeNull();
        expect(document.querySelector('.ka-snippet-item').textContent).toBe('<img src=x onerror=alert(1)>');
    });
});

describe('init', () => {
    it('Bearbeiten-Seite ohne Auftrag: Leiste neben der Toolbar', () => {
        window.history.replaceState({}, '', '/p-anzeige-bearbeiten.html?adId=1000000001');
        document.body.innerHTML = EDIT_FORM;
        init();
        expect(document.getElementById(SNIPPET_BAR_ID)).not.toBeNull();
        expect(document.getElementById('ka-floating-toolbar')).not.toBeNull();
    });

    it('Schritt 2 ohne Wiederherstellungs-Auftrag: Leiste da, Formular unberührt', () => {
        window.history.replaceState({}, '', '/p-anzeige-aufgeben-schritt2.html?categoryId=160');
        document.body.innerHTML = STEP2_FORM;
        const before = findDescriptionField(document).value;
        init();
        expect(document.getElementById(SNIPPET_BAR_ID)).not.toBeNull();
        expect(document.getElementById('ka-restore-panel')).toBeNull();
        expect(findDescriptionField(document).value).toBe(before);
    });

    it('Schritt 1: keine Leiste (dort gibt es keine Beschreibung)', () => {
        window.history.replaceState({}, '', '/p-anzeige-aufgeben.html');
        document.body.innerHTML = '<main></main>';
        init();
        expect(document.getElementById(SNIPPET_BAR_ID)).toBeNull();
    });

    it('andere Seiten: keine Leiste', () => {
        window.history.replaceState({}, '', '/m-meine-anzeigen.html');
        init();
        expect(document.getElementById(SNIPPET_BAR_ID)).toBeNull();
    });

    it('Bearbeiten-Seite mit #smartRepublish: keine Leiste', () => {
        vi.useFakeTimers();
        try {
            window.history.replaceState({}, '', '/p-anzeige-bearbeiten.html?adId=1000000001#smartRepublish');
            document.body.innerHTML = EDIT_FORM;
            // smartRepublish startet; hier zaehlt nur, dass die Leiste ausbleibt.
            init();
            expect(document.getElementById(SNIPPET_BAR_ID)).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});
