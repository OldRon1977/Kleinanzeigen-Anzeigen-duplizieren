import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fixture } from './fixtures.js';
import worker from '../kleinanzeigen-duplizieren.user.js';

const {
    CONFIG, handleConfirmationPage, isConfirmationContent,
    batchPutSnapshot, batchGetSnapshot,
    RESTORE_PENDING_KEY, LS_RESTORE_RESULT_PREFIX
} = worker;

const ORIG = '1000000001';
const marker = () => JSON.stringify({ v: ORIG, ts: Date.now() });
const deleteCalls = () => global.fetch.mock.calls.filter((c) => String(c[0]).includes('loeschen'));

beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    document.title = '';
    document.head.innerHTML = '<meta name="_csrf" content="tok-123">';
    document.body.innerHTML = fixture('bestaetigung-fehler.html');
    CONFIG.DELETE_WAIT_AFTER_CREATE_MS = 0;
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
});

afterEach(() => {
    delete global.fetch;
});

describe('isConfirmationContent', () => {
    it('erkennt die echte Bestätigungsseite', () => {
        document.body.innerHTML = fixture('bestaetigung-ok.html');
        expect(isConfirmationContent(document)).toBe(true);
    });

    it('lehnt die echte Fehlerseite ab', () => {
        expect(isConfirmationContent(document)).toBe(false);
    });

    it('lehnt eine leere Seite ab', () => {
        document.body.innerHTML = '';
        expect(isConfirmationContent(document)).toBe(false);
    });

    it.each([
        ['nur Titel', 'Fehler | 400', '<main><h1>Hallo</h1></main>'],
        ['nur Überschrift', '', '<main><h1>Fehler [500]</h1></main>']
    ])('lehnt ab: %s', (_, title, body) => {
        document.title = title;
        document.body.innerHTML = body;
        expect(isConfirmationContent(document)).toBe(false);
    });

    it('erkennt die Bestätigung auch ohne main, nur mit dem Rahmen', () => {
        document.body.innerHTML = '<div id="pstad-cnfrm-contentbx"><h1>Vielen Dank!</h1></div>';
        expect(isConfirmationContent(document)).toBe(true);
    });

    it('erkennt die Bestätigung auch ohne den Rahmen, nur mit Überschrift in main', () => {
        document.body.innerHTML = '<main><h1>Vielen Dank!</h1></main>';
        expect(isConfirmationContent(document)).toBe(true);
    });
});

describe('Fehlerseite unter der Adresse der Bestätigung', () => {
    it('Batch: löscht nichts, räumt die Marker ab und meldet create_unconfirmed', async () => {
        sessionStorage.setItem('ka-batch-original-adid', marker());
        sessionStorage.setItem('ka-delete-after-create', marker());

        await handleConfirmationPage();

        expect(deleteCalls()).toHaveLength(0);
        expect(localStorage.getItem('ka-batch-result-' + ORIG)).toBe('error:create_unconfirmed:not_deleted');
        expect(sessionStorage.getItem('ka-delete-after-create')).toBeNull();
        expect(sessionStorage.getItem('ka-batch-original-adid')).toBeNull();
        expect(document.querySelector('.ka-notification.error')).not.toBeNull();
    });

    it('manuell: löscht nichts, behält den Snapshot und meldet kein Batch-Ergebnis', async () => {
        await batchPutSnapshot({ adId: ORIG, title: 'Testanzeige 1', images: [] });
        sessionStorage.setItem('ka-batch-original-adid', marker());
        sessionStorage.setItem('ka-delete-after-create', marker());
        sessionStorage.setItem('ka-manual-mode', '1');

        await handleConfirmationPage();

        expect(deleteCalls()).toHaveLength(0);
        expect(await batchGetSnapshot(ORIG)).not.toBeNull();
        expect(localStorage.getItem('ka-batch-result-' + ORIG)).toBeNull();
        expect(sessionStorage.getItem('ka-manual-mode')).toBeNull();
    });

    it('eine spätere echte Bestätigung im selben Tab löscht dann nichts mehr', async () => {
        sessionStorage.setItem('ka-batch-original-adid', marker());
        sessionStorage.setItem('ka-delete-after-create', marker());
        await handleConfirmationPage();

        document.body.innerHTML = fixture('bestaetigung-ok.html');
        await handleConfirmationPage();

        expect(deleteCalls()).toHaveLength(0);
    });

    it('Duplikat wird nicht als ok gemeldet', async () => {
        sessionStorage.setItem('ka-duplicate-adid', ORIG);
        await handleConfirmationPage();
        expect(localStorage.getItem('ka-duplicate-result-' + ORIG)).toBeNull();
        expect(sessionStorage.getItem('ka-duplicate-adid')).toBeNull();
    });

    it('Wiederherstellung: Snapshot und Pending-Marker bleiben', async () => {
        await batchPutSnapshot({ adId: ORIG, title: 'Testanzeige 1', images: [] });
        sessionStorage.setItem(RESTORE_PENDING_KEY, marker());

        await handleConfirmationPage();

        expect(await batchGetSnapshot(ORIG)).not.toBeNull();
        expect(sessionStorage.getItem(RESTORE_PENDING_KEY)).not.toBeNull();
        expect(localStorage.getItem(LS_RESTORE_RESULT_PREFIX + ORIG)).toBeNull();
    });

    it('ohne Auftrag keine Meldung', async () => {
        await handleConfirmationPage();
        expect(document.querySelector('.ka-notification')).toBeNull();
    });
});
