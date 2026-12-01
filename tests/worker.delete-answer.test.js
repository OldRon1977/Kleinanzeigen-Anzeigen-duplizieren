import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fixture } from './fixtures.js';
import worker from '../kleinanzeigen-duplizieren.user.js';

const { CONFIG, deleteAd, handleConfirmationPage } = worker;

const ORIG = '1000000001';

function answer(data) {
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => data }));
}

beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    document.head.innerHTML = '<meta name="_csrf" content="tok-123">';
    document.body.innerHTML = fixture('bestaetigung-ok.html');
    CONFIG.DELETE_WAIT_AFTER_CREATE_MS = 0;
});

afterEach(() => {
    delete global.fetch;
});

describe('deleteAd: Antwort des Servers', () => {
    it('live gespeicherte Löschantwort gilt als Erfolg', async () => {
        answer(JSON.parse(fixture('anzeigen-loeschen.json')));
        await expect(deleteAd(ORIG)).resolves.toMatchObject({ action: 'DELETE' });
    });

    it.each([
        ['Zahl', [1000000001]],
        ['Text', ['1000000001']],
        ['Objekt', [{ id: 1000000001 }]]
    ])('Anzeige unter success (%s) gilt als gelöscht', async (_, success) => {
        answer({ success, error: [] });
        await expect(deleteAd(ORIG)).resolves.toBeTruthy();
    });

    it.each([
        ['Zahl', [1000000001]],
        ['Text', ['1000000001']],
        ['Objekt', [{ id: 1000000001 }]]
    ])('Anzeige unter error (%s) gilt als abgelehnt', async (_, error) => {
        answer({ success: [], error });
        await expect(deleteAd(ORIG)).rejects.toThrow('abgelehnt');
    });

    it('error hat Vorrang vor success', async () => {
        answer({ success: [1000000001], error: [1000000001] });
        await expect(deleteAd(ORIG)).rejects.toThrow('abgelehnt');
    });

    it('success ohne die Anzeige gilt als nicht bestätigt', async () => {
        answer({ success: [1000000002] });
        await expect(deleteAd(ORIG)).rejects.toThrow('nicht bestätigt');
    });

    it.each([
        ['leeres Objekt', {}],
        ['null', null],
        ['error nennt nur eine andere Anzeige', { error: [1000000002] }]
    ])('ohne Ergebnislisten für die Anzeige gilt 2xx als Erfolg: %s', async (_, data) => {
        answer(data);
        await expect(deleteAd(ORIG)).resolves.toEqual(data);
    });

    it('Ablehnung kommt beim Helper als ok:delete_failed an', async () => {
        answer({ success: [], error: [1000000001] });
        sessionStorage.setItem('ka-batch-original-adid', ORIG);
        sessionStorage.setItem('ka-delete-after-create', ORIG);

        await handleConfirmationPage();

        expect(localStorage.getItem('ka-batch-result-' + ORIG)).toBe('ok:delete_failed');
    });
});
