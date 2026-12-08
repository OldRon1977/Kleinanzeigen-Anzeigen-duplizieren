// ==UserScript==
// @name          eBay Kleinanzeigen - neu einstellen helper
// @namespace     https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren
// @description   Hilfsskript fuer Smart Neu-Einstellen direkt aus "Meine Anzeigen", inkl. Batch-Modus und Recovery-Snapshot
// @icon          https://www.kleinanzeigen.de/favicon.ico
// @copyright     2026
// @license       MIT
// @version       1.19.0
// @author        OldRon1977
// @credits       panzli - erste Fassung des Helpers
// @credits       karlvonbonin - Idee und Grundlage der Auswahl im Batch-Overlay (PR #48), Wiederherstellen aus Sicherung (PR #74)
// @credits       Andi (Zer089) - Alter der Anzeige in Tagen mit Farbcode als Auswahlhilfe, Dashboard-Ansicht: https://github.com/Zer089/Kleinanzeigen.de-Anzeige_duplizieren_neu_einstellen
// @credits       AnzeigenChef - laengere Wartezeiten zwischen zwei Vorgaengen statt Sekunden-Delays: https://anzeigenchef-online.de
// @credits       halejok - Pause im Batch mindestens 3 bis 5 Minuten, damit die Abstaende menschlich aussehen
// @credits       Atom9989 - Wunsch nach einem Batch ueber alle Anzeigen, Farbcodierung nach Alter
// @match         https://www.kleinanzeigen.de/m-meine-anzeigen.html*
// @homepage      https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren
// @updateURL     https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren/raw/main/helper.user.js
// @downloadURL   https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren/raw/main/helper.user.js
// @run-at        document-idle
// @grant         GM_openInTab
// ==/UserScript==

(function () {
    'use strict';

    // === KONSTANTEN ===
    // Default Anzeigenlaufzeit auf Kleinanzeigen = 60 Tage. Eine Anzeige gilt
    // als "aelter als 7 Tage", wenn das Enddatum hoechstens (60 - 7) = 53 Tage
    // in der Zukunft liegt.
    //
    // Im Produktivcode liest den Wert keine Stelle. Ueber Alter und Auswahl
    // entscheiden ageFromDaysLeft() und ageBand()
    // sowie die Praedikate der Schnellwahl im Overlay -- statt einer einzigen
    // Ja/Nein-Grenze gibt es Altersbaender. Die Konstante bleibt, weil
    // tests/helper.logic.test.js den Wert 53 als dokumentierte Herleitung
    // festhaelt und der Kommentar zu AD_RUNTIME_DAYS darauf verweist.
    const MIN_DAYS_TO_END = 53;

    // Regellaufzeit einer Kleinanzeige. Die Kartenliste nennt nur das ENDdatum,
    // kein Erstelldatum -- das Alter ist daher immer abgeleitet:
    // Alter = AD_RUNTIME_DAYS - Restlaufzeit. Dieselbe Annahme steckt in
    // MIN_DAYS_TO_END (60 - 7 = 53). Bei abweichender Laufzeit (verlaengert,
    // gewerblich) ist das Alter entsprechend ungenau; die UI weist darauf hin.
    const AD_RUNTIME_DAYS = 60;

    // Farbcodierung nach Alter. Untergrenze inklusive, nach oben offen bis zum
    // naechsten Band: rot 0-4, gelb 5-6, gruen 7-13, dunkelgruen ab 14 Tagen.
    const AGE_BANDS = [
        { key: 'sehr-alt', minAge: 14, color: '#1b5e20', label: 'ab 14 Tagen' },
        { key: 'alt', minAge: 7, color: '#43a047', label: '7-13 Tage' },
        { key: 'mittel', minAge: 5, color: '#f9a825', label: '5-6 Tage' },
        { key: 'frisch', minAge: 0, color: '#e53935', label: 'bis 4 Tage' }
    ];

    // Kurzzeit-Cache fuer die Anzeigenliste. Ohne ihn holt jedes Oeffnen des
    // Batch-Fensters die komplette Liste neu -- bei ueber 25 Anzeigen also
    // mehrere Abrufe pro Klick. 90 Sekunden fangen mehrfaches Oeffnen
    // hintereinander ab, ohne dass die Liste sichtbar veraltet.
    const AD_LIST_CACHE_MS = 90 * 1000;

    // Bewusst nur im Speicher und nicht in localStorage: Nach einem Batch-Lauf
    // -- womoeglich in einem anderen Tab -- waere ein persistierter Stand
    // schlicht falsch, und niemand erwartet nach einem Reload alte Daten.
    let adListCache = null;   // { at: <ms>, result: <Ergebnis von collect...> }

    function invalidateAdListCache() {
        if (adListCache) log('Anzeigenliste im Cache verworfen');
        adListCache = null;
    }

    function cachedAdListAgeMs() {
        return adListCache ? (Date.now() - adListCache.at) : null;
    }

    // Flache Kopie des Sammel-Ergebnisses. Wird in BEIDE Richtungen benutzt:
    // beim Ablegen und beim Herausgeben. Sonst teilt sich der erste, noch
    // ungecachte Rueckgabewert die Arrays mit dem Cache -- und wer daran etwas
    // aendert, veraendert unbemerkt den naechsten Aufruf.
    function cloneCollectResult(result) {
        return {
            matches: result.matches.map(function (m) { return Object.assign({}, m); }),
            skipped: result.skipped.slice(),
            source: result.source
        };
    }

    function readAdListCache() {
        if (!adListCache) return null;
        if (cachedAdListAgeMs() > AD_LIST_CACHE_MS) {
            adListCache = null;
            return null;
        }
        return adListCache.result;
    }

    // Anzeigenliste als JSON. Liefert im Gegensatz zum DOM das echte
    // Erstelldatum, den Merk-Zaehler als Zahl und ALLE Seiten -- das DOM kennt
    // immer nur die gerade sichtbare Seite.
    const AD_LIST_JSON_PATH = '/m-meine-anzeigen-verwalten.json';
    // Serverwert aus den Kontoeinstellungen: Anzahl neu aufgegebener Anzeigen
    // im rollierenden 30-Tage-Fenster. Anders als eine Rechnung aus der
    // Anzeigenliste umfasst er auch inzwischen geloeschte Anzeigen.
    const AD_QUOTA_JSON_PATH = '/m-einstellungen-bearbeiten.json';
    // Verlaengern wie der Knopf auf "Meine Anzeigen" (my-ads-frontend-bundle.js):
    // POST mit den IDs als Query, CSRF-Token im Header. Das
    // Token holt die Seite selbst aus dem Profil-JSON.
    const AD_EXTEND_JSON_PATH = '/m-anzeigen-verlaengern.json';
    const AD_PROFILE_JSON_PATH = '/m-mein-profil.json';
    // Gebuchte Pakete je Anzeige. Die Seite blendet den Verlaengern-Knopf aus,
    // wenn eine Anzeige ein Paket ausser BASIS_PACKET hat. Zugriff mit dem
    // Authorization-Header aus der Antwort von /m-access-token.json.
    const AD_ACCESS_TOKEN_PATH = '/m-access-token.json';
    const AD_BUNDLES_URL = 'https://gateway.kleinanzeigen.de/private-bundles/v1/me/ads/bundles';
    const EXTEND_REQUEST_TIMEOUT_MS = 15000;
    // Abstand zwischen zwei Verlaengerungen. Die Seite schickt pro Klick eine
    // ID; ein Schwall Requests in derselben Sekunde saehe nicht danach aus.
    const EXTEND_GAP_MIN_MS = 2000;
    const EXTEND_GAP_MAX_MS = 5000;
    const FREE_AD_LIMIT = 100;
    // Obergrenze gegen eine Endlosschleife, falls `paging.last` fehlt oder
    // luegt. 20 Seiten sind weit mehr, als ein privater Account je hat.
    const MAX_JSON_PAGES = 20;

    // Pause zwischen zwei Smart-Republish-Vorgaengen, in Minuten. Der Nutzer
    // stellt die Grenzen im Batch-Overlay ein; pro Uebergang wird daraus neu
    // gezogen. Diese Werte greifen nur, solange nichts Gueltiges gespeichert ist.
    const DEFAULT_DELAY_MIN_MINUTES = 3;
    const DEFAULT_DELAY_MAX_MINUTES = 6;

    // Harte Grenzen der Eingabe. 0 ist ausdruecklich erlaubt und schaltet die
    // Pause ab -- das Overlay warnt davor, verbietet es aber nicht. Nach oben
    // deckelt 180 Minuten Tippfehler wie "600" ab, die den Batch einfrieren.
    const DELAY_LIMIT_MIN_MINUTES = 0;
    const DELAY_LIMIT_MAX_MINUTES = 180;

    // Schnellwahl nach Tagen im Auswahl-Fenster: "aelter als X Tage" und
    // "noch max. Y Tage bis Ablauf". Die Startwerte greifen nur, solange
    // nichts Gueltiges gespeichert ist. Nach oben ist bei 365 Schluss -- auch
    // verlaengerte Anzeigen kommen nicht darueber, und Tippfehler wie "1400"
    // waehlen so nicht stillschweigend nichts aus.
    const DEFAULT_PICK_OLDER_DAYS = 14;
    const DEFAULT_PICK_ENDING_DAYS = 5;
    const PICK_LIMIT_MAX_DAYS = 365;

    // Empfohlenes Mindestalter vor dem Neu-Einstellen. Juengere Anzeigen sind
    // weiter waehlbar; der Hinweis unter der Schnellwahl wird dann rot.
    const RECOMMENDED_MIN_AGE_DAYS = 7;

    // Maximaler Wartepuffer auf das Result-Signal aus dem Worker-Tab.
    // Nach Saving kann Bilder-Verarbeitung lange dauern; 180s ist grosszuegig.
    const RESULT_WAIT_TIMEOUT_MS = 180 * 1000;

    // Geteiltes Tab-Protokoll: Werte muessen in beiden Scripts synchron bleiben
    // localStorage-Schluessel
    const LS_RESULT_PREFIX = 'ka-batch-result-';

    // Pausen-Einstellung des Nutzers. Nur lokal, nur dieses Script.
    const LS_DELAY_KEY = 'ka-batch-delay';

    // Tage-Werte der Schnellwahl. Ebenfalls nur lokal, nur dieses Script.
    const LS_PICK_KEY = 'ka-batch-pick-days';

    // IndexedDB
    const IDB_NAME = 'ka-batch';
    const IDB_VERSION = 1;
    const IDB_STORE = 'snapshots';

    const MARKER = 'data-ka-smart-helper';
    const TRIGGER_BTN_ID = 'ka-batch-trigger';
    const OVERLAY_ID = 'ka-batch-overlay';

    // Die beiden Stylestrings, die in mehreren Overlays identisch auftraten.
    // Liefen sie auseinander, saehe eines der Overlays unbemerkt anders aus.
    // Der laengere Header von renderConfirm bleibt bewusst inline -- er ist ein
    // anderer String.
    const OVERLAY_FOOTER_CSS = 'padding:10px 14px;border-top:1px solid #eee;display:flex;gap:8px;justify-content:flex-end;';
    const OVERLAY_HEADER_CSS = 'padding:12px 14px;border-bottom:1px solid #eee;font-weight:600;';

    const log = (msg, data) => console.log('[KA-Helper] ' + msg, data || '');
    const warn = (msg, data) => console.warn('[KA-Helper] ' + msg, data || '');

    // Budget je JSON-Request an Kleinanzeigen. Die Anzeigenliste holt bis zu
    // MAX_JSON_PAGES Seiten nacheinander; ohne Abbruchkante haelt eine einzige
    // haengende Seite den ganzen Aufbau der Auswahl auf, und der Nutzer sieht
    // ein Overlay, das nie fertig wird.
    const JSON_FETCH_TIMEOUT_MS = 10000;

    // Wie im Worker: jeder Netzwerk-Request bekommt eine Abbruchkante. Der
    // Fehlertext nennt die URL nicht, damit keine Query-Parameter im Log landen.
    async function fetchWithTimeout(url, options, timeoutMs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
        } catch (e) {
            if (e.name === 'AbortError') throw new Error('Timeout nach ' + timeoutMs + ' ms');
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    // === INDEXEDDB-WRAPPER ===
    function openIDB() {
        return new Promise(function (resolve, reject) {
            const req = indexedDB.open(IDB_NAME, IDB_VERSION);
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE, { keyPath: 'adId' });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
    }
    async function listSnapshotMeta() {
        const db = await openIDB();
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const store = tx.objectStore(IDB_STORE);
            const req = store.getAll();
            req.onsuccess = function () {
                const all = req.result || [];
                const meta = all.map(function (s) {
                    return {
                        adId: s.adId,
                        title: s.title || '(ohne Titel)',
                        capturedAt: s.capturedAt,
                        imageCount: (s.images || []).length,
                        // fehlt in Snapshots ohne hiddenFields
                        categoryId: (s.hiddenFields && s.hiddenFields.categoryId) || null
                    };
                });
                resolve(meta);
            };
            req.onerror = function () { reject(req.error); };
        });
    }
    async function getSnapshotsAll() {
        const db = await openIDB();
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const store = tx.objectStore(IDB_STORE);
            const req = store.getAll();
            req.onsuccess = function () { resolve(req.result || []); };
            req.onerror = function () { reject(req.error); };
        });
    }
    async function deleteSnapshot(adId) {
        const db = await openIDB();
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const store = tx.objectStore(IDB_STORE);
            const req = store.delete(adId);
            req.onsuccess = function () { resolve(); };
            req.onerror = function () { reject(req.error); };
        });
    }
    async function clearAllSnapshots() {
        const db = await openIDB();
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const store = tx.objectStore(IDB_STORE);
            const req = store.clear();
            req.onsuccess = function () { resolve(); };
            req.onerror = function () { reject(req.error); };
        });
    }

    // === ZIP (STORE-only, kein Fremdcode) ===
    let CRC_TABLE = null;
    function makeCrcTable() {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            t[n] = c >>> 0;
        }
        return t;
    }
    function crc32(uint8) {
        if (!CRC_TABLE) CRC_TABLE = makeCrcTable();
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < uint8.length; i++) {
            crc = (CRC_TABLE[(crc ^ uint8[i]) & 0xFF] ^ (crc >>> 8)) >>> 0;
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }
    function utf8(str) { return new TextEncoder().encode(str); }
    function dosTime(date) {
        const t = ((date.getHours() & 0x1F) << 11) | ((date.getMinutes() & 0x3F) << 5) | ((date.getSeconds() / 2) & 0x1F);
        const d = (((date.getFullYear() - 1980) & 0x7F) << 9) | (((date.getMonth() + 1) & 0xF) << 5) | (date.getDate() & 0x1F);
        return { t: t & 0xFFFF, d: d & 0xFFFF };
    }
    /**
     * files: [{ name: string, data: Uint8Array }]
     * Returns Blob (application/zip)
     */
    async function buildZip(files) {
        if (files.length > 0xFFFF) throw new Error('ZIP-Limit: mehr als 65535 Dateien werden nicht unterstuetzt');

        const now = new Date();
        const dt = dosTime(now);
        const localParts = [];
        const centralParts = [];
        let offset = 0;

        for (const f of files) {
            const nameBytes = utf8(f.name);
            const crc = crc32(f.data);
            const size = f.data.length;
            if (f.data.length >= 0x100000000) throw new Error('ZIP-Limit: Datei "' + f.name + '" ist >= 4 GiB');

            // Local file header
            const lfh = new Uint8Array(30 + nameBytes.length);
            const dv = new DataView(lfh.buffer);
            dv.setUint32(0, 0x04034b50, true);  // signature
            dv.setUint16(4, 20, true);           // version
            dv.setUint16(6, 0x0800, true);       // flags (UTF-8)
            dv.setUint16(8, 0, true);            // compression: STORE
            dv.setUint16(10, dt.t, true);
            dv.setUint16(12, dt.d, true);
            dv.setUint32(14, crc, true);
            dv.setUint32(18, size, true);
            dv.setUint32(22, size, true);
            dv.setUint16(26, nameBytes.length, true);
            dv.setUint16(28, 0, true);
            lfh.set(nameBytes, 30);

            localParts.push(lfh);
            localParts.push(f.data);

            // Central directory entry
            const cdh = new Uint8Array(46 + nameBytes.length);
            const cdv = new DataView(cdh.buffer);
            cdv.setUint32(0, 0x02014b50, true);
            cdv.setUint16(4, 20, true);
            cdv.setUint16(6, 20, true);
            cdv.setUint16(8, 0x0800, true);
            cdv.setUint16(10, 0, true);
            cdv.setUint16(12, dt.t, true);
            cdv.setUint16(14, dt.d, true);
            cdv.setUint32(16, crc, true);
            cdv.setUint32(20, size, true);
            cdv.setUint32(24, size, true);
            cdv.setUint16(28, nameBytes.length, true);
            cdv.setUint16(30, 0, true);
            cdv.setUint16(32, 0, true);
            cdv.setUint16(34, 0, true);
            cdv.setUint16(36, 0, true);
            cdv.setUint32(38, 0, true);
            cdv.setUint32(42, offset, true);
            cdh.set(nameBytes, 46);
            centralParts.push(cdh);

            offset += lfh.length + size;
            if (offset >= 0x100000000) throw new Error('ZIP-Limit: Archiv >= 4 GiB wird nicht unterstuetzt');
        }

        // Central dir size + offset
        let cdSize = 0;
        for (const p of centralParts) cdSize += p.length;
        const cdOffset = offset;
        if (cdOffset >= 0x100000000) throw new Error('ZIP-Limit: Archiv >= 4 GiB wird nicht unterstuetzt');

        // EOCD
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, files.length, true);
        ev.setUint16(10, files.length, true);
        ev.setUint32(12, cdSize, true);
        ev.setUint32(16, cdOffset, true);
        ev.setUint16(20, 0, true);

        return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
    }

    function sanitize(str) {
        return String(str || '').replace(/[\\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').slice(0, 60);
    }

    // Ordner einer Anzeige im ZIP: data.json plus image_NN.jpg. Recovery und
    // Sicherung der Auswahl teilen sich dieses Format, damit eine Anzeige aus
    // beiden Quellen gleich wiederhergestellt wird.
    async function snapshotZipFiles(s) {
        const files = [];
        const folder = s.adId + '-' + sanitize(s.title || 'untitled') + '/';
        const meta = {
            adId: s.adId,
            capturedAt: new Date(s.capturedAt || Date.now()).toISOString(),
            title: s.title,
            fields: s.fields || {},
            rawFields: s.rawFields || {},
            hiddenFields: s.hiddenFields || {},
            imageUrls: (s.images || []).map(function (i) { return i.url; })
        };
        files.push({ name: folder + 'data.json', data: utf8(JSON.stringify(meta, null, 2)) });
        const imgs = s.images || [];
        for (let i = 0; i < imgs.length; i++) {
            const img = imgs[i];
            if (!img.blob) continue;
            const buf = new Uint8Array(await img.blob.arrayBuffer());
            const ext = (img.mime && img.mime.indexOf('png') >= 0) ? 'png' : 'jpg';
            const idx = String(i + 1).padStart(2, '0');
            files.push({ name: folder + 'image_' + idx + '.' + ext, data: buf });
        }
        return files;
    }

    function zipTimestamp() {
        return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    }

    function triggerDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }

    async function downloadRecoveryZip() {
        const snaps = await getSnapshotsAll();
        if (!snaps.length) return;
        let files = [];
        for (const s of snaps) {
            files = files.concat(await snapshotZipFiles(s));
        }
        triggerDownload(await buildZip(files), 'ka-recovery-' + zipTimestamp() + '.zip');
    }

    // === SICHERUNG IMPORTIEREN UND WIEDERHERSTELLEN ===
    // Gegenstueck zu buildZip: liest eine ZIP im Format von Recovery und
    // Sicherung zurueck in Snapshots. Die eigenen ZIPs sind STORE; eine von
    // Hand neu gepackte ZIP ist meist DEFLATE -- beides wird gelesen, DEFLATE
    // ueber DecompressionStream des Browsers. Kein Fremdcode, wie beim Schreiben.
    // Kein ZIP64, keine Verschluesselung: beides kommt bei diesen Archiven
    // nicht vor und wird mit klarer Meldung abgewiesen.
    const ZIP_SIG_LOCAL = 0x04034b50;
    const ZIP_SIG_CENTRAL = 0x02014b50;
    const ZIP_SIG_EOCD = 0x06054b50;

    async function inflateRaw(bytes) {
        if (typeof DecompressionStream === 'undefined') {
            throw new Error('Komprimierte ZIP wird von diesem Browser nicht unterstützt');
        }
        // Ohne Blob.stream(): nicht jede Umgebung hat es, ReadableStream schon.
        const source = new ReadableStream({
            start: function (controller) { controller.enqueue(bytes); controller.close(); }
        });
        const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
        const chunks = [];
        let total = 0;
        while (true) {
            const step = await reader.read();
            if (step.done) break;
            chunks.push(step.value);
            total += step.value.length;
        }
        const out = new Uint8Array(total);
        let pos = 0;
        chunks.forEach(function (c) { out.set(c, pos); pos += c.length; });
        return out;
    }

    /**
     * Liest alle Dateien einer ZIP. Rueckgabe: [{ name, data: Uint8Array }]
     * in der Reihenfolge des Zentralverzeichnisses; Verzeichniseintraege
     * (Name endet auf "/") fehlen. Groessen und Offsets kommen aus dem
     * Zentralverzeichnis, das ist auch bei Archiven mit Data-Descriptor
     * verlaesslich.
     */
    async function readZip(buffer) {
        const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        let eocd = -1;
        for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xFFFF); i--) {
            if (dv.getUint32(i, true) === ZIP_SIG_EOCD) { eocd = i; break; }
        }
        if (eocd < 0) throw new Error('Keine ZIP-Datei (Zentralverzeichnis fehlt)');
        const count = dv.getUint16(eocd + 10, true);
        let pos = dv.getUint32(eocd + 16, true);
        const decoder = new TextDecoder();
        const files = [];
        for (let n = 0; n < count; n++) {
            if (pos + 46 > buf.length || dv.getUint32(pos, true) !== ZIP_SIG_CENTRAL) {
                throw new Error('ZIP beschädigt (Zentralverzeichnis)');
            }
            const flags = dv.getUint16(pos + 8, true);
            const method = dv.getUint16(pos + 10, true);
            const compSize = dv.getUint32(pos + 20, true);
            const nameLen = dv.getUint16(pos + 28, true);
            const extraLen = dv.getUint16(pos + 30, true);
            const commentLen = dv.getUint16(pos + 32, true);
            const localOff = dv.getUint32(pos + 42, true);
            const name = decoder.decode(buf.subarray(pos + 46, pos + 46 + nameLen));
            pos += 46 + nameLen + extraLen + commentLen;
            if (name.slice(-1) === '/') continue;
            if (flags & 0x1) throw new Error('Verschlüsselte ZIP wird nicht unterstützt: ' + name);
            if (localOff + 30 > buf.length || dv.getUint32(localOff, true) !== ZIP_SIG_LOCAL) {
                throw new Error('ZIP beschädigt (Eintrag ' + name + ')');
            }
            const start = localOff + 30 + dv.getUint16(localOff + 26, true) + dv.getUint16(localOff + 28, true);
            if (start + compSize > buf.length) throw new Error('ZIP beschädigt (Eintrag ' + name + ' endet hinter der Datei)');
            const raw = buf.subarray(start, start + compSize);
            let data;
            if (method === 0) data = raw;
            else if (method === 8) data = await inflateRaw(raw);
            else throw new Error('Komprimierungsmethode ' + method + ' wird nicht unterstützt: ' + name);
            files.push({ name: name, data: data });
        }
        return files;
    }

    const ZIP_DATA_JSON = /(^|\/)data\.json$/;
    const ZIP_IMAGE = /(^|\/)image_(\d+)\.(jpe?g|png)$/i;

    function parseCapturedAt(value) {
        if (typeof value === 'number') return value;
        const t = Date.parse(value || '');
        return isNaN(t) ? Date.now() : t;
    }

    /**
     * Baut aus den Dateien einer ZIP Snapshot-Objekte in der Form aus
     * PROTOCOL.md: je Ordner mit data.json ein Snapshot; image_NN-Dateien im
     * selben Ordner werden in Nummernreihenfolge zu images[]. Nennt data.json
     * unter imageUrls mehr Bilder, als Dateien da sind (Recovery-ZIP einer
     * Version vor 3.10.1), bleiben die uebrigen als URL-Platzhalter mit
     * blob null -- der Worker laedt sie beim Wiederherstellen nach.
     *
     * Rueckgabe: { snapshots: [...], problems: [{ name, error }] }
     */
    function snapshotsFromZipFiles(files) {
        const result = { snapshots: [], problems: [] };
        const byFolder = {};
        files.forEach(function (f) {
            const slash = f.name.lastIndexOf('/');
            const folder = slash >= 0 ? f.name.slice(0, slash + 1) : '';
            (byFolder[folder] = byFolder[folder] || []).push(f);
        });
        Object.keys(byFolder).sort().forEach(function (folder) {
            const entries = byFolder[folder];
            const meta = entries.filter(function (f) { return ZIP_DATA_JSON.test(f.name); })[0];
            if (!meta) return;
            let data;
            try { data = JSON.parse(new TextDecoder().decode(meta.data)); }
            catch (e) { result.problems.push({ name: meta.name, error: 'data.json nicht lesbar' }); return; }
            if (!data || typeof data !== 'object') { result.problems.push({ name: meta.name, error: 'data.json ohne Inhalt' }); return; }

            // adId aus data.json, sonst aus dem Ordnernamen "<adId>-<Titel>/".
            const folderId = (/(^|\/)(\d+)-[^\/]*\/$/.exec(folder) || [])[2];
            const adId = String(data.adId || folderId || '');
            if (!/^\d+$/.test(adId)) { result.problems.push({ name: meta.name, error: 'keine Anzeigen-ID' }); return; }

            const urls = Array.isArray(data.imageUrls) ? data.imageUrls : [];
            const imageFiles = entries.map(function (f) {
                const m = ZIP_IMAGE.exec(f.name);
                return m ? { n: Number(m[2]), file: f, ext: m[3].toLowerCase() } : null;
            }).filter(Boolean).sort(function (a, b) { return a.n - b.n; });
            const count = Math.max(urls.length, imageFiles.length ? imageFiles[imageFiles.length - 1].n : 0);
            const images = [];
            for (let i = 0; i < count; i++) {
                const hit = imageFiles.filter(function (x) { return x.n === i + 1; })[0];
                const mime = hit ? (hit.ext === 'png' ? 'image/png' : 'image/jpeg') : null;
                images.push({
                    url: typeof urls[i] === 'string' ? urls[i] : '',
                    blob: hit ? new Blob([hit.file.data], { type: mime }) : null,
                    mime: mime
                });
            }

            result.snapshots.push({
                adId: adId,
                capturedAt: parseCapturedAt(data.capturedAt),
                title: String(data.title || (data.fields && data.fields.title) || ''),
                fields: (data.fields && typeof data.fields === 'object') ? data.fields : {},
                rawFields: (data.rawFields && typeof data.rawFields === 'object') ? data.rawFields : {},
                hiddenFields: (data.hiddenFields && typeof data.hiddenFields === 'object') ? data.hiddenFields : {},
                images: images
            });
        });
        return result;
    }

    // Legt einen Snapshot nur an, wenn es zu seiner adId noch keinen gibt.
    // Rueckgabe: true (angelegt) oder false (vorhanden, unveraendert).
    async function putSnapshot(snap) {
        const db = await openIDB();
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const req = tx.objectStore(IDB_STORE).add(snap);
            req.onsuccess = function () { resolve(true); };
            req.onerror = function (e) {
                if (req.error && req.error.name === 'ConstraintError') {
                    // Kein Fehler des Imports: die Transaktion nicht abbrechen.
                    e.preventDefault();
                    resolve(false);
                    return;
                }
                reject(req.error);
            };
        });
    }

    // Liest eine ZIP (File oder Blob) und legt ihre Anzeigen als Snapshots
    // ab -- dieselbe Ablage, aus der auch die Recovery-Liste liest. Ein
    // vorhandener Snapshot mit derselben adId bleibt stehen: Er kann neuer
    // sein als die ZIP oder Bilder als Daten tragen, wo eine alte Recovery-ZIP
    // nur Adressen hat. Solche Anzeigen stehen in kept.
    async function importBackupZip(file) {
        const files = await readZip(await file.arrayBuffer());
        const parsed = snapshotsFromZipFiles(files);
        const imported = [];
        parsed.kept = [];
        for (const snap of parsed.snapshots) {
            if (await putSnapshot(snap)) imported.push(snap);
            else parsed.kept.push(snap.adId);
        }
        parsed.snapshots = imported;
        return parsed;
    }

    // Wiederherstellen: Der Worker befuellt das Formular "Anzeige aufgeben"
    // aus dem Snapshot (Hash #kaRestore=<adId>) und ueberlaesst das Absenden
    // dem Nutzer. Mit bekannter Kategorie geht es direkt zu Schritt 2 --
    // Kleinanzeigen nimmt categoryId als Query-Parameter; ohne Kategorie im
    // Snapshot zu
    // Schritt 1, wo der Nutzer sie waehlt und der Worker den Auftrag ueber
    // einen sessionStorage-Marker mitnimmt.
    const POST_AD_STEP1_URL = 'https://www.kleinanzeigen.de/p-anzeige-aufgeben.html';
    const POST_AD_STEP2_URL = 'https://www.kleinanzeigen.de/p-anzeige-aufgeben-schritt2.html';
    const RESTORE_HASH_PREFIX = '#kaRestore=';
    const LS_RESTORE_RESULT_PREFIX = 'ka-restore-result-';
    // Der Nutzer prueft das Formular selbst, womoeglich mit Pausen. Nach
    // Ablauf wird nur der Knopf wieder freigegeben, kein Tab geschlossen.
    const RESTORE_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

    function restoreUrl(meta) {
        const cat = (meta.categoryId !== undefined && meta.categoryId !== null && /^\d+$/.test(String(meta.categoryId)))
            ? String(meta.categoryId) : null;
        return (cat ? POST_AD_STEP2_URL + '?categoryId=' + cat : POST_AD_STEP1_URL) + RESTORE_HASH_PREFIX + meta.adId;
    }

    function openRestore(meta, button, onDone) {
        const url = restoreUrl(meta);
        const lsKey = LS_RESTORE_RESULT_PREFIX + meta.adId;
        const originalText = button.textContent;
        try { localStorage.removeItem(lsKey); } catch (e) {}

        let opened = false;
        try {
            if (typeof GM_openInTab === 'function') {
                GM_openInTab(url, { active: true, insert: true, setParent: true });
                opened = true;
            }
        } catch (e) {
            warn('GM_openInTab fehlgeschlagen, fallback auf window.open', e);
        }
        if (!opened && !window.open(url, '_blank')) {
            button.style.color = '#e74c3c';
            button.textContent = '\u274C Popup blockiert';
            setTimeout(function () { button.style.color = ''; button.textContent = originalText; }, 3000);
            return;
        }

        button.disabled = true;
        button.style.color = '#888';
        button.textContent = '\u23F3 Formular offen \u2026';
        button.title = 'Im neuen Tab prüfen und selbst auf "Anzeige aufgeben" klicken';

        let done = false;
        const cleanup = function () {
            window.removeEventListener('storage', onStorage);
            clearInterval(pollId);
            clearTimeout(timeoutId);
            try { localStorage.removeItem(lsKey); } catch (e) {}
        };
        const finish = function () {
            if (done) return;
            done = true;
            cleanup();
            // Es gibt eine Anzeige mehr -- der Zwischenspeicher der Liste
            // stimmt nicht mehr.
            invalidateAdListCache();
            button.style.color = '#27ae60';
            button.textContent = '\u2705 Wiederhergestellt';
            if (typeof onDone === 'function') onDone(meta);
        };
        const onStorage = function (e) {
            if (e.key === lsKey && e.newValue === 'ok') finish();
        };
        window.addEventListener('storage', onStorage);
        const pollId = setInterval(function () {
            try { if (localStorage.getItem(lsKey) === 'ok') finish(); } catch (e) {}
        }, 1000);
        const timeoutId = setTimeout(function () {
            if (done) return;
            done = true;
            cleanup();
            button.disabled = false;
            button.style.color = '';
            button.textContent = originalText;
        }, RESTORE_WAIT_TIMEOUT_MS);
    }

    // === SICHERUNG DER AUSWAHL ===
    // Liest ausgewaehlte Anzeigen, ohne etwas zu veraendern: Die Bearbeiten-
    // Seite wird per fetch geholt und im Speicher ausgewertet, es oeffnet sich
    // kein Tab. Das Ergebnis ist eine ZIP im Format des Recovery-Snapshots.
    //
    // Die Auslese-Funktionen unten sind Kopien aus kleinanzeigen-duplizieren.user.js
    // (findAdIdInput, getAdFormRoot, readFormFields, collectImageUrls). Die beiden
    // Scripts laufen getrennt und koennen keinen Code teilen. Dass die Kopien
    // gleich bleiben, prueft tests/backup.parity.test.js gegen dasselbe Markup.
    const AD_EDIT_PATH = '/p-anzeige-bearbeiten.html?adId=';
    const AD_ID_SELECTOR = 'input[name="adId"], #postad-id, input[name="postad-id"], input[name="id"]';
    const BACKUP_PAGE_TIMEOUT_MS = 20000;
    const BACKUP_IMAGE_TIMEOUT_MS = 20000;
    const BACKUP_IMAGE_CONCURRENCY = 4;
    // Abstand zwischen zwei Anzeigen. Die Sicherung aendert nichts, braucht also
    // nicht die Minuten-Pause des Batch -- aber auch kein Dauerfeuer auf den Server.
    const BACKUP_GAP_MIN_MS = 1000;
    const BACKUP_GAP_MAX_MS = 2000;

    function findAdIdInput(doc, urlAdId) {
        const direct = doc.querySelector(AD_ID_SELECTOR);
        if (direct) return direct;
        if (!urlAdId) return null;
        const candidates = Array.from(doc.querySelectorAll('input[type="hidden"]'))
            .filter(function (i) { return i.value === urlAdId; });
        return candidates.length === 1 ? candidates[0] : null;
    }

    function getAdFormRoot(doc, urlAdId) {
        const adIdInput = findAdIdInput(doc, urlAdId);
        if (adIdInput && adIdInput.form) return adIdInput.form;
        return doc.querySelector('form') || doc;
    }

    // Namen, die nie in Snapshot oder ZIP gehoeren -- auch nicht als Hidden-Feld.
    // Muster statt fester Liste: ein umbenanntes Token ("csrf-token", "xsrfToken")
    // soll ohne Codeaenderung draussen bleiben.
    const SECRET_FIELD_PATTERN = /csrf|xsrf|token|jwt|session|captcha|secret|password|auth/i;

    // Wert eines Formularfelds nach Namen. Bei Radio-Gruppen zaehlt nur der
    // gewaehlte Eintrag; Feldart egal (select, input, hidden), weil Kleinanzeigen
    // z. B. den Preistyp je nach Kategorie unterschiedlich ausspielt.
    function formValue(root, names) {
        for (let n = 0; n < names.length; n++) {
            const els = root.querySelectorAll('[name="' + names[n] + '"]');
            for (let i = 0; i < els.length; i++) {
                const el = els[i];
                if ((el.type === 'radio' || el.type === 'checkbox') && !el.checked) continue;
                if (el.value !== undefined && el.value !== null && el.value !== '') return el.value;
            }
        }
        return undefined;
    }

    function readFormFields(doc, urlAdId) {
        const fields = {};
        const rawFields = {};
        const hiddenFields = {};
        const root = getAdFormRoot(doc, urlAdId);
        root.querySelectorAll('input, textarea, select').forEach(function (el) {
            const name = el.getAttribute('name');
            if (!name) return;
            if (el.type === 'checkbox' || el.type === 'radio') {
                if (!el.checked) return;
            }
            // Sicherheits-Artefakte gehoeren nicht in den Snapshot: Der Snapshot/ZIP
            // ist fuer die manuelle Wiederherstellung durch Menschen gedacht, nicht
            // fuer Tokens. Passwort-/Datei-Felder und alles, dessen Name nach Token
            // aussieht (u.a. das CSRF-Token in input[name="_csrf"], siehe
            // getCsrfToken()), bleiben draussen.
            if (el.type === 'password' || el.type === 'file' || name === '_csrf' || SECRET_FIELD_PATTERN.test(name)) return;
            const v = el.value;
            if (v === undefined || v === null || v === '') return;
            // Hidden-Felder getrennt: dort steckt u.a. die Kategorie, die fuer eine
            // Wiederherstellung von Hand noetig ist. rawFields bleibt dadurch, was
            // es immer war -- die sichtbaren Eingaben.
            if (el.type === 'hidden') {
                // adImages[n].url: signierte Vorschau-Adressen mit jwt. Die
                // Reihenfolge daraus nutzt collectImageUrls, die Bilder selbst
                // liegen als Datei im Snapshot -- die Adresse braucht niemand.
                if (name.indexOf('adImages[') === 0) return;
                hiddenFields[name] = String(v).slice(0, 500);
                return;
            }
            rawFields[name] = String(v).slice(0, 5000);
        });
        const titleInput = root.querySelector('input[name="title"], input#title');
        if (titleInput) fields.title = titleInput.value;
        const descTa = root.querySelector('textarea[name="description"], textarea#description');
        if (descTa) fields.description = descTa.value;
        // Feldname "priceAmount", ersatzweise "price".
        const price = formValue(root, ['priceAmount', 'price']);
        if (price !== undefined) fields.price = price;
        const priceType = formValue(root, ['priceType']);
        if (priceType !== undefined) fields.priceType = priceType;
        const locInput = root.querySelector('input[name="locationStr"], input#locationStr, input[name="zipCode"]');
        if (locInput) fields.location = locInput.value;
        return { fields: fields, rawFields: rawFields, hiddenFields: hiddenFields };
    }

    // Reihenfolge der Bilder, wie Kleinanzeigen sie fuehrt: Das Formular traegt
    // je Bild ein Hidden-Feld adImages[n].url, n ist die Position (0 = Titelbild).
    // Sie wird im ZIP zu image_01, image_02, ... Die Vorschaubilder der Seite
    // stehen in derselben Reihenfolge, verbindlich
    // ist aber nur der Index.
    const AD_IMAGE_FIELD = /^adImages\[(\d+)\]\.url$/;

    function collectImageUrlsFromFields(root) {
        const indexed = [];
        root.querySelectorAll('input[name^="adImages["]').forEach(function (el) {
            const m = AD_IMAGE_FIELD.exec(el.getAttribute('name') || '');
            const url = m && normalizeImageUrl(el.value);
            if (url) indexed.push({ index: Number(m[1]), url: url });
        });
        indexed.sort(function (a, b) { return a.index - b.index; });
        return Array.from(new Set(indexed.map(function (e) { return e.url; })));
    }

    function collectImageUrls(doc, urlAdId) {
        const root = getAdFormRoot(doc, urlAdId);
        const ordered = collectImageUrlsFromFields(root);
        if (ordered.length > 0) return ordered;
        const urls = collectImageUrlsIn(root);
        if (urls.length > 0 || root === doc) return urls;
        return collectImageUrlsIn(doc);
    }

    // Volle Aufloesung statt der 96x96-Vorschau, ohne jwt -- siehe Hauptscript.
    function normalizeImageUrl(src) {
        if (!src || src.indexOf('img.kleinanzeigen.de') < 0 || src.indexOf('/prod-ads/images/') < 0) return null;
        const q = src.indexOf('?');
        return (q >= 0 ? src.slice(0, q) : src) + '?rule=$_57.JPG';
    }

    function collectImageUrlsIn(root) {
        const urls = new Set();
        root.querySelectorAll('img').forEach(function (img) {
            const url = normalizeImageUrl(img.src || img.getAttribute('data-src') || '');
            if (url) urls.add(url);
        });
        return Array.from(urls);
    }

    // Reihenfolge der Ergebnisse = Reihenfolge der Eingabe; sie wird im ZIP
    // zur Bildreihenfolge. `worker` darf nicht ablehnen.
    async function mapLimit(items, limit, worker) {
        const results = new Array(items.length);
        let next = 0;
        const run = async function () {
            while (true) {
                const i = next++;
                if (i >= items.length) return;
                results[i] = await worker(items[i], i);
            }
        };
        const pool = [];
        const size = Math.max(1, Math.min(limit, items.length));
        for (let i = 0; i < size; i++) pool.push(run());
        await Promise.all(pool);
        return results;
    }

    // Holt die Bearbeiten-Seite und prueft, dass sie wirklich das Formular DIESER
    // Anzeige enthaelt. Ohne die Pruefung landete bei abgelaufenem Login die
    // Anmeldeseite als "gesicherte Anzeige" mit leeren Feldern in der ZIP.
    async function fetchAdEditDocument(adId) {
        const res = await fetchWithTimeout(AD_EDIT_PATH + encodeURIComponent(adId), {
            credentials: 'same-origin'
        }, BACKUP_PAGE_TIMEOUT_MS);
        if (!res.ok) throw new Error('Bearbeiten-Seite: HTTP ' + res.status);
        if (res.redirected && String(res.url || '').indexOf('p-anzeige-bearbeiten') < 0) {
            throw new Error('Bearbeiten-Seite umgeleitet (Login abgelaufen?)');
        }
        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const idInput = findAdIdInput(doc, adId);
        if (!idInput || idInput.value !== adId) {
            throw new Error('Formular der Anzeige nicht gefunden (Login abgelaufen oder Seite umgebaut?)');
        }
        return doc;
    }

    // Ohne Cookies, wie im Hauptscript: der Bild-Server erlaubt keine Anfragen
    // mit Credentials (CORS).
    async function fetchImageBlob(url) {
        const res = await fetchWithTimeout(url, { credentials: 'omit' }, BACKUP_IMAGE_TIMEOUT_MS);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return await res.blob();
    }

    // Liefert einen Snapshot im Recovery-Format plus `problems`: Befunde, die
    // nicht zum Abbruch fuehren, aber im Protokoll der ZIP stehen sollen.
    async function backupOneAd(adId, listTitle) {
        const doc = await fetchAdEditDocument(adId);
        const ff = readFormFields(doc, adId);
        const urls = collectImageUrls(doc, adId);
        const images = await mapLimit(urls, BACKUP_IMAGE_CONCURRENCY, async function (u) {
            try {
                const blob = await fetchImageBlob(u);
                return { url: u, blob: blob, mime: blob.type || 'image/jpeg' };
            } catch (e) {
                warn('Sicherung: Bild nicht geladen', { adId: adId, error: String(e) });
                return { url: u, blob: null, mime: null };
            }
        });
        const problems = [];
        if (!ff.fields.title) problems.push('kein Titel im Formular');
        if (!ff.fields.description) problems.push('keine Beschreibung im Formular');
        if (urls.length === 0) problems.push('keine Bilder gefunden');
        const failedImages = images.filter(function (i) { return !i.blob; }).length;
        if (failedImages > 0) problems.push(failedImages + ' von ' + urls.length + ' Bild(ern) nicht geladen');
        return {
            adId: String(adId),
            capturedAt: Date.now(),
            title: ff.fields.title || listTitle || '',
            fields: ff.fields,
            rawFields: ff.rawFields,
            hiddenFields: ff.hiddenFields,
            images: images,
            problems: problems
        };
    }

    // Klartext-Protokoll im Wurzelverzeichnis der ZIP: was gesichert wurde, was
    // fehlt und woran es scheiterte.
    function buildBackupReport(state) {
        const lines = [
            'Sicherung der Auswahl – ' + new Date(state.startedAt).toLocaleString(),
            'Gesichert: ' + state.done.length + ' von ' + state.total +
                (state.aborted ? ' (abgebrochen)' : ''),
            'Fehlgeschlagen: ' + state.failed.length,
            ''
        ];
        state.done.forEach(function (s) {
            const loaded = s.images.filter(function (i) { return i.blob; }).length;
            lines.push('OK     ' + s.adId + '  ' + (s.title || '(ohne Titel)') +
                '  | Felder: ' + Object.keys(s.rawFields).length +
                ' (+' + Object.keys(s.hiddenFields || {}).length + ' versteckt)' +
                ', Bilder: ' + loaded + '/' + s.images.length);
            s.problems.forEach(function (p) { lines.push('       Hinweis: ' + p); });
        });
        state.failed.forEach(function (f) {
            lines.push('FEHLER ' + f.adId + '  ' + (f.title || '') + '  | ' + f.error);
        });
        return lines.join('\n') + '\n';
    }

    async function buildBackupZip(state) {
        let files = [{ name: 'protokoll.txt', data: utf8(buildBackupReport(state)) }];
        for (const s of state.done) {
            files = files.concat(await snapshotZipFiles(s));
        }
        return buildZip(files);
    }

    let backupStopRequested = false;

    function randomBackupGapMs() {
        return BACKUP_GAP_MIN_MS + Math.floor(Math.random() * (BACKUP_GAP_MAX_MS - BACKUP_GAP_MIN_MS + 1));
    }

    // Arbeitet die Auswahl nacheinander ab. Eine fehlgeschlagene Anzeige
    // stoppt die Sicherung nicht -- sie steht als FEHLER im Protokoll.
    async function runBackup(matches, onProgress, options) {
        const opts = options || {};
        const gapMs = opts.gapMs || randomBackupGapMs;
        const state = {
            startedAt: Date.now(),
            total: matches.length,
            done: [],
            failed: [],
            current: null,
            aborted: false
        };
        backupStopRequested = false;
        for (let i = 0; i < matches.length; i++) {
            if (backupStopRequested) { state.aborted = true; break; }
            const m = matches[i];
            state.current = m;
            if (onProgress) onProgress(state);
            try {
                const snap = await backupOneAd(m.adId, m.title);
                state.done.push(snap);
                log('Gesichert adId ' + m.adId, {
                    felder: Object.keys(snap.rawFields).length,
                    versteckt: Object.keys(snap.hiddenFields).length,
                    bilder: snap.images.length,
                    hinweise: snap.problems
                });
            } catch (e) {
                state.failed.push({ adId: m.adId, title: m.title, error: e.message || String(e) });
                warn('Sicherung fehlgeschlagen adId ' + m.adId, e);
            }
            if (i < matches.length - 1 && !backupStopRequested) {
                await waitMs(gapMs(), null, function () { return backupStopRequested; });
            }
        }
        state.current = null;
        if (onProgress) onProgress(state);
        return state;
    }

    function renderBackupProgress(state) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';
        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = 'Sicherung läuft';
        overlay.appendChild(header);

        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';
        const count = document.createElement('div');
        count.setAttribute('data-ka-backup', 'count');
        count.textContent = (state.done.length + state.failed.length) + ' von ' + state.total + ' bearbeitet';
        body.appendChild(count);
        if (state.current) {
            const cur = document.createElement('div');
            cur.style.cssText = 'color:#555;font-size:12px;';
            cur.textContent = 'Aktuell: ' + (state.current.title || 'ID ' + state.current.adId);
            body.appendChild(cur);
        }
        overlay.appendChild(body);

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const stop = makeButton(backupStopRequested ? 'Wird gestoppt …' : 'Stop', false);
        stop.disabled = backupStopRequested;
        stop.onclick = function () {
            backupStopRequested = true;
            stop.disabled = true;
            stop.textContent = 'Wird gestoppt …';
        };
        actions.appendChild(stop);
        overlay.appendChild(actions);
    }

    function renderBackupDone(state, zipBlob, filename) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';
        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = state.aborted ? 'Sicherung abgebrochen' : 'Sicherung abgeschlossen';
        overlay.appendChild(header);

        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';
        const okLine = document.createElement('div');
        okLine.textContent = 'Gesichert: ' + state.done.length + ' von ' + state.total;
        body.appendChild(okLine);

        const withProblems = state.done.filter(function (s) { return s.problems.length > 0; });
        if (withProblems.length > 0) {
            const note = document.createElement('div');
            note.style.cssText = 'background:#fff7e6;border:1px solid #ffd591;padding:8px;border-radius:4px;margin-top:8px;color:#a06200;font-size:12px;';
            note.textContent = withProblems.length + ' Anzeige(n) unvollständig gesichert – Details in protokoll.txt in der ZIP.';
            body.appendChild(note);
        }
        if (state.failed.length > 0) {
            const ul = document.createElement('ul');
            ul.style.cssText = 'margin:6px 0 0 18px;color:#e74c3c;font-size:12px;';
            state.failed.forEach(function (f) {
                const li = document.createElement('li');
                li.textContent = (f.title || f.adId) + ': ' + f.error;
                ul.appendChild(li);
            });
            body.appendChild(ul);
        }
        const hint = document.createElement('div');
        hint.style.cssText = 'color:#777;font-size:11px;margin-top:8px;';
        hint.textContent = 'Die ZIP enthält pro Anzeige data.json (Texte und Felder) und die Bilder in voller Auflösung.';
        body.appendChild(hint);
        overlay.appendChild(body);

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const close = makeButton('Schließen', false);
        close.onclick = closeOverlay;
        actions.appendChild(close);
        if (zipBlob) {
            const dl = makeButton('ZIP herunterladen', true);
            dl.onclick = function () { triggerDownload(zipBlob, filename); };
            actions.appendChild(dl);
        }
        overlay.appendChild(actions);
    }

    async function startBackupFlow(matches) {
        log('Sicherung gestartet', { anzeigen: matches.length });
        const state = await runBackup(matches, renderBackupProgress);
        log('Sicherung fertig', { ok: state.done.length, fail: state.failed.length, aborted: state.aborted });
        if (!state.done.length) {
            renderBackupDone(state, null, null);
            return;
        }
        // Download nur auf Knopfdruck: ein Download ohne Klick nach einem
        // minutenlangen Lauf blockieren manche Browser ohnehin.
        const zip = await buildBackupZip(state);
        renderBackupDone(state, zip, 'ka-sicherung-' + zipTimestamp() + '.zip');
    }

    // === VERLAENGERN ===
    // Kostenloses Verlaengern der Auswahl, ohne Tab und ohne Formular. Es wird
    // nichts geloescht und nichts neu angelegt.
    let extendStopRequested = false;

    // Erst das Meta-Tag der Seite, sonst wie die Seite selbst aus dem Profil.
    async function resolveCsrfToken() {
        const meta = document.querySelector('meta[name="_csrf"], meta[name="csrf-token"]');
        const fromMeta = meta && meta.getAttribute('content');
        if (fromMeta) return fromMeta;
        const res = await fetchWithTimeout(AD_PROFILE_JSON_PATH, {
            headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            credentials: 'same-origin'
        }, JSON_FETCH_TIMEOUT_MS);
        if (!res.ok) throw new Error('CSRF-Token nicht ermittelbar (HTTP ' + res.status + ')');
        const data = await res.json();
        if (!data || typeof data.csrfToken !== 'string' || !data.csrfToken) {
            throw new Error('CSRF-Token nicht ermittelbar');
        }
        return data.csrfToken;
    }

    // Eine Anzeige pro Request, wie beim Klick auf der Seite. Die Antwort
    // lautet {"action":"EXTEND","success":[id],"error":[],"ads":[{id,endDate}]}.
    // Auch eine abgelehnte Verlaengerung kommt mit HTTP 200, dann mit
    // "success":[],"error":[id],"ads":[]. Steht die ID in `error` oder fehlt
    // sie in `success`, gilt die Anzeige deshalb als nicht verlaengert. Eine 2xx-Antwort ohne diese Felder zaehlt wie auf der
    // Seite als Erfolg, aber als unbestaetigt (`confirmed: false`).
    async function extendOneAd(adId, csrfToken) {
        if (!/^\d{1,20}$/.test(String(adId))) throw new Error('Ungültige Anzeigen-ID');
        const res = await fetchWithTimeout(AD_EXTEND_JSON_PATH + '?ids=' + adId, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'X-CSRF-TOKEN': csrfToken
            },
            credentials: 'same-origin'
        }, EXTEND_REQUEST_TIMEOUT_MS);
        let body = '';
        try { body = await res.text(); } catch (e) { /* Antwort ohne Body */ }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return evaluateExtendAnswer(adId, body);
    }

    function evaluateExtendAnswer(adId, body) {
        const id = String(adId);
        const answer = String(body || '').slice(0, 300);
        let data = null;
        try { data = JSON.parse(String(body || '')); } catch (e) { /* kein JSON */ }
        const hasId = function (list) {
            return Array.isArray(list) && list.some(function (x) {
                return String(x !== null && typeof x === 'object' ? x.id : x) === id;
            });
        };
        if (!data || typeof data !== 'object' || (!Array.isArray(data.success) && !Array.isArray(data.error))) {
            return { confirmed: false, endDate: null, answer: answer };
        }
        if (hasId(data.error)) throw new Error('Server meldet Fehler');
        if (!hasId(data.success)) throw new Error('vom Server nicht bestätigt');
        const ad = Array.isArray(data.ads)
            ? data.ads.find(function (a) { return a && String(a.id) === id; })
            : null;
        const end = ad ? parseJsonDate(ad.endDate) : null;
        return { confirmed: true, endDate: end ? formatDate(end) : null, answer: answer };
    }

    // IDs der Anzeigen mit gebuchtem Paket ausser dem Basispaket, dieselbe
    // Bedingung wie `hasNonExpiringBundle` im Seiten-JS.
    async function fetchBundledAdIds() {
        const tok = await fetchWithTimeout(AD_ACCESS_TOKEN_PATH, {
            headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            credentials: 'same-origin'
        }, JSON_FETCH_TIMEOUT_MS);
        if (!tok.ok) throw new Error('Zugriffstoken HTTP ' + tok.status);
        const auth = tok.headers && tok.headers.get('authorization');
        if (!auth) throw new Error('kein Zugriffstoken');
        const res = await fetchWithTimeout(AD_BUNDLES_URL, {
            headers: { 'Accept': 'application/json', 'Authorization': auth },
            credentials: 'omit'
        }, JSON_FETCH_TIMEOUT_MS);
        if (!res.ok) throw new Error('Paketliste HTTP ' + res.status);
        const data = await res.json();
        if (!data || !Array.isArray(data.bundles)) throw new Error('Paketliste ohne bundles');
        const ids = new Set();
        data.bundles.forEach(function (b) {
            if (b && b.adId !== undefined && b.bundle && typeof b.bundle === 'object' &&
                b.bundle.bundleType !== 'BASIS_PACKET') {
                ids.add(String(b.adId));
            }
        });
        return ids;
    }

    function randomExtendGapMs() {
        return EXTEND_GAP_MIN_MS + Math.floor(Math.random() * (EXTEND_GAP_MAX_MS - EXTEND_GAP_MIN_MS + 1));
    }

    // Vor dem ersten Request wird die Liste frisch geladen und jede Anzeige
    // gegen den aktuellen Serverstand geprueft. Die Auswahl im Overlay kann aus
    // dem Cache stammen; verschickt wird nur, was JETZT kostenlos verlaengerbar
    // ist. Scheitert das Laden, wird gar nichts verschickt. Anzeigen mit
    // gebuchtem Paket werden uebersprungen. Laesst sich die Paketliste nicht
    // laden, geht der Lauf wie auf der Seite ohne diese Pruefung weiter
    // (`state.bundleCheckFailed` nennt den Grund).
    async function runExtend(matches, onProgress, options) {
        const opts = options || {};
        const gapMs = opts.gapMs || randomExtendGapMs;
        const state = {
            total: matches.length,
            done: [],
            failed: [],
            skipped: [],
            current: null,
            aborted: false,
            bundleCheckFailed: null
        };
        extendStopRequested = false;
        if (onProgress) onProgress(state);

        const fresh = await fetchAdListJson();
        const byId = new Map();
        fresh.forEach(function (ad) { if (ad && ad.id !== undefined) byId.set(String(ad.id), ad); });
        const token = await resolveCsrfToken();
        let bundled = null;
        try {
            bundled = await fetchBundledAdIds();
        } catch (e) {
            state.bundleCheckFailed = e.message || String(e);
            warn('Paketliste nicht geladen, Pakete werden nicht geprüft', e);
        }

        let sent = 0;
        for (let i = 0; i < matches.length; i++) {
            if (extendStopRequested) { state.aborted = true; break; }
            const m = matches[i];
            const raw = byId.get(String(m.adId));
            if (!raw) {
                state.skipped.push({ adId: m.adId, title: m.title, reason: 'nicht mehr in der Liste' });
                continue;
            }
            if (!isFreeExtendable(raw)) {
                state.skipped.push({
                    adId: m.adId,
                    title: m.title,
                    reason: (raw.extend === true && raw.extensionFee) ? 'kostenpflichtig' : 'nicht verlängerbar'
                });
                continue;
            }
            if (bundled && bundled.has(String(m.adId))) {
                state.skipped.push({ adId: m.adId, title: m.title, reason: 'Paket gebucht' });
                continue;
            }
            if (sent > 0) {
                await waitMs(gapMs(), null, function () { return extendStopRequested; });
                if (extendStopRequested) { state.aborted = true; break; }
            }
            state.current = m;
            if (onProgress) onProgress(state);
            sent++;
            try {
                const result = await extendOneAd(m.adId, token);
                state.done.push({ adId: m.adId, title: m.title, endDate: result.endDate, confirmed: result.confirmed });
                log('Verlängert adId ' + m.adId, { bis: result.endDate, bestaetigt: result.confirmed, antwort: result.answer });
            } catch (e) {
                state.failed.push({ adId: m.adId, title: m.title, error: e.message || String(e) });
                warn('Verlängern fehlgeschlagen adId ' + m.adId, e);
            }
        }
        state.current = null;
        // Enddaten haben sich geaendert -- der Cache darf sie nicht mehr liefern.
        invalidateAdListCache();
        if (onProgress) onProgress(state);
        return state;
    }

    function renderExtendProgress(state) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';
        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = 'Verlängern läuft';
        overlay.appendChild(header);

        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';
        const count = document.createElement('div');
        count.setAttribute('data-ka-extend', 'count');
        count.textContent = (state.done.length + state.failed.length + state.skipped.length) +
            ' von ' + state.total + ' bearbeitet';
        body.appendChild(count);
        if (state.current) {
            const cur = document.createElement('div');
            cur.style.cssText = 'color:#555;font-size:12px;';
            cur.textContent = 'Aktuell: ' + (state.current.title || 'ID ' + state.current.adId);
            body.appendChild(cur);
        }
        overlay.appendChild(body);

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const stop = makeButton(extendStopRequested ? 'Wird gestoppt …' : 'Stop', false);
        stop.disabled = extendStopRequested;
        stop.onclick = function () {
            extendStopRequested = true;
            stop.disabled = true;
            stop.textContent = 'Wird gestoppt …';
        };
        actions.appendChild(stop);
        overlay.appendChild(actions);
    }

    function renderExtendDone(state, fatalError) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';
        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = fatalError ? 'Verlängern nicht gestartet'
            : (state.aborted ? 'Verlängern abgebrochen' : 'Verlängern abgeschlossen');
        overlay.appendChild(header);

        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';
        if (fatalError) {
            const err = document.createElement('div');
            err.setAttribute('data-ka-extend', 'fatal');
            err.style.cssText = 'color:#e74c3c;';
            err.textContent = 'Es wurde nichts verlängert: ' + fatalError;
            body.appendChild(err);
        } else {
            const okLine = document.createElement('div');
            okLine.setAttribute('data-ka-extend', 'ok');
            okLine.textContent = 'Verlängert: ' + state.done.length + ' von ' + state.total;
            body.appendChild(okLine);
            const lists = [
                [state.done, '#2e7d32', function (d) {
                    if (!d.confirmed) return (d.title || d.adId) + ': Antwort ohne Bestätigung, bitte nach dem Neuladen prüfen';
                    return (d.title || d.adId) + (d.endDate ? ': läuft bis ' + d.endDate : ': verlängert');
                }],
                [state.skipped, '#a06200', function (s) { return (s.title || s.adId) + ': übersprungen (' + s.reason + ')'; }],
                [state.failed, '#e74c3c', function (f) { return (f.title || f.adId) + ': ' + f.error; }]
            ];
            lists.forEach(function (entry) {
                if (!entry[0].length) return;
                const ul = document.createElement('ul');
                ul.style.cssText = 'margin:6px 0 0 18px;font-size:12px;color:' + entry[1] + ';';
                entry[0].forEach(function (item) {
                    const li = document.createElement('li');
                    li.textContent = entry[2](item);
                    ul.appendChild(li);
                });
                body.appendChild(ul);
            });
            if (state.bundleCheckFailed) {
                const bw = document.createElement('div');
                bw.setAttribute('data-ka-extend', 'bundle-unchecked');
                bw.style.cssText = 'color:#a06200;font-size:12px;margin-top:6px;';
                bw.textContent = 'Gebuchte Pakete nicht geprüft: ' + state.bundleCheckFailed;
                body.appendChild(bw);
            }
            if (state.done.length) {
                const hint = document.createElement('div');
                hint.style.cssText = 'color:#777;font-size:11px;margin-top:8px;';
                hint.textContent = 'Die Liste auf der Seite zeigt die neuen Enddaten erst nach dem Neuladen.';
                body.appendChild(hint);
            }
        }
        overlay.appendChild(body);

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const close = makeButton('Schließen', false);
        close.onclick = closeOverlay;
        actions.appendChild(close);
        const reload = makeButton('Seite neu laden', true);
        reload.onclick = function () { window.location.reload(); };
        actions.appendChild(reload);
        overlay.appendChild(actions);
    }

    async function startExtendFlow(matches) {
        log('Verlängern gestartet', { anzeigen: matches.length });
        try {
            const state = await runExtend(matches, renderExtendProgress);
            log('Verlängern fertig', {
                ok: state.done.length, fail: state.failed.length,
                skip: state.skipped.length, aborted: state.aborted
            });
            renderExtendDone(state, null);
        } catch (e) {
            warn('Verlängern abgebrochen, nichts verschickt', e);
            renderExtendDone({ total: matches.length, done: [], failed: [], skipped: [] }, e.message || String(e));
        }
    }

    // === TEXTBAUSTEINE IN DER AUSWAHL ===
    // Die Bausteine pflegt das Hauptscript auf der Bearbeiten-Seite
    // ("Textbaustein" -> "Verwalten ..."); beide lesen denselben Schluessel.
    // Je Anzeige: Beschreibung vorab per GET pruefen (schon enthalten, zu
    // lang), dann Tab mit #kaText=<id> oeffnen; das Hauptscript haengt an,
    // speichert und meldet ueber ka-text-result-<adId>.
    const LS_SNIPPET_KEY = 'ka-textbausteine';
    const TEXT_HASH_PREFIX = '#kaText=';
    const LS_TEXT_RESULT_PREFIX = 'ka-text-result-';
    const DESCRIPTION_MAX_LENGTH = 4000;
    const TEXT_GAP_MIN_MS = 3000;
    const TEXT_GAP_MAX_MS = 8000;
    let textStopRequested = false;

    function loadSnippets() {
        let list;
        try { list = JSON.parse(localStorage.getItem(LS_SNIPPET_KEY) || '[]'); } catch (e) { return []; }
        if (!Array.isArray(list)) return [];
        return list.filter(function (s) {
            return s && typeof s.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s.id) &&
                typeof s.name === 'string' && typeof s.text === 'string' && s.text.trim() !== '';
        });
    }

    // Gleiche Regeln wie im Hauptscript (descriptionContainsSnippet,
    // appendSnippetText).
    function normalizeSnippetText(s) {
        return String(s).replace(/\s+/g, ' ').trim();
    }
    function descriptionContainsSnippet(description, text) {
        const needle = normalizeSnippetText(text);
        return needle !== '' && normalizeSnippetText(description).indexOf(needle) !== -1;
    }
    function appendSnippetText(description, text) {
        const base = String(description || '').replace(/\s+$/, '');
        const add = String(text).trim();
        return base ? base + '\n\n' + add : add;
    }

    // Vorpruefung ohne Tab: { action: 'open' | 'skip', reason? }.
    function precheckSnippet(doc, snippet) {
        const field = doc.querySelector('textarea[name="description"], textarea#ad-description');
        if (!field) return { action: 'fail', reason: 'keine Beschreibung im Formular' };
        if (descriptionContainsSnippet(field.value, snippet.text)) return { action: 'skip', reason: 'Text schon enthalten' };
        const max = field.maxLength > 0 ? field.maxLength : DESCRIPTION_MAX_LENGTH;
        const len = appendSnippetText(field.value, snippet.text).length;
        if (len > max) return { action: 'skip', reason: 'zu lang (' + len + ' von ' + max + ' Zeichen)' };
        return { action: 'open' };
    }

    function randomTextGapMs() {
        return TEXT_GAP_MIN_MS + Math.floor(Math.random() * (TEXT_GAP_MAX_MS - TEXT_GAP_MIN_MS + 1));
    }

    const TEXT_ERROR_TEXT = {
        snippet_missing: 'Baustein im Tab nicht gefunden',
        precondition_failed: 'Formular unvollständig',
        too_long: 'Beschreibung wäre zu lang',
        insert_lost: 'Text vom Formular verworfen',
        save_failed: 'Speichern ohne Ergebnis',
        save_unconfirmed: 'Speichern nicht bestätigt',
        timeout: 'keine Rückmeldung aus dem Tab',
        popup_blocked: 'Tab blockiert'
    };

    async function runTextInsert(matches, snippet, onProgress, options) {
        const opts = options || {};
        const gapMs = opts.gapMs || randomTextGapMs;
        const fetchDoc = opts.fetchDoc || fetchAdEditDocument;
        const open = opts.process || processOne;
        const state = { total: matches.length, done: [], skipped: [], failed: [], current: null, aborted: false };
        textStopRequested = false;
        if (onProgress) onProgress(state);
        let opened = 0;
        for (let i = 0; i < matches.length; i++) {
            if (textStopRequested) { state.aborted = true; break; }
            const m = matches[i];
            state.current = m;
            if (onProgress) onProgress(state);
            let check;
            try {
                check = precheckSnippet(await fetchDoc(String(m.adId)), snippet);
            } catch (e) {
                check = { action: 'fail', reason: e.message || String(e) };
            }
            if (check.action === 'skip') { state.skipped.push({ adId: m.adId, title: m.title, reason: check.reason }); continue; }
            if (check.action === 'fail') { state.failed.push({ adId: m.adId, title: m.title, error: check.reason }); continue; }
            if (opened > 0) {
                await waitMs(gapMs(), null, function () { return textStopRequested; });
                if (textStopRequested) { state.aborted = true; break; }
            }
            opened++;
            const res = await open({ adId: String(m.adId), title: m.title }, {
                hash: TEXT_HASH_PREFIX + encodeURIComponent(snippet.id),
                prefix: LS_TEXT_RESULT_PREFIX
            });
            if (res.ok && res.warning === 'already_present') {
                state.skipped.push({ adId: m.adId, title: m.title, reason: 'Text schon enthalten' });
            } else if (res.ok) {
                state.done.push({ adId: m.adId, title: m.title });
                log('Textbaustein gespeichert adId ' + m.adId);
            } else {
                state.failed.push({ adId: m.adId, title: m.title, error: TEXT_ERROR_TEXT[res.code] || res.error || 'Fehler' });
                warn('Textbaustein fehlgeschlagen adId ' + m.adId, res);
            }
        }
        state.current = null;
        invalidateAdListCache();
        if (onProgress) onProgress(state);
        return state;
    }

    function renderTextProgress(state) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';
        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = 'Textbaustein wird eingefügt';
        overlay.appendChild(header);
        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';
        const count = document.createElement('div');
        count.setAttribute('data-ka-text', 'count');
        count.textContent = (state.done.length + state.failed.length + state.skipped.length) +
            ' von ' + state.total + ' bearbeitet';
        body.appendChild(count);
        if (state.current) {
            const cur = document.createElement('div');
            cur.style.cssText = 'color:#555;font-size:12px;';
            cur.textContent = 'Aktuell: ' + (state.current.title || 'ID ' + state.current.adId);
            body.appendChild(cur);
        }
        const hint = document.createElement('div');
        hint.style.cssText = 'color:#777;font-size:11px;margin-top:6px;';
        hint.textContent = 'Jede Anzeige öffnet sich kurz in einem eigenen Tab und wird dort gespeichert. Tabs bitte nicht schließen.';
        body.appendChild(hint);
        overlay.appendChild(body);
        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const stop = makeButton(textStopRequested ? 'Wird gestoppt …' : 'Stop', false);
        stop.disabled = textStopRequested;
        stop.onclick = function () {
            textStopRequested = true;
            stop.disabled = true;
            stop.textContent = 'Wird gestoppt …';
        };
        actions.appendChild(stop);
        overlay.appendChild(actions);
    }

    function renderTextDone(state, snippet) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';
        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = state.aborted ? 'Textbaustein: abgebrochen' : 'Textbaustein: fertig';
        overlay.appendChild(header);
        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';
        const okLine = document.createElement('div');
        okLine.setAttribute('data-ka-text', 'ok');
        okLine.textContent = '"' + snippet.name + '" eingefügt und gespeichert: ' + state.done.length + ' von ' + state.total;
        body.appendChild(okLine);
        [
            [state.done, '#2e7d32', function (d) { return (d.title || d.adId) + ': gespeichert'; }],
            [state.skipped, '#a06200', function (x) { return (x.title || x.adId) + ': übersprungen (' + x.reason + ')'; }],
            [state.failed, '#e74c3c', function (f) { return (f.title || f.adId) + ': ' + f.error; }]
        ].forEach(function (entry) {
            if (!entry[0].length) return;
            const ul = document.createElement('ul');
            ul.style.cssText = 'margin:6px 0 0 18px;font-size:12px;color:' + entry[1] + ';';
            entry[0].forEach(function (item) {
                const li = document.createElement('li');
                li.textContent = entry[2](item);
                ul.appendChild(li);
            });
            body.appendChild(ul);
        });
        overlay.appendChild(body);
        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const close = makeButton('Schließen', false);
        close.onclick = closeOverlay;
        actions.appendChild(close);
        const reload = makeButton('Seite neu laden', true);
        reload.onclick = function () { window.location.reload(); };
        actions.appendChild(reload);
        overlay.appendChild(actions);
    }

    async function startTextFlow(matches, snippet) {
        log('Textbaustein gestartet', { anzeigen: matches.length, baustein: snippet.name });
        const state = await runTextInsert(matches, snippet, renderTextProgress);
        log('Textbaustein fertig', { ok: state.done.length, skip: state.skipped.length, fail: state.failed.length, aborted: state.aborted });
        renderTextDone(state, snippet);
    }

    // Zeile im Auswahl-Fenster: Baustein waehlen und auf die Auswahl anwenden.
    // Ohne Bausteine nur der Hinweis, wo sie angelegt werden.
    function buildTextSection(getChosen, onText) {
        const sec = document.createElement('div');
        sec.setAttribute('data-ka-text', 'section');
        sec.style.cssText = 'padding:8px 14px;border-top:1px solid #eee;display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px;';
        const snippets = loadSnippets();
        const label = document.createElement('label');
        label.textContent = 'Textbaustein:';
        label.style.cssText = 'font-weight:600;';
        sec.appendChild(label);
        if (!snippets.length) {
            const hint = document.createElement('span');
            hint.setAttribute('data-ka-text', 'none');
            hint.style.cssText = 'color:#777;font-size:12px;';
            hint.textContent = 'noch keine angelegt – auf der Bearbeiten-Seite einer Anzeige unten links "Textbaustein" → "Verwalten …".';
            sec.appendChild(hint);
            return { el: sec, update: function () {} };
        }
        const select = document.createElement('select');
        select.setAttribute('data-ka-text', 'select');
        select.style.cssText = 'padding:3px;max-width:220px;';
        snippets.forEach(function (sn) {
            const o = document.createElement('option');
            o.value = sn.id;
            o.textContent = sn.name;
            select.appendChild(o);
        });
        label.htmlFor = select.id = 'ka-text-select';
        sec.appendChild(select);
        const btn = makeButton('In Auswahl einfügen', false);
        btn.dataset.kaAction = 'text';
        btn.title = 'Hängt den Baustein an die Beschreibung jeder ausgewählten Anzeige und speichert sie. ' +
            'Anzeigen, die den Text schon enthalten, werden übersprungen. Es wird nichts gelöscht.';
        btn.onclick = function () {
            const chosen = getChosen();
            const sn = snippets.filter(function (x) { return x.id === select.value; })[0];
            if (!chosen.length || !sn) return;
            const preview = sn.text.length > 300 ? sn.text.slice(0, 300) + ' …' : sn.text;
            if (!window.confirm('Textbaustein "' + sn.name + '" an ' + chosen.length + ' Anzeige(n) anhängen und speichern?\n\n' +
                preview + '\n\nJede Anzeige wird kurz in einem Tab geöffnet und gespeichert.')) return;
            onText(chosen, sn);
        };
        sec.appendChild(btn);
        return {
            el: sec,
            update: function (n) {
                btn.textContent = 'In Auswahl einfügen (' + n + ')';
                btn.disabled = n === 0;
                btn.style.opacity = n === 0 ? '0.5' : '1';
                btn.style.cursor = n === 0 ? 'not-allowed' : 'pointer';
            }
        };
    }

    // === EINZEL-BUTTONS PRO ANZEIGE ===
    const BTN_STYLE = 'margin-left:8px;padding:4px 10px;cursor:pointer;border:1px solid #ccc;border-radius:4px;background:#f5f5f5;font-size:12px;vertical-align:middle;display:inline-flex;align-items:center;';

    function addControlButtons() {
        const elements = document.querySelectorAll('a[href*="/p-anzeige-bearbeiten.html?adId="]');
        elements.forEach(function (element) {
            if (element.hasAttribute(MARKER)) return;
            element.setAttribute(MARKER, 'true');

            const match = element.getAttribute('href').match(/adId=([^&]*)/);
            if (!match || !match[1]) return;
            const adId = match[1];

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = '\uD83D\uDD04 Smart neu einstellen';
            btn.title = 'Löscht Original und erstellt neue Anzeige';
            btn.style.cssText = BTN_STYLE;

            btn.onclick = function (e) {
                e.preventDefault();
                e.stopPropagation();
                openSmartRepublish(adId, btn);
            };

            const dupBtn = document.createElement('button');
            dupBtn.type = 'button';
            dupBtn.textContent = '📋 Duplizieren';
            dupBtn.title = 'Erstellt eine Kopie in neuem Tab, Original bleibt erhalten';
            dupBtn.style.cssText = BTN_STYLE;
            dupBtn.onclick = function (e) {
                e.preventDefault();
                e.stopPropagation();
                openDuplicate(adId, dupBtn);
            };

            // Reihenfolge im DOM: [Anzeige-Link] [Duplizieren] [Smart neu einstellen]
            element.after(btn);
            element.after(dupBtn);
        });
    }

    // Duplizieren: Das Hauptskript erkennt den Hash '#duplicate' auf der
    // Bearbeiten-Seite und dupliziert selbststaendig (Original bleibt erhalten).
    // Anders als beim Smart-Republish gibt es kein Loeschen und keinen Snapshot.
    // Der Helper behaelt aber das Tab-Handle und wartet auf das 'ok'-Signal, das
    // das Hauptskript auf der Bestaetigungs-Seite ueber localStorage setzt --
    // dann wird der Worker-Tab automatisch geschlossen.
    function openDuplicate(adId, button) {
        const url = 'https://www.kleinanzeigen.de/p-anzeige-bearbeiten.html?adId=' + adId + '#duplicate';
        const originalText = button.textContent;
        const lsKey = 'ka-duplicate-result-' + adId;
        try { localStorage.removeItem(lsKey); } catch (e) {}

        let tabHandle = null;
        try {
            if (typeof GM_openInTab === 'function') {
                tabHandle = GM_openInTab(url, { active: true, insert: true, setParent: true });
            }
        } catch (e) {
            warn('GM_openInTab fehlgeschlagen, fallback auf window.open', e);
        }
        if (!tabHandle) {
            const w = window.open(url, '_blank');
            if (!w) {
                button.style.color = '#e74c3c';
                button.textContent = '❌ Popup blockiert';
                setTimeout(function () {
                    button.style.color = '';
                    button.textContent = originalText;
                }, 3000);
                return;
            }
            tabHandle = { close: function () { try { w.close(); } catch (e) {} } };
        }

        button.disabled = true;
        button.style.color = '#888';
        button.textContent = '⏳ Dupliziere …';

        let done = false;
        const finishOk = function () {
            if (done) return;
            done = true;
            window.removeEventListener('storage', onStorage);
            clearInterval(pollId);
            clearTimeout(timeoutId);
            try { localStorage.removeItem(lsKey); } catch (e) {}
            try { tabHandle.close(); } catch (e) {}
            // Es gibt eine Anzeige mehr -- ein zwischengespeicherter Stand
            // waere ab jetzt unvollstaendig.
            invalidateAdListCache();
            button.style.color = '#27ae60';
            button.textContent = '✅ Dupliziert';
            setTimeout(function () {
                button.style.color = '';
                button.textContent = originalText;
                button.disabled = false;
            }, 3000);
        };

        const onStorage = function (e) {
            if (e.key === lsKey && e.newValue === 'ok') finishOk();
        };
        window.addEventListener('storage', onStorage);

        const pollId = setInterval(function () {
            try { if (localStorage.getItem(lsKey) === 'ok') finishOk(); } catch (e) {}
        }, 1000);

        // Kein Auto-Close bei Timeout: Tab offen lassen, damit der User sehen
        // kann, was passiert ist (z.B. Fehler beim Speichern).
        const timeoutId = setTimeout(function () {
            if (done) return;
            done = true;
            window.removeEventListener('storage', onStorage);
            clearInterval(pollId);
            try { localStorage.removeItem(lsKey); } catch (e) {}
            button.style.color = '';
            button.textContent = originalText;
            button.disabled = false;
        }, RESULT_WAIT_TIMEOUT_MS);
    }

    function openSmartRepublish(adId, button) {
        button.disabled = true;
        button.style.color = '#888';
        button.textContent = '\u23F3 Laeuft \u2026';
        processOne({ adId: adId, title: '' }).then(function (res) {
            if (res.ok) {
                // Diese Anzeige gibt es nicht mehr, dafuer eine neue mit anderer
                // ID. Der Cache muss weg, sonst bietet das Overlay eine geloeschte
                // Anzeige zum Neu-Einstellen an.
                invalidateAdListCache();
                button.style.color = '#27ae60';
                button.textContent = '\u2705 Fertig';
                deleteSnapshot(adId).catch(function () {});
            } else {
                button.style.color = '#e74c3c';
                button.textContent = '\u274C ' + (res.code || 'Fehler');
                button.title = res.error || 'unbekannter Fehler';
                button.disabled = false;
            }
        }, function (err) {
            warn('Single-Republish unerwartet abgebrochen', err);
            button.style.color = '#e74c3c';
            button.textContent = '\u274C Abbruch';
            button.disabled = false;
        });
    }

    // === GLOBALER BATCH-TRIGGER-BUTTON ===
    function addBatchTriggerButton() {
        if (document.getElementById(TRIGGER_BTN_ID)) return;

        const list = document.querySelector('#my-manageitems-adlist');
        if (!list) return;

        const btn = document.createElement('button');
        btn.id = TRIGGER_BTN_ID;
        btn.type = 'button';
        btn.textContent = '\u2611 Anzeigen auswählen & neu einstellen';
        btn.title = 'Öffnet die Auswahl aller Anzeigen; die ausgewählten werden nacheinander mit Zeitabstand neu eingestellt';
        btn.style.cssText = [
            'margin: 0 0 12px 0',
            'padding: 8px 16px',
            'cursor: pointer',
            'border: 1px solid #007bff',
            'border-radius: 6px',
            'background: #007bff',
            'color: #fff',
            'font-size: 13px',
            'font-weight: 600'
        ].join(';');

        btn.onclick = function () {
            startBatchFlow();
        };

        list.parentElement.insertBefore(btn, list);
    }

    // Das allgemeine 100er-Kontingent betrifft nur Konsumgueter, Services und
    // Jobs. Kleinanzeigen entscheidet beim Inserieren kategoriebasiert, ob
    // Kosten entstehen; der Counter ist deshalb ein transparenter Serverwert,
    // aber keine Kostenprognose fuer jede einzelne Kategorie.
    async function fetchAdQuota() {
        const res = await fetchWithTimeout(AD_QUOTA_JSON_PATH, {
            headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            credentials: 'same-origin'
        }, JSON_FETCH_TIMEOUT_MS);
        if (!res.ok) throw new Error('HTTP ' + res.status);

        const data = await res.json();
        const used = data && data.newAdCount;
        if (!Number.isInteger(used) || used < 0) {
            throw new Error('newAdCount fehlt oder ist ungueltig');
        }
        return {
            used: used,
            limit: FREE_AD_LIMIT,
            available: Math.max(0, FREE_AD_LIMIT - used)
        };
    }

    function addAdQuotaCounter() {
        if (document.getElementById('ka-ad-quota')) return;

        const list = document.querySelector('#my-manageitems-adlist');
        if (!list || !list.parentElement) return;

        const counter = document.createElement('p');
        counter.id = 'ka-ad-quota';
        counter.setAttribute('role', 'status');
        counter.textContent = 'Anzeigenkontingent wird geladen …';
        counter.title = 'Serverwert: neu aufgegebene Anzeigen in den letzten 30 Tagen. Ob eine Anzeige kostenpflichtig ist, entscheidet Kleinanzeigen je nach Kategorie.';
        counter.style.cssText = [
            'margin: 0 0 12px 0', 'font-size: 13px', 'color: #4b5563'
        ].join(';');
        list.parentElement.insertBefore(counter, list);

        fetchAdQuota().then(function (quota) {
            counter.textContent = 'Kostenloses Kontingent (letzte 30 Tage): ' +
                quota.used + ' von ' + quota.limit + ' verbraucht · ' + quota.available + ' verfügbar';
        }).catch(function (error) {
            counter.textContent = 'Anzeigenkontingent derzeit nicht verfügbar';
            warn('Anzeigenkontingent konnte nicht geladen werden', error);
        });
    }

    // === KARTEN AUSWAEHLEN ===
    function parseEndDate(dateStr) {
        const m = (dateStr || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
        if (!m) return null;
        const d = new Date(parseInt(m[3], 10), parseInt(m[2], 10) - 1, parseInt(m[1], 10));
        return isNaN(d.getTime()) ? null : d;
    }

    function daysUntil(date) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const dayMs = 24 * 60 * 60 * 1000;
        return Math.round((date.getTime() - today.getTime()) / dayMs);
    }

    // Toleranter als parseEndDate: die JSON-Felder sind nicht dokumentiert,
    // deshalb wird "TT.MM.JJJJ" irgendwo im String akzeptiert und notfalls auf
    // Date.parse zurueckgefallen (ISO-Datum).
    function parseJsonDate(value) {
        if (!value) return null;
        const str = String(value);
        const m = str.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
        if (m) {
            const d = new Date(parseInt(m[3], 10), parseInt(m[2], 10) - 1, parseInt(m[1], 10));
            return isNaN(d.getTime()) ? null : d;
        }
        const t = Date.parse(str);
        return isNaN(t) ? null : new Date(t);
    }

    function daysSince(date) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const dayMs = 24 * 60 * 60 * 1000;
        return Math.max(0, Math.round((today.getTime() - date.getTime()) / dayMs));
    }

    // Holt alle Seiten der Anzeigenliste. Bricht ab, sobald eine Seite leer ist
    // oder `paging.last` erreicht wurde.
    async function fetchAdListJson() {
        const ads = [];
        let lastPage = null;

        for (let pageNum = 1; pageNum <= MAX_JSON_PAGES; pageNum++) {
            const res = await fetchWithTimeout(AD_LIST_JSON_PATH + '?pageNum=' + pageNum + '&sort=DEFAULT', {
                headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'same-origin'
            }, JSON_FETCH_TIMEOUT_MS);
            if (!res.ok) throw new Error('HTTP ' + res.status);

            const data = await res.json();
            if (!data || !Array.isArray(data.ads) || data.ads.length === 0) break;

            data.ads.forEach(function (ad) { ads.push(ad); });

            if (lastPage === null && data.paging && typeof data.paging.last === 'number') {
                lastPage = data.paging.last;
            }
            if (lastPage !== null && pageNum >= lastPage) break;
        }

        return ads;
    }

    // Alter einer Anzeige aus der JSON-Antwort, in dieser Reihenfolge:
    //
    // 1. adLifeTimeInSeconds -- der Server nennt das Alter direkt. Kein
    //    Datumsparsen, keine Abhaengigkeit von der lokalen Uhr oder Zeitzone.
    //    Live gegengeprueft: liefert exakt dieselben Werte wie die Rechnung aus
    //    creationDate (0 Tage fuer heute erstellte, 3 fuer die vom 15.08.).
    // 2. creationDate -- das echte Erstelldatum, lokal verrechnet.
    // 3. Restlaufzeit -- die alte Schaetzung ueber AD_RUNTIME_DAYS. Nur noch
    //    Notnagel, entsprechend als ungenau markiert.
    function ageFromJsonAd(ad, created, daysLeft) {
        if (ad && typeof ad.adLifeTimeInSeconds === 'number' && ad.adLifeTimeInSeconds >= 0) {
            // Abgerundet: eine heute erstellte Anzeige ist 0 Tage alt, nicht 1.
            return { ageDays: Math.floor(ad.adLifeTimeInSeconds / 86400), exact: true };
        }
        if (created) return { ageDays: daysSince(created), exact: true };
        return { ageDays: ageFromDaysLeft(daysLeft), exact: false };
    }

    // Ein JSON-Objekt in dieselbe Form bringen, die das Overlay vom DOM kennt.
    // Rueckgabe null = unbrauchbar (fehlende ID oder gar kein Datum).
    function mapJsonAd(ad) {
        if (!ad || ad.id === undefined || ad.id === null) return null;
        const adId = String(ad.id);
        if (!/^\d{1,20}$/.test(adId)) return null;

        const created = parseJsonDate(ad.creationDate);
        const end = parseJsonDate(ad.endDate);
        if (!created && !end) return null;

        const daysLeft = end ? daysUntil(end) : null;
        const age = ageFromJsonAd(ad, created, daysLeft);
        const ageDays = age.ageDays;

        return {
            adId: adId,
            title: (ad.title || '(ohne Titel)').replace(/\s+/g, ' ').trim(),
            endText: end ? formatDate(end) : '',
            daysLeft: daysLeft,
            ageDays: ageDays,
            ageExact: age.exact,
            favCount: typeof ad.watchCount === 'number' ? ad.watchCount : null,
            viewCount: typeof ad.viewCount === 'number' ? ad.viewCount : null,
            extendable: isFreeExtendable(ad)
        };
    }

    // Dieselbe Bedingung wie der Verlaengern-Knopf der Seite: aktiv nur bei
    // `extend`. Mit `extensionFee` kostet die Verlaengerung Geld und fuehrt in
    // den Warenkorb -- das bleibt dem Nutzer per Hand vorbehalten. Bei nicht
    // verlaengerbaren Anzeigen fehlt `extend` im JSON ganz.
    function isFreeExtendable(ad) {
        return !!ad && ad.extend === true && !ad.extensionFee && ad.unlimitedLifetime !== true;
    }

    function formatDate(d) {
        const pad = function (n) { return (n < 10 ? '0' : '') + n; };
        return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.' + d.getFullYear();
    }

    async function collectCandidatesJson() {
        const raw = await fetchAdListJson();
        const matches = [];
        const skipped = [];

        raw.forEach(function (ad) {
            const mapped = mapJsonAd(ad);
            if (mapped) matches.push(mapped);
            else skipped.push({ adId: ad && ad.id ? String(ad.id) : null, title: (ad && ad.title) || '(ohne Titel)', reason: 'kein Datum' });
        });

        return { matches: matches, skipped: skipped, source: 'json' };
    }

    // JSON zuerst, DOM als Rueckfallebene. Die JSON-Quelle kennt alle Seiten und
    // das echte Erstelldatum; faellt sie aus (Schnittstelle geaendert, nicht
    // eingeloggt, Netzfehler), arbeitet der Batch mit dem DOM
    // weiter -- dann eben nur mit der sichtbaren Seite und geschaetztem Alter.
    async function collectCandidatesResilient(options) {
        const force = !!(options && options.force);

        if (!force) {
            const hit = readAdListCache();
            if (hit) {
                const ageSec = Math.round(cachedAdListAgeMs() / 1000);
                log('Anzeigenliste aus dem Cache (' + ageSec + 's alt)');
                const copy = cloneCollectResult(hit);
                copy.fromCache = true;
                copy.ageSeconds = ageSec;
                return copy;
            }
        }

        try {
            const viaJson = await collectCandidatesJson();
            if (viaJson.matches.length > 0) {
                // Nur die JSON-Quelle wird gehalten. Der DOM-Weg kostet kein
                // Netz und spiegelt ohnehin genau die sichtbare Seite -- ihn zu
                // cachen brächte nichts und könnte veralten.
                // Kopie ablegen, Original herausgeben: Was der Aufrufer damit
                // macht, darf den Cache nicht beruehren.
                adListCache = { at: Date.now(), result: cloneCollectResult(viaJson) };
                return viaJson;
            }
            warn('JSON-Quelle lieferte keine Anzeigen – falle auf die Seitenansicht zurück');
        } catch (e) {
            warn('JSON-Quelle nicht verfügbar – falle auf die Seitenansicht zurück', e);
        }
        const viaDom = collectCandidates();
        viaDom.source = 'dom';
        return viaDom;
    }

    // Merklisten-Zaehler der Karte. Die Statistikzeile enthaelt immer einen
    // Eintrag "N mal gemerkt" -- auch bei null ("0 mal gemerkt"), das Element
    // fehlt also nicht. Aufgehaengt am Icon-Attribut data-title, weil die
    // Klassen daneben Utility-Klassen sind und sich bei jedem Redesign aendern.
    // Rueckgabe null = nicht lesbar (NICHT 0): sonst wuerde ein Markup-Umbau
    // jede gemerkte Anzeige stillschweigend als "nicht gemerkt" durchwinken.
    function parseFavCount(card) {
        const icon = card.querySelector('svg[data-title="favoriteOutline"]');
        let host = icon ? icon.closest('li') : null;
        if (!host) {
            host = Array.prototype.find.call(card.querySelectorAll('li'), function (li) {
                return /mal gemerkt/i.test(li.textContent || '');
            }) || null;
        }
        const m = (host ? host.textContent : '').match(/([\d.]+)\s*mal gemerkt/i);
        if (!m) return null;
        const n = parseInt(m[1].replace(/\./g, ''), 10);
        return isNaN(n) ? null : n;
    }

    // Der Titel-Link einer Karte beginnt mit einem nur fuer Screenreader
    // sichtbaren <span class="sr-only">Anzeige </span>.
    // textContent nimmt ihn mit; ohne ihn steht der Titel wie auf der Seite.
    function cardTitleText(link) {
        const copy = link.cloneNode(true);
        copy.querySelectorAll('.sr-only').forEach(function (n) { n.remove(); });
        return copy.textContent.trim();
    }

    function collectCandidates() {
        const cards = document.querySelectorAll('li[data-testid="ad-card"][data-adid]');
        const matches = [];
        const skipped = [];

        cards.forEach(function (card) {
            const adId = card.getAttribute('data-adid');
            const titleEl = card.querySelector('h3 a');
            const title = titleEl ? cardTitleText(titleEl) : '(ohne Titel)';
            const endEl = card.querySelector('.managead-listitem-enddate');
            const endText = endEl ? endEl.textContent.trim() : '';
            const endDate = parseEndDate(endText);

            if (!adId || !endDate) {
                skipped.push({ adId: adId, title: title, reason: 'kein Datum' });
                return;
            }

            // Es werden ALLE Anzeigen mit lesbarem Datum gelistet. Was
            // tatsaechlich laeuft, entscheidet die Auswahl im
            // Overlay -- dort ist beim Oeffnen nichts angehakt.
            const days = daysUntil(endDate);
            matches.push({
                adId: adId,
                title: title,
                endText: endText,
                daysLeft: days,
                ageDays: ageFromDaysLeft(days),
                // Die Karte nennt kein Erstelldatum -- das Alter bleibt hier
                // eine Ableitung aus der Restlaufzeit.
                ageExact: false,
                favCount: parseFavCount(card)
            });
        });

        return { matches: matches, skipped: skipped };
    }

    // === OVERLAY ===
    function ensureOverlay() {
        let overlay = document.getElementById(OVERLAY_ID);
        if (overlay) return overlay;

        overlay = document.createElement('div');
        overlay.id = OVERLAY_ID;
        overlay.style.cssText = [
            'position: fixed', 'top: 20px', 'right: 20px',
            'width: 380px', 'max-height: 80vh', 'overflow-y: auto',
            'background: #fff', 'border: 1px solid #d0d0d0',
            'border-radius: 8px', 'box-shadow: 0 6px 24px rgba(0,0,0,0.18)',
            'z-index: 100000', 'font-family: system-ui, sans-serif',
            'font-size: 13px', 'color: #222'
        ].join(';');
        document.body.appendChild(overlay);
        return overlay;
    }

    function closeOverlay() {
        const overlay = document.getElementById(OVERLAY_ID);
        if (overlay) overlay.remove();
    }

    function makeButton(label, primary) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.style.cssText = primary
            ? 'padding:6px 14px;border:1px solid #007bff;border-radius:4px;background:#007bff;color:#fff;cursor:pointer;font-weight:600;'
            : 'padding:6px 14px;border:1px solid #ccc;border-radius:4px;background:#f5f5f5;cursor:pointer;';
        return b;
    }

    // Gemeinsam fuer alle Overlays, damit Anzeige und Log-Text gleich bleiben.
    async function appendRecoveryIfPresent(parent) {
        let snapsMeta = [];
        try { snapsMeta = await listSnapshotMeta(); }
        catch (e) { warn('Recovery-Listing fehlgeschlagen', e); }

        // Liste und Import teilen sich einen Rahmen, damit ein Import oder
        // eine Wiederherstellung die Liste an Ort und Stelle erneuern kann.
        const wrap = document.createElement('div');
        wrap.setAttribute('data-ka-recovery', '');
        parent.appendChild(wrap);
        const rerender = async function (statusText) {
            let fresh = [];
            try { fresh = await listSnapshotMeta(); }
            catch (e) { warn('Recovery-Listing fehlgeschlagen', e); }
            wrap.innerHTML = '';
            await appendRecoverySection(wrap, fresh, rerender);
            appendImportSection(wrap, rerender, statusText);
        };
        await appendRecoverySection(wrap, snapsMeta, rerender);
        appendImportSection(wrap, rerender);
    }

    // onChange (optional) wird nach "Alle löschen" und nach einer
    // Wiederherstellung gerufen, damit der Aufrufer die Liste neu aufbaut.
    async function appendRecoverySection(parent, snapsMeta, onChange) {
        if (!snapsMeta.length) return;
        const sec = document.createElement('div');
        sec.style.cssText = 'padding:10px 14px;border-top:1px solid #eee;background:#fff7e6;';
        const title = document.createElement('div');
        title.style.cssText = 'font-weight:600;color:#a06200;margin-bottom:6px;';
        title.textContent = '\u26A0 ' + snapsMeta.length + ' Recovery-Snapshot(s) verfügbar';
        sec.appendChild(title);

        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:11px;color:#777;margin-bottom:6px;';
        hint.textContent = 'Wiederherstellen öffnet "Anzeige aufgeben" vorbefüllt mit Texten, Feldern und Bildern. Abgeschickt wird erst durch dich.';
        sec.appendChild(hint);

        const ul = document.createElement('ul');
        ul.style.cssText = 'margin:4px 0 8px 18px;font-size:12px;color:#555;';
        snapsMeta.forEach(function (s) {
            const li = document.createElement('li');
            li.style.cssText = 'margin-bottom:4px;';
            const dt = new Date(s.capturedAt || Date.now());
            const text = document.createElement('span');
            text.textContent = (s.title || '(ohne Titel)') + ' (ID ' + s.adId + ', ' + s.imageCount + ' Bilder, ' + dt.toLocaleString() + ') ';
            li.appendChild(text);
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.textContent = 'Wiederherstellen';
            restore.setAttribute('data-ka-restore', s.adId);
            restore.title = s.categoryId
                ? 'Öffnet "Anzeige aufgeben" in der gespeicherten Kategorie, befüllt aus dieser Sicherung'
                : 'Öffnet "Anzeige aufgeben" – Kategorie bitte wählen, danach wird das Formular aus dieser Sicherung befüllt';
            restore.style.cssText = 'padding:2px 8px;border:1px solid #007bff;border-radius:4px;background:#007bff;color:#fff;cursor:pointer;font-size:11px;';
            restore.onclick = function () {
                openRestore(s, restore, function () {
                    if (typeof onChange === 'function') onChange();
                });
            };
            li.appendChild(restore);
            ul.appendChild(li);
        });
        sec.appendChild(ul);

        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;';
        const dl = makeButton('Als ZIP herunterladen', true);
        dl.onclick = async function () {
            dl.disabled = true;
            dl.textContent = 'Erzeuge ZIP \u2026';
            try {
                await downloadRecoveryZip();
                dl.textContent = '\u2713 ZIP heruntergeladen';
            } catch (e) {
                warn('ZIP-Download fehlgeschlagen', e);
                dl.textContent = 'Fehler';
            }
        };
        const clr = makeButton('Alle löschen', false);
        clr.onclick = async function () {
            if (!confirm('Alle ' + snapsMeta.length + ' Snapshots wirklich löschen?')) return;
            await clearAllSnapshots();
            if (typeof onChange === 'function') onChange();
            else sec.remove();
        };
        row.appendChild(dl);
        row.appendChild(clr);
        sec.appendChild(row);

        parent.appendChild(sec);
    }

    // Import einer Recovery- oder Sicherungs-ZIP. Die Anzeigen landen als
    // Snapshots in derselben Ablage wie die Recovery-Liste und erscheinen
    // dort mit Wiederherstellen-Knopf. Der Dateidialog oeffnet sich nur auf
    // Klick; die Datei verlaesst den Browser nicht.
    function appendImportSection(parent, onChange, statusText) {
        const sec = document.createElement('div');
        sec.style.cssText = 'padding:8px 14px;border-top:1px solid #eee;display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;color:#555;';

        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zip,application/zip';
        input.style.display = 'none';
        input.setAttribute('data-ka-import', '');

        const btn = makeButton('Sicherung importieren (ZIP)', false);
        btn.title = 'Liest eine Recovery- oder Sicherungs-ZIP dieses Scripts ein. Die Anzeigen erscheinen dann oben zur Wiederherstellung.';
        btn.onclick = function () { input.click(); };

        const status = document.createElement('span');
        status.setAttribute('data-ka-import-status', '');
        if (statusText) status.textContent = statusText;

        input.onchange = async function () {
            const file = input.files && input.files[0];
            if (!file) return;
            btn.disabled = true;
            status.textContent = 'Lese ZIP \u2026';
            try {
                const res = await importBackupZip(file);
                log('Sicherung importiert', { anzeigen: res.snapshots.length, vorhanden: res.kept, probleme: res.problems });
                const found = res.snapshots.length + res.kept.length;
                const text = res.snapshots.length + ' Anzeige(n) importiert' +
                    (res.kept.length ? ', ' + res.kept.length + ' schon als Snapshot vorhanden (nicht ersetzt)' : '') +
                    (res.problems.length ? ', ' + res.problems.length + ' Eintrag/Einträge übersprungen' : '') +
                    (found ? '' : ' – keine data.json in der ZIP gefunden');
                status.textContent = text;
                btn.disabled = false;
                if (res.snapshots.length && typeof onChange === 'function') await onChange(text);
            } catch (e) {
                warn('Import fehlgeschlagen', e);
                status.textContent = 'Import fehlgeschlagen: ' + (e && e.message ? e.message : e);
                btn.disabled = false;
            }
        };

        sec.appendChild(btn);
        sec.appendChild(status);
        sec.appendChild(input);
        parent.appendChild(sec);
        return { button: btn, input: input, status: status };
    }

    // Abgeleitetes Alter in Tagen (siehe AD_RUNTIME_DAYS). Nie negativ: eine
    // frisch verlaengerte Anzeige kann mehr Restlaufzeit haben als die
    // Regellaufzeit, das waere sonst ein negatives Alter.
    function ageFromDaysLeft(daysLeft) {
        return Math.max(0, AD_RUNTIME_DAYS - daysLeft);
    }

    function ageBand(ageDays) {
        return AGE_BANDS.find(function (b) { return ageDays >= b.minAge; }) ||
            AGE_BANDS[AGE_BANDS.length - 1];
    }

    // === PAUSEN-EINSTELLUNG ===
    function defaultDelayConfig() {
        return { min: DEFAULT_DELAY_MIN_MINUTES, max: DEFAULT_DELAY_MAX_MINUTES };
    }

    function clampMinutes(value) {
        return Math.min(DELAY_LIMIT_MAX_MINUTES, Math.max(DELAY_LIMIT_MIN_MINUTES, value));
    }

    // Bringt beliebige Eingaben (gespeichertes JSON, Aufrufparameter) auf ein
    // benutzbares Paar. Jeder unbrauchbare Einzelwert faellt auf seinen Default
    // zurueck -- lieber eine Pause zu viel als der Batch ohne jede Pause, weil
    // im Storage Unsinn stand.
    function sanitizeDelayConfig(raw) {
        const fallback = defaultDelayConfig();
        const src = (raw && typeof raw === 'object') ? raw : {};
        const read = function (value, def) {
            // Nur Zahl und String sind verwertbare Eingaben. Ohne diese Schranke
            // liefe alles andere durch Number(): null, false und [] ergeben
            // jeweils 0, isFinite(0) ist wahr und DELAY_LIMIT_MIN_MINUTES ist 0
            // -- die 0 kaeme also durch und der Batch liefe ohne jede Pause.
            // Genau das soll der Kommentar ueber dieser Funktion verhindern.
            // Eine echte 0 als Zahl bleibt weiter erlaubt.
            if (typeof value !== 'number' && typeof value !== 'string') return def;
            const n = (typeof value === 'string') ? Number(value.trim()) : Number(value);
            if (typeof value === 'string' && value.trim() === '') return def;
            if (!isFinite(n)) return def;
            return clampMinutes(Math.round(n));
        };
        let min = read(src.min, fallback.min);
        let max = read(src.max, fallback.max);
        // Verdrehte Grenzen werden hier getauscht, nicht verworfen. Das ist die
        // Reparatur beim LESEN -- waehrend der Eingabe urteilt
        // validateDelayInput, damit dem Nutzer nichts unter dem Cursor springt.
        if (min > max) { const swap = min; min = max; max = swap; }
        return { min: min, max: max };
    }

    // Reine Formular-Pruefung. Schreibt nichts um, sondern sagt nur, ob die
    // beiden Felder so verwendbar sind.
    function validateDelayInput(minRaw, maxRaw) {
        const parse = function (value) {
            const str = String((value === null || value === undefined) ? '' : value).trim();
            if (!/^\d{1,4}$/.test(str)) return null;
            const n = parseInt(str, 10);
            if (n < DELAY_LIMIT_MIN_MINUTES || n > DELAY_LIMIT_MAX_MINUTES) return null;
            return n;
        };
        const min = parse(minRaw);
        const max = parse(maxRaw);
        if (min === null || max === null) return { ok: false, reason: 'range' };
        if (min > max) return { ok: false, reason: 'order', min: min, max: max };
        return { ok: true, min: min, max: max };
    }

    function loadDelayConfig() {
        try {
            const raw = localStorage.getItem(LS_DELAY_KEY);
            if (!raw) return defaultDelayConfig();
            return sanitizeDelayConfig(JSON.parse(raw));
        } catch (e) {
            // Kein Storage (Privatmodus, blockierte Sandbox) oder kaputtes JSON:
            // der Batch laeuft mit den Standardwerten weiter, nur ohne Gedaechtnis.
            warn('Pausen-Einstellung nicht lesbar -- nutze Standardwerte', e);
            return defaultDelayConfig();
        }
    }

    function saveDelayConfig(cfg) {
        const clean = sanitizeDelayConfig(cfg);
        try {
            localStorage.setItem(LS_DELAY_KEY, JSON.stringify(clean));
        } catch (e) {
            warn('Pausen-Einstellung konnte nicht gespeichert werden', e);
        }
        return clean;
    }

    // === SCHNELLWAHL NACH TAGEN ===
    // Ganze Tage von 0 bis PICK_LIMIT_MAX_DAYS, sonst null. Leeres Feld,
    // Kommazahl oder Text sind kein Wert -- die Schnellwahl waehlt dann nichts
    // aus, statt zu raten.
    function parsePickDays(value) {
        if (typeof value !== 'number' && typeof value !== 'string') return null;
        const str = String(value).trim();
        if (!/^\d+$/.test(str)) return null;
        const n = parseInt(str, 10);
        return n <= PICK_LIMIT_MAX_DAYS ? n : null;
    }

    function defaultPickConfig() {
        return { older: DEFAULT_PICK_OLDER_DAYS, ending: DEFAULT_PICK_ENDING_DAYS };
    }

    // Jeder unbrauchbare Einzelwert faellt auf seinen Startwert zurueck.
    function sanitizePickConfig(raw) {
        const fallback = defaultPickConfig();
        const src = (raw && typeof raw === 'object') ? raw : {};
        const older = parsePickDays(src.older);
        const ending = parsePickDays(src.ending);
        return {
            older: older === null ? fallback.older : older,
            ending: ending === null ? fallback.ending : ending
        };
    }

    function loadPickConfig() {
        try {
            const raw = localStorage.getItem(LS_PICK_KEY);
            if (!raw) return defaultPickConfig();
            return sanitizePickConfig(JSON.parse(raw));
        } catch (e) {
            warn('Schnellwahl-Tage nicht lesbar -- nutze Standardwerte', e);
            return defaultPickConfig();
        }
    }

    function savePickConfig(cfg) {
        const clean = sanitizePickConfig(cfg);
        try {
            localStorage.setItem(LS_PICK_KEY, JSON.stringify(clean));
        } catch (e) {
            warn('Schnellwahl-Tage konnten nicht gespeichert werden', e);
        }
        return clean;
    }

    // Pause vor der naechsten Anzeige, gleichverteilt in [min, max]. Aufloesung
    // ist die Millisekunde, nicht die Minute: gerundete Minutenwerte waeren
    // ueber einen Batch hinweg ein auffallend regelmaessiges Muster.
    function randomDelayMs(cfg) {
        const c = sanitizeDelayConfig(cfg);
        if (c.min === 0 && c.max === 0) return 0;
        const minMs = c.min * 60 * 1000;
        const maxMs = c.max * 60 * 1000;
        return Math.round(minMs + Math.random() * (maxMs - minMs));
    }

    // Geschaetzte Batch-Laufzeit als Spanne. Die Pausen liegen ZWISCHEN den
    // Anzeigen -- nach der letzten wird nicht mehr gewartet.
    function estimateRuntimeRange(count, cfg) {
        const c = sanitizeDelayConfig(cfg);
        const gaps = Math.max(0, count - 1);
        return { minMinutes: gaps * c.min, maxMinutes: gaps * c.max };
    }

    function formatRuntimeRange(range) {
        return (range.minMinutes === range.maxMinutes)
            ? 'ca. ' + range.minMinutes + ' Minuten'
            : 'ca. ' + range.minMinutes + '-' + range.maxMinutes + ' Minuten';
    }

    // Ein Minutenfeld des Pausen-Formulars. Haengt an keinem Zustand von
    // renderConfirm, nur an den Argumenten und den beiden Limit-Konstanten --
    // deshalb hier auf Modulebene statt eingebettet in eine 490-Zeilen-Funktion.
    function makeMinuteField(labelText, value, name) {
        const wrap = document.createElement('label');
        wrap.style.cssText = 'display:flex;gap:5px;align-items:center;font-size:12px;color:#333;';
        wrap.appendChild(document.createTextNode(labelText));
        const input = document.createElement('input');
        input.type = 'number';
        input.min = String(DELAY_LIMIT_MIN_MINUTES);
        input.max = String(DELAY_LIMIT_MAX_MINUTES);
        input.step = '1';
        input.value = String(value);
        // Als Attribut im DOM, damit die Felder im Browser und im Test
        // eindeutig adressierbar sind.
        input.dataset.kaDelay = name;
        input.style.cssText = 'width:64px;padding:3px 6px;border:1px solid #ccc;border-radius:4px;font-size:12px;';
        wrap.appendChild(input);
        wrap.appendChild(document.createTextNode('min'));
        return { wrap: wrap, input: input };
    }

    // Ist eine Zeile wirklich sichtbar? Geprueft wird nicht das Modell, sondern
    // das DOM: hidden-Attribut, Inline-Style und die berechnete Darstellung.
    // getComputedStyle steht bewusst in try/catch -- faellt es aus, entscheiden
    // die beiden ersten Kriterien. Haengt an keinem Zustand von renderConfirm.
    function isVisible(el) {
        if (el.hidden) return false;
        if (el.style && el.style.display === 'none') return false;
        try {
            const view = el.ownerDocument && el.ownerDocument.defaultView;
            const cs = view && view.getComputedStyle ? view.getComputedStyle(el) : null;
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        } catch (e) { /* ohne Layout-Engine bleibt es bei den Attributen */ }
        return true;
    }

    // === ABSCHNITTE DES AUSWAHL-OVERLAYS ===
    // Herausgezogen sind genau die Abschnitte, die keinen Zustand von
    // renderConfirm brauchen -- sie bekommen ihre Daten als Argument und geben
    // ein Element zurueck. Die Reihenfolge des Anhaengens bleibt beim Aufrufer,
    // weil die DOM-Tests sie ueber Indizes abnehmen.
    //
    // Nicht herausgezogen ist der verzahnte Kern: Auswahl-Set, Merk-Filter,
    // Sichtbarkeit, Pausen-Formular, Sicherheitsnetz und Zusammenfassung greifen
    // gegenseitig auf denselben Zustand zu. Sie zu trennen hiesse, diesen
    // Zustand als Objekt durchzureichen -- eine Entwurfsentscheidung mit eigenem
    // Anlass, keine Extraktion.

    function buildConfirmHeader() {
        const header = document.createElement('div');
        header.style.cssText = 'padding:12px 14px;border-bottom:1px solid #eee;font-weight:600;display:flex;justify-content:space-between;align-items:center;';
        const title = document.createElement('span');
        title.textContent = 'Batch Smart Neu-Einstellen';
        header.appendChild(title);
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '\u2715';
        closeBtn.style.cssText = 'background:none;border:none;cursor:pointer;font-size:16px;color:#888;';
        closeBtn.onclick = closeOverlay;
        header.appendChild(closeBtn);
        return header;
    }

    // Herkunft der Liste offenlegen. Wer eine Anzeige in einem anderen Tab
    // geaendert hat, soll sehen, dass hier ein zwischengespeicherter Stand
    // steht -- und ihn mit einem Klick auffrischen koennen.
    function buildSourceLine(meta) {
        if (!meta || !meta.onReload) return null;
        const line3 = document.createElement('div');
        line3.style.cssText = 'color:#999;margin-top:4px;font-size:11px;display:flex;gap:6px;align-items:center;flex-wrap:wrap;';
        const label = document.createElement('span');
        if (meta.fromCache) {
            label.textContent = 'Liste zwischengespeichert (' + (meta.ageSeconds || 0) + 's alt).';
        } else {
            label.textContent = meta.source === 'json'
                ? 'Liste frisch geladen.'
                : 'Liste aus der Seitenansicht – nur die sichtbare Seite.';
        }
        const reload = document.createElement('button');
        reload.type = 'button';
        reload.textContent = 'Neu laden';
        reload.style.cssText = 'background:none;border:none;padding:0;color:#007bff;cursor:pointer;font-size:11px;text-decoration:underline;';
        reload.onclick = function () {
            reload.disabled = true;
            reload.textContent = 'Lädt \u2026';
            meta.onReload();
        };
        line3.appendChild(label);
        line3.appendChild(reload);
        return line3;
    }

    // Eine Zeile der Liste. Der onchange-Handler der Checkbox bleibt beim
    // Aufrufer: er haengt am Auswahl-Set und an der Zusammenfassung.
    function buildAdRow(m) {
        const li = document.createElement('li');
        li.style.cssText = 'margin:4px 0;line-height:1.3;';

        const label = document.createElement('label');
        label.style.cssText = 'display:flex;gap:8px;align-items:flex-start;cursor:pointer;';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = false;
        cb.style.cssText = 'margin-top:2px;flex:none;cursor:pointer;';

        // Zweiter, unsichtbarer Haken. Wird NIE vom Nutzer gesetzt, sondern
        // ausschliesslich vom Merk-Filter. Verarbeitet wird nur, was beide
        // Haken hat. Er steht bewusst als echtes Element im DOM und traegt
        // data-ka-gate="fav": so laesst sich die Absicherung im Browser
        // nachpruefen, statt dass man ihr glauben muss.
        const gate = document.createElement('input');
        gate.type = 'checkbox';
        gate.dataset.kaGate = 'fav';
        gate.dataset.adid = m.adId;
        gate.checked = true;
        gate.hidden = true;
        gate.tabIndex = -1;
        gate.setAttribute('aria-hidden', 'true');
        gate.style.cssText = 'display:none;';

        // Farbpunkt nach Alter -- traegt die Information doppelt (Farbe und
        // Text daneben), damit sie nicht allein an der Farbe haengt.
        const age = typeof m.ageDays === 'number' ? m.ageDays : ageFromDaysLeft(m.daysLeft);
        const band = ageBand(age);
        const dot = document.createElement('span');
        dot.className = 'ka-age-dot';
        dot.dataset.band = band.key;
        dot.title = 'Alter ' + band.label;
        dot.style.cssText = 'width:10px;height:10px;border-radius:50%;flex:none;margin-top:5px;background:' + band.color + ';';

        const texts = document.createElement('div');
        const t = document.createElement('div');
        t.style.cssText = 'font-weight:500;';
        t.textContent = m.title;
        const metaLine = document.createElement('div');
        metaLine.style.cssText = 'color:#666;font-size:12px;';
        let metaText = 'ID ' + m.adId + ' \u00B7 ' + age + ' Tage alt';
        // Aus der JSON-Quelle ist das Alter exakt, aus dem DOM geschaetzt.
        // Der Unterschied gehoert an die Anzeige, nicht nur in die Fussnote.
        if (m.ageExact !== true) metaText += ' (gesch\u00E4tzt)';
        if (m.endText) {
            metaText += ' \u00B7 endet ' + m.endText;
            if (typeof m.daysLeft === 'number') metaText += ' (' + m.daysLeft + ' Tage)';
        }
        if (typeof m.viewCount === 'number') {
            metaText += ' \u00B7 ' + m.viewCount + ' Aufrufe';
        }
        // Merk-Status im Klartext, damit nachvollziehbar bleibt, warum der
        // Zusatzfilter eine Anzeige aussortiert hat.
        if (typeof m.favCount === 'number') {
            metaText += ' \u00B7 ' + (m.favCount === 0
                ? 'nicht gemerkt'
                : m.favCount + '\u00D7 gemerkt');
        }
        metaLine.textContent = metaText;
        texts.appendChild(t);
        texts.appendChild(metaLine);

        label.appendChild(cb);
        label.appendChild(dot);
        label.appendChild(texts);
        li.appendChild(label);
        li.appendChild(gate);

        return { li: li, cb: cb, gate: gate };
    }

    // Legende: erklaert die Farbpunkte und macht transparent, dass das Alter
    // aus der Restlaufzeit abgeleitet ist (die Karte nennt kein Erstelldatum).
    function buildAgeLegend() {
        const legend = document.createElement('div');
        legend.style.cssText = 'padding:0 14px 8px;display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:#666;';
        AGE_BANDS.forEach(function (band) {
            const item = document.createElement('span');
            item.style.cssText = 'display:flex;gap:4px;align-items:center;';
            const dot = document.createElement('span');
            dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:' + band.color + ';';
            item.appendChild(dot);
            item.appendChild(document.createTextNode(band.label));
            legend.appendChild(item);
        });
        return legend;
    }

    // Die Fussnote gilt nur fuer geschaetzte Alter. Kommt die Liste aus der
    // JSON-Quelle, steht dort das echte Erstelldatum -- dann waere der
    // Hinweis schlicht falsch.
    function buildEstimateHint(matches) {
        if (!matches.some(function (m) { return m.ageExact !== true; })) return null;
        const hint = document.createElement('div');
        hint.style.cssText = 'padding:0 14px 8px;font-size:11px;color:#999;';
        hint.textContent = 'Alter geschätzt aus der Restlaufzeit (' + AD_RUNTIME_DAYS +
            ' Tage Regellaufzeit) – bei verlängerten Anzeigen ungenau.';
        return hint;
    }

    function buildSkippedNote(skipped) {
        if (!skipped.length) return null;
        const sk = document.createElement('div');
        sk.style.cssText = 'padding:8px 14px;color:#888;font-size:12px;border-top:1px solid #eee;';
        sk.textContent = skipped.length + ' Karte(n) ohne Datum übersprungen.';
        return sk;
    }

    async function renderConfirm(matches, skipped, onStart, meta) {
        const overlay = ensureOverlay();

        overlay.innerHTML = '';

        overlay.appendChild(buildConfirmHeader());

        const summary = document.createElement('div');
        summary.style.cssText = 'padding:10px 14px;border-bottom:1px solid #eee;';
        if (matches.length === 0) {
            summary.textContent = 'Keine Anzeigen mit lesbarem Enddatum gefunden.';
            overlay.appendChild(summary);
            // Trotzdem Recovery-Section anzeigen, falls Snapshots da sind
            await appendRecoveryIfPresent(overlay);
            return;
        }
        // Auswahl startet LEER. Gelistet sind alle Anzeigen, auch frische --
        // deshalb waere "alles vorangehakt" ein scharfes Messer: ein Klick auf
        // Start wuerde jede Anzeige loeschen und neu anlegen. Die Schnellwahl
        // unter der Liste nimmt die Klickarbeit fuer die ueblichen Faelle ab.
        const selected = new Set();
        const entries = [];

        const line1 = document.createElement('div');
        summary.appendChild(line1);
        const line2 = document.createElement('div');
        line2.style.cssText = 'color:#666;margin-top:4px;';
        summary.appendChild(line2);

        const sourceLine = buildSourceLine(meta);
        if (sourceLine) summary.appendChild(sourceLine);

        overlay.appendChild(summary);

        const list = document.createElement('ul');
        list.style.cssText = 'margin:0;padding:8px 14px;max-height:240px;overflow-y:auto;list-style:none;';
        matches.forEach(function (m) {
            const row = buildAdRow(m);
            const cb = row.cb;
            cb.onchange = function () {
                if (cb.checked) selected.add(m.adId);
                else selected.delete(m.adId);
                updateSummary();
            };
            entries.push({ match: m, cb: cb, gate: row.gate, li: row.li, hiddenSelected: false });
            list.appendChild(row.li);
        });
        overlay.appendChild(list);

        // Zusatzfilter statt fuenftem Schnellwahl-Button: nur so laesst sich
        // "aelter als 7 Tage" UND "nicht gemerkt" kombinieren.
        let onlyUnfavored = false;

        // Anzeigen ohne lesbaren Zaehler (favCount === null) werden bei aktivem
        // Filter mit ausgeblendet. Lieber eine Anzeige zu wenig neu einstellen
        // als eine gemerkte zu loeschen, deren Interessent auf die
        // Preisanpassung wartet.
        function passesFavFilter(m) {
            return !onlyUnfavored || m.favCount === 0;
        }

        // Setzt den zweiten Haken. Einzige Quelle sind der Merk-Zaehler der
        // Anzeige und der Zustand des Filters -- nie die Auswahl des Nutzers.
        function applyFavGates() {
            entries.forEach(function (e) {
                e.gate.checked = passesFavFilter(e.match);
            });
        }

        // Der Filter blendet aus, statt nur abzuwaehlen: eine ausgeblendete
        // Anzeige kann nicht angehakt sein, und was beim Ausblenden angehakt
        // war, kommt beim Einblenden zurueck. Damit ist der Haken in beide
        // Richtungen umkehrbar.
        function applyVisibility() {
            entries.forEach(function (e) {
                const hide = !passesFavFilter(e.match);
                e.li.hidden = hide;
                e.li.style.display = hide ? 'none' : '';
            });
        }

        // Schnellwahl: setzt die Auswahl auf alles, was das Praedikat erfuellt
        // und den Zusatzfilter passiert. Checkboxen werden programmatisch
        // gesetzt (feuert kein onchange), deshalb wird `selected` mitgefuehrt.
        function matchAge(m) {
            return typeof m.ageDays === 'number' ? m.ageDays : ageFromDaysLeft(m.daysLeft);
        }

        function applySelection(predicate) {
            selected.clear();
            entries.forEach(function (e) {
                const hit = predicate(e.match, matchAge(e.match)) && passesFavFilter(e.match);
                e.cb.checked = hit;
                if (hit) selected.add(e.match.adId);
            });
            updateSummary();
        }

        const bulk = document.createElement('div');
        bulk.style.cssText = 'padding:0 14px 8px;display:flex;gap:12px;font-size:12px;flex-wrap:wrap;';
        const linkStyle = 'background:none;border:none;padding:0;color:#007bff;cursor:pointer;font-size:12px;text-decoration:underline;';
        [
            ['Alle', function () { return true; }],
            ['Keine', function () { return false; }]
        ].forEach(function (pair) {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = pair[0];
            b.style.cssText = linkStyle;
            b.onclick = function () { applySelection(pair[1]); };
            bulk.appendChild(b);
        });

        // Nur mit der JSON-Quelle: die Kartenansicht kennt das Feld nicht, ein
        // Link ohne Treffer waere dort irrefuehrend.
        const extendKnown = matches.some(function (m) { return typeof m.extendable === 'boolean'; });
        if (extendKnown) {
            const extendCount = matches.filter(function (m) { return m.extendable === true; }).length;
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.kaPick = 'extendable';
            b.textContent = 'verlängerbar (' + extendCount + ')';
            b.title = 'Wählt die Anzeigen, die sich jetzt kostenlos verlängern lassen ' +
                '(innerhalb von 8 Tagen vor Ablauf). Kostenpflichtige Verlängerungen bleiben außen vor.';
            b.style.cssText = linkStyle;
            b.onclick = function () { applySelection(function (m) { return m.extendable === true; }); };
            bulk.appendChild(b);
        }

        // Nur anbieten, wenn ueberhaupt ein Zaehler gelesen werden konnte --
        // eine Checkbox, die nach einem Markup-Umbau nichts mehr auswaehlt,
        // waere schlimmer als keine.
        if (matches.some(function (m) { return typeof m.favCount === 'number'; })) {
            const favLabel = document.createElement('label');
            favLabel.style.cssText = 'display:flex;gap:5px;align-items:center;cursor:pointer;' +
                'margin-left:auto;color:#333;';
            favLabel.title = 'Blendet gemerkte Anzeigen aus der Liste aus. Wirkt ' +
                'zusammen mit der Schnellwahl. Anzeigen ohne lesbaren Z\u00E4hler ' +
                'werden mit ausgeblendet; beim Einblenden kommt die vorherige ' +
                'Auswahl zur\u00FCck.';
            const favToggle = document.createElement('input');
            favToggle.type = 'checkbox';
            favToggle.style.cssText = 'cursor:pointer;margin:0;';
            favToggle.onchange = function () {
                onlyUnfavored = favToggle.checked;
                entries.forEach(function (e) {
                    if (onlyUnfavored) {
                        if (passesFavFilter(e.match)) return;
                        // Auswahlstand merken, damit das Einblenden ihn
                        // wiederherstellen kann.
                        e.hiddenSelected = selected.has(e.match.adId);
                        selected.delete(e.match.adId);
                        e.cb.checked = false;
                    } else if (e.hiddenSelected) {
                        selected.add(e.match.adId);
                        e.cb.checked = true;
                        e.hiddenSelected = false;
                    }
                });
                applyFavGates();
                applyVisibility();
                updateSummary();
            };
            favLabel.appendChild(favToggle);
            favLabel.appendChild(document.createTextNode('nur nicht gemerkte'));
            bulk.appendChild(favLabel);
        }

        overlay.appendChild(bulk);

        // === SCHNELLWAHL NACH TAGEN ===
        // Zwei Zeilen mit frei waehlbarem Wert. Wie "Alle"/"Keine" ersetzt
        // jede die Auswahl; der Merk-Filter wirkt zusaetzlich.
        let pickCfg = loadPickConfig();

        function makePickRow(name, before, after, value, predicateFor) {
            const row = document.createElement('div');
            row.style.cssText = 'padding:0 14px 6px;display:flex;gap:6px;align-items:center;' +
                'font-size:12px;color:#333;flex-wrap:wrap;';
            row.appendChild(document.createTextNode(before));
            const input = document.createElement('input');
            input.type = 'number';
            input.min = '0';
            input.max = String(PICK_LIMIT_MAX_DAYS);
            input.step = '1';
            input.value = String(value);
            input.dataset.kaPick = name;
            input.style.cssText = 'width:56px;padding:2px 6px;border:1px solid #ccc;border-radius:4px;font-size:12px;';
            row.appendChild(input);
            row.appendChild(document.createTextNode(after));
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = 'auswählen';
            b.dataset.kaPick = name;
            b.style.cssText = linkStyle + 'margin-left:4px;';
            row.appendChild(b);

            // Ungueltiger Wert: Feld rot, Button gesperrt, nichts gespeichert.
            // Der letzte gute Wert bleibt im Storage.
            function refresh() {
                const days = parsePickDays(input.value);
                input.style.borderColor = days === null ? '#e74c3c' : '#ccc';
                b.disabled = days === null;
                b.style.color = days === null ? '#999' : '#007bff';
                b.style.cursor = days === null ? 'default' : 'pointer';
                return days;
            }
            input.oninput = function () {
                const days = refresh();
                if (days === null) return;
                pickCfg[name] = days;
                pickCfg = savePickConfig(pickCfg);
            };
            b.onclick = function () {
                const days = refresh();
                if (days === null) return;
                applySelection(predicateFor(days));
            };
            refresh();
            return row;
        }

        // "aelter als 7" nimmt Anzeigen ab 7 Tagen, passend zu den Farbbaendern.
        overlay.appendChild(makePickRow('older', 'älter als', 'Tage', pickCfg.older,
            function (days) { return function (m, age) { return age >= days; }; }));
        // Abgelaufene (Restlaufzeit 0 oder negativ) gehoeren dazu. Ohne
        // bekanntes Enddatum wird nichts gewaehlt.
        overlay.appendChild(makePickRow('ending', 'noch max.', 'Tage bis Ablauf', pickCfg.ending,
            function (days) {
                return function (m) { return typeof m.daysLeft === 'number' && m.daysLeft <= days; };
            }));

        // Hinweis gegen zu haeufiges Neu-Einstellen. Grau als Empfehlung, rot,
        // sobald die Auswahl Anzeigen unter RECOMMENDED_MIN_AGE_DAYS enthaelt.
        // Verboten wird nichts -- wie bei der Pause entscheidet der Nutzer.
        const pickNote = document.createElement('div');
        pickNote.dataset.kaPickNote = 'true';
        pickNote.style.cssText = 'padding:0 14px 8px;font-size:11px;line-height:1.4;';
        overlay.appendChild(pickNote);

        function updatePickNote(chosen) {
            const young = chosen.filter(function (m) { return matchAge(m) < RECOMMENDED_MIN_AGE_DAYS; }).length;
            if (young > 0) {
                pickNote.dataset.kaLevel = 'warn';
                pickNote.style.color = '#e74c3c';
                pickNote.style.fontWeight = '600';
                pickNote.textContent = 'Achtung: ' + young + ' ausgewählte Anzeige(n) sind jünger als ' +
                    RECOMMENDED_MIN_AGE_DAYS + ' Tage. Wer Anzeigen zu schnell hintereinander ' +
                    'neu einstellt, fällt Kleinanzeigen eher auf – das kann zur Sperrung des ' +
                    'Accounts führen.';
                return;
            }
            pickNote.dataset.kaLevel = 'info';
            pickNote.style.color = '#666';
            pickNote.style.fontWeight = 'normal';
            pickNote.textContent = 'Empfehlung: Anzeigen mindestens ' + RECOMMENDED_MIN_AGE_DAYS +
                ' bis 14 Tage stehen lassen, bevor sie neu eingestellt werden. Zu häufiges ' +
                'Neu-Einstellen fällt Kleinanzeigen auf und kann zur Sperrung des Accounts führen.';
        }

        overlay.appendChild(buildAgeLegend());

        const estimateHint = buildEstimateHint(matches);
        if (estimateHint) overlay.appendChild(estimateHint);

        const skippedNote = buildSkippedNote(skipped);
        if (skippedNote) overlay.appendChild(skippedNote);

        // === PAUSE ZWISCHEN ZWEI ANZEIGEN ===
        // Gespeicherter Stand gewinnt. Die Standardwerte greifen nur, wenn
        // nichts Brauchbares im Storage liegt.
        let delayCfg = loadDelayConfig();
        let delayState = { ok: true, min: delayCfg.min, max: delayCfg.max };

        const delaySec = document.createElement('div');
        delaySec.style.cssText = 'padding:10px 14px;border-top:1px solid #eee;';
        const delayTitle = document.createElement('div');
        delayTitle.style.cssText = 'font-weight:600;margin-bottom:6px;';
        delayTitle.textContent = 'Pause zwischen zwei Anzeigen';
        delaySec.appendChild(delayTitle);

        const delayRow = document.createElement('div');
        delayRow.style.cssText = 'display:flex;gap:14px;align-items:center;flex-wrap:wrap;';

        const minField = makeMinuteField('von', delayCfg.min, 'min');
        const maxField = makeMinuteField('bis', delayCfg.max, 'max');
        delayRow.appendChild(minField.wrap);
        delayRow.appendChild(maxField.wrap);
        delaySec.appendChild(delayRow);

        // Eine Zeile, drei Zustaende: grauer Normaltext, rote Bann-Warnung bei
        // 0/0, roter Fehlertext bei unbrauchbarer Eingabe.
        const delayNote = document.createElement('div');
        delayNote.dataset.kaDelayNote = 'true';
        delayNote.style.cssText = 'margin-top:6px;font-size:11px;line-height:1.4;';
        delaySec.appendChild(delayNote);

        function updateDelayNote() {
            if (!delayState.ok) {
                delayNote.dataset.kaLevel = 'error';
                delayNote.style.color = '#e74c3c';
                delayNote.style.fontWeight = '600';
                delayNote.textContent = (delayState.reason === 'order')
                    ? 'Der erste Wert muss kleiner oder gleich dem zweiten sein.'
                    : 'Bitte ganze Minuten von ' + DELAY_LIMIT_MIN_MINUTES + ' bis ' +
                      DELAY_LIMIT_MAX_MINUTES + ' in beide Felder eintragen.';
                return;
            }
            if (delayState.min === 0 && delayState.max === 0) {
                delayNote.dataset.kaLevel = 'warn';
                delayNote.style.color = '#e74c3c';
                delayNote.style.fontWeight = '600';
                delayNote.textContent = 'Achtung: Mit 0 und 0 entfällt die Pause komplett – alle ' +
                    'Anzeigen werden unmittelbar nacheinander verarbeitet. Das ist für ' +
                    'Kleinanzeigen als automatisiertes Verhalten erkennbar und kann zur ' +
                    'Sperrung deines Accounts führen.';
                return;
            }
            delayNote.dataset.kaLevel = 'info';
            delayNote.style.color = '#666';
            delayNote.style.fontWeight = 'normal';
            delayNote.textContent = 'Vor jeder weiteren Anzeige wird eine zufällige Pause aus ' +
                'diesem Bereich gewartet, damit die Abstände nicht gleichmäßig aussehen. Die ' +
                'Werte werden lokal gespeichert. 0 und 0 schaltet die Pause ganz ab – nicht ' +
                'empfohlen, siehe Warnung.';
        }

        const onDelayInput = function () {
            delayState = validateDelayInput(minField.input.value, maxField.input.value);
            // Gespeichert wird nur ein gueltiger Stand. Bei Unsinn im Feld
            // bleibt der letzte gute Wert erhalten.
            if (delayState.ok) delayCfg = saveDelayConfig({ min: delayState.min, max: delayState.max });
            updateDelayNote();
            updateSummary();
        };
        minField.input.oninput = onDelayInput;
        maxField.input.oninput = onDelayInput;

        overlay.appendChild(delaySec);

        // === SICHERHEITSNETZ ===
        // Was tatsaechlich verarbeitet wird. Eine Anzeige muss FUENF Bedingungen
        // gleichzeitig erfuellen:
        //   1. im Auswahl-Set (Modell)
        //   2. sichtbarer Haken angehakt (was der Nutzer geklickt hat)
        //   3. zweiter, unsichtbarer Haken gesetzt (was der Filter erlaubt hat)
        //   4. dieselbe Erlaubnis JETZT neu abgeleitet, direkt aus favCount
        //   5. Zeile sichtbar in der Liste
        // 3 und 4 sind absichtlich zwei verschiedene Dinge: 3 ist gespeicherter
        // Zustand, 4 ist die aktuelle Ableitung aus den Rohdaten.
        // Nur wenn beide zum selben Ergebnis kommen, laeuft die Anzeige. Damit
        // schuetzt die Pruefung auch gegen einen Fehler in ihrer eigenen
        // Buchfuehrung -- ein einzelnes falsches Bit reicht nicht mehr aus.
        function confirmedSelection() {
            return entries
                .filter(function (e) {
                    return selected.has(e.match.adId) &&
                        e.cb.checked &&
                        e.gate.checked &&
                        passesFavFilter(e.match) &&
                        isVisible(e.li);
                })
                .map(function (e) { return e.match; });
        }

        // Recovery-Section vor dem Action-Footer
        await appendRecoveryIfPresent(overlay);

        let textSec = null;
        if (meta && typeof meta.onText === 'function') {
            textSec = buildTextSection(confirmedSelection, meta.onText);
            overlay.appendChild(textSec.el);
        }

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const cancel = makeButton('Abbrechen', false);
        cancel.onclick = closeOverlay;
        const start = makeButton('Start', true);
        start.onclick = function () {
            const chosen = confirmedSelection();
            if (chosen.length !== selected.size) {
                // Sollte nie vorkommen. Wenn doch, ist es ein Fehler im Filter --
                // die Differenz wird verworfen, nicht verarbeitet.
                warn('Auswahl und Anzeige liefen auseinander \u2013 verarbeitet werden nur die ' +
                    chosen.length + ' sichtbar angehakten von ' + selected.size + ' im Auswahl-Set.');
            }
            if (!chosen.length) return;
            // Ungueltige Eingabe darf keinen Batch starten -- sonst liefe er mit
            // einer Pause, die der Nutzer so nicht gesetzt hat.
            if (!delayState.ok) return;
            onStart(chosen, { min: delayState.min, max: delayState.max });
        };
        // Sicherung nutzt dieselbe Auswahlpruefung wie Start, haengt aber
        // nicht an der Pause: sie veraendert nichts.
        let backup = null;
        if (meta && typeof meta.onBackup === 'function') {
            backup = makeButton('Auswahl sichern (ZIP)', false);
            backup.title = 'Texte, Felder und Bilder der ausgewählten Anzeigen als ZIP sichern. Es wird nichts verändert.';
            backup.onclick = function () {
                const chosen = confirmedSelection();
                if (!chosen.length) return;
                meta.onBackup(chosen);
            };
        }
        // Verlaengern nimmt aus der Auswahl nur die verlaengerbaren Anzeigen.
        // Die Pause zwischen zwei Anzeigen gilt hier nicht: es entsteht keine
        // neue Anzeige, und die Seite selbst verlaengert per Klick sofort.
        let extendBtn = null;
        function extendableChosen() {
            return confirmedSelection().filter(function (m) { return m.extendable === true; });
        }
        if (extendKnown && meta && typeof meta.onExtend === 'function') {
            extendBtn = makeButton('Auswahl verlängern', false);
            extendBtn.dataset.kaAction = 'extend';
            extendBtn.title = 'Verlängert die ausgewählten Anzeigen kostenlos um die Regellaufzeit. ' +
                'Nicht verlängerbare in der Auswahl werden übersprungen. Es wird nichts gelöscht.';
            extendBtn.onclick = function () {
                const chosen = extendableChosen();
                if (!chosen.length) return;
                const rest = confirmedSelection().length - chosen.length;
                const question = chosen.length + ' Anzeige(n) kostenlos verlängern?' +
                    (rest > 0 ? '\n' + rest + ' ausgewählte Anzeige(n) sind nicht verlängerbar und werden übersprungen.' : '');
                if (!window.confirm(question)) return;
                meta.onExtend(chosen);
            };
        }
        actions.appendChild(cancel);
        if (backup) actions.appendChild(backup);
        if (extendBtn) actions.appendChild(extendBtn);
        actions.appendChild(start);
        overlay.appendChild(actions);

        // Haelt Zusammenfassung und Start-Button im Einklang mit der Auswahl.
        function updateSummary() {
            // Bewusst dieselbe Quelle wie der Start-Button: die genannte Zahl
            // ist damit exakt die Zahl der Anzeigen, die verarbeitet werden.
            const chosen = confirmedSelection();
            const count = chosen.length;
            updatePickNote(chosen);
            // Nenner sind die SICHTBAREN Anzeigen -- "3 von 4" waere irritierend,
            // wenn nur drei Zeilen in der Liste stehen.
            const visible = entries.filter(function (e) { return passesFavFilter(e.match); }).length;
            const hidden = entries.length - visible;
            line1.textContent = '';
            const strong = document.createElement('strong');
            strong.textContent = count;
            line1.appendChild(strong);
            line1.appendChild(document.createTextNode(' von ' + visible + ' Anzeige(n) ausgewählt.'));
            // Bei ungueltiger Eingabe wird der letzte gueltige Stand genannt --
            // das ist auch der Stand, mit dem ein Start laufen wuerde, wenn die
            // Felder wieder in Ordnung sind.
            const cfgNow = delayState.ok ? { min: delayState.min, max: delayState.max } : delayCfg;
            let runtimeText;
            if (count === 0) {
                runtimeText = 'Nichts ausgewählt – Schnellwahl unter der Liste nutzen.';
            } else if (cfgNow.min === 0 && cfgNow.max === 0) {
                runtimeText = 'Ohne Pause: die Anzeigen laufen direkt nacheinander.';
            } else {
                runtimeText = 'Geschätzte Laufzeit: ' +
                    formatRuntimeRange(estimateRuntimeRange(count, cfgNow)) +
                    ' (Pause ' + cfgNow.min + '-' + cfgNow.max + ' min zwischen zwei Anzeigen).';
            }
            line2.textContent = runtimeText +
                (hidden > 0 ? ' ' + hidden + ' Anzeige(n) ausgeblendet (gemerkt oder ohne Zähler).' : '');
            const blocked = (count === 0) || !delayState.ok;
            start.disabled = blocked;
            start.style.opacity = blocked ? '0.5' : '1';
            start.style.cursor = blocked ? 'not-allowed' : 'pointer';
            if (backup) {
                // Nur die leere Auswahl sperrt -- eine ungueltige Pause betrifft
                // die Sicherung nicht.
                backup.disabled = count === 0;
                backup.style.opacity = count === 0 ? '0.5' : '1';
                backup.style.cursor = count === 0 ? 'not-allowed' : 'pointer';
            }
            if (textSec) textSec.update(count);
            if (extendBtn) {
                const n = extendableChosen().length;
                extendBtn.textContent = 'Auswahl verlängern (' + n + ')';
                extendBtn.disabled = n === 0;
                extendBtn.style.opacity = n === 0 ? '0.5' : '1';
                extendBtn.style.cursor = n === 0 ? 'not-allowed' : 'pointer';
            }
        }
        updateDelayNote();
        updateSummary();
    }

    // Der Fortschritt wird waehrend der Pause jede Sekunde neu gemeldet. Baute
    // renderProgress das Overlay dabei jedes Mal von Null auf, wurde der
    // Stop-Button bei der Standardpause von 3 bis 6 Minuten rund 200-mal
    // verworfen und neu erzeugt. Ein Klick, der genau in einen solchen Neuaufbau
    // faellt, geht verloren, weil das geklickte Element nicht mehr im Dokument
    // haengt -- und genau dieser Button ist der einzige Weg, den Batch zu
    // stoppen.
    //
    // Deshalb entsteht das Geruest einmal, danach werden nur noch Texte und
    // Zustaende geschrieben. Die Referenzen liegen in progressUi; leert ein
    // anderes Overlay den Container (renderConfirm, renderDone), erkennt der
    // contains-Test das und baut neu.
    let progressUi = null;

    function buildProgressUi(overlay) {
        const root = document.createElement('div');

        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        header.textContent = 'Batch läuft \u2026';
        root.appendChild(header);

        const status = document.createElement('div');
        status.style.cssText = 'padding:10px 14px;line-height:1.4;';

        const main = document.createElement('div');
        const strong = document.createElement('strong');
        main.appendChild(strong);
        main.appendChild(document.createTextNode(' Anzeigen verarbeitet.'));
        status.appendChild(main);

        const cur = document.createElement('div');
        cur.style.cssText = 'color:#666;margin-top:4px;';
        status.appendChild(cur);

        // Beide Hinweiszeilen gehoeren zum Geruest und werden ueber display
        // ein- und ausgeblendet. Es ist immer hoechstens eine sichtbar.
        const note = document.createElement('div');
        note.dataset.kaStopNote = 'true';
        note.style.cssText = 'color:#e74c3c;margin-top:4px;font-weight:600;';
        note.style.display = 'none';
        status.appendChild(note);

        const eta = document.createElement('div');
        eta.style.cssText = 'color:#666;margin-top:4px;';
        eta.style.display = 'none';
        status.appendChild(eta);

        const ok = document.createElement('div');
        ok.style.cssText = 'color:#27ae60;margin-top:6px;';
        status.appendChild(ok);

        const fail = document.createElement('div');
        fail.style.cssText = 'color:#e74c3c;';
        status.appendChild(fail);

        root.appendChild(status);

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const stop = makeButton('Stop', false);
        stop.style.borderColor = '#e74c3c';
        stop.style.color = '#e74c3c';
        stop.style.background = '#fff';
        stop.style.fontWeight = '600';
        actions.appendChild(stop);
        root.appendChild(actions);

        overlay.innerHTML = '';
        overlay.appendChild(root);

        return {
            overlay: overlay, root: root,
            strong: strong, cur: cur, note: note, eta: eta,
            ok: ok, fail: fail, stop: stop
        };
    }

    function renderProgress(state, onStop) {
        const overlay = ensureOverlay();
        if (!progressUi || progressUi.overlay !== overlay || !overlay.contains(progressUi.root)) {
            progressUi = buildProgressUi(overlay);
        }
        const ui = progressUi;

        const idx = state.processed.length + state.failed.length;
        ui.strong.textContent = idx + ' / ' + state.total;
        ui.cur.textContent = 'Aktuell: ' + (state.currentLabel || '\u2013');

        // Ausgeblendete Zeilen werden auch geleert, nicht nur versteckt:
        // textContent des Overlays enthaelt nur sichtbare Hinweise.
        if (state.stopping) {
            ui.note.textContent = 'Stop angefordert – der laufende Vorgang wird noch zu Ende geführt.';
            ui.note.style.display = '';
        } else {
            ui.note.textContent = '';
            ui.note.style.display = 'none';
        }

        if (!state.stopping && state.nextEtaText) {
            ui.eta.textContent = 'Nächste in: ' + state.nextEtaText;
            ui.eta.style.display = '';
        } else {
            ui.eta.textContent = '';
            ui.eta.style.display = 'none';
        }

        ui.ok.textContent = 'OK: ' + state.processed.length;
        ui.fail.textContent = 'Fehler: ' + state.failed.length;

        ui.stop.textContent = state.stopping ? 'Wird beendet \u2026' : 'Stop';
        // Nach dem ersten Klick ist nichts mehr anzufordern: ein zweiter Klick
        // koennte nichts beschleunigen und wuerde nur so aussehen, als haette
        // der erste nicht gewirkt.
        ui.stop.disabled = !!state.stopping;
        ui.stop.style.opacity = state.stopping ? '0.6' : '';
        ui.stop.style.cursor = state.stopping ? 'not-allowed' : '';
        ui.stop.onclick = onStop;
    }

    async function renderDone(state) {
        const overlay = ensureOverlay();
        overlay.innerHTML = '';

        const header = document.createElement('div');
        header.style.cssText = OVERLAY_HEADER_CSS;
        if (state.autoStopped) {
            header.textContent = '\u26A0 Batch automatisch gestoppt';
            header.style.color = '#a06200';
        } else if (state.aborted) {
            header.textContent = 'Batch abgebrochen';
        } else {
            header.textContent = 'Batch abgeschlossen';
        }
        overlay.appendChild(header);

        const body = document.createElement('div');
        body.style.cssText = 'padding:10px 14px;line-height:1.5;';

        if (state.autoStopped) {
            const note = document.createElement('div');
            note.style.cssText = 'background:#fff7e6;border:1px solid #ffd591;padding:8px;border-radius:4px;margin-bottom:8px;color:#a06200;font-size:12px;';
            note.textContent = 'Möglicher Datenverlust erkannt. Prüfe die Recovery-Snapshots unten.';
            body.appendChild(note);
        }

        const okLine = document.createElement('div');
        okLine.appendChild(document.createTextNode('OK: '));
        const okStrong = document.createElement('strong');
        okStrong.textContent = state.processed.length;
        okLine.appendChild(okStrong);
        body.appendChild(okLine);

        const failLine = document.createElement('div');
        failLine.appendChild(document.createTextNode('Fehler: '));
        const failStrong = document.createElement('strong');
        failStrong.textContent = state.failed.length;
        failLine.appendChild(failStrong);
        body.appendChild(failLine);

        // Hinweise sind kein Fehler (die neue Anzeige steht), duerfen aber nicht
        // untergehen: 'delete_failed' heisst, dass das Original noch online ist.
        const warnings = state.warnings || [];
        if (warnings.length > 0) {
            const note = document.createElement('div');
            note.style.cssText = 'background:#fff7e6;border:1px solid #ffd591;padding:8px;border-radius:4px;margin-top:8px;color:#a06200;font-size:12px;';
            const head = document.createElement('div');
            head.style.cssText = 'font-weight:600;margin-bottom:4px;';
            head.textContent = '\u26A0 ' + warnings.length + ' Anzeige(n) mit Hinweis';
            note.appendChild(head);
            const ul = document.createElement('ul');
            ul.style.cssText = 'margin:0 0 0 16px;padding:0;';
            warnings.forEach(function (w) {
                const li = document.createElement('li');
                li.textContent = w.warning === 'delete_failed'
                    ? (w.title || 'ID ' + w.adId) + ': neue Anzeige steht, Original blieb bestehen – bitte manuell löschen (ID ' + w.adId + ')'
                    : (w.title || 'ID ' + w.adId) + ': ' + w.warning;
                ul.appendChild(li);
            });
            note.appendChild(ul);
            body.appendChild(note);
        }

        if (state.failed.length > 0) {
            const ul = document.createElement('ul');
            ul.style.cssText = 'margin:6px 0 0 18px;color:#e74c3c;font-size:12px;';
            state.failed.forEach(function (f) {
                const li = document.createElement('li');
                li.textContent = f.adId + ': ' + (f.error || 'unbekannter Fehler');
                ul.appendChild(li);
            });
            body.appendChild(ul);
        }
        overlay.appendChild(body);

        await appendRecoveryIfPresent(overlay);

        const actions = document.createElement('div');
        actions.style.cssText = OVERLAY_FOOTER_CSS;
        const close = makeButton('Schließen', false);
        close.onclick = closeOverlay;
        actions.appendChild(close);
        overlay.appendChild(actions);
    }

    // === ORCHESTRATOR ===
    let stopRequested = false;

    async function startBatchFlow(options) {
        const result = await collectCandidatesResilient(options);
        log('Kandidaten:', {
            matches: result.matches.length,
            skipped: result.skipped.length,
            quelle: result.source,
            ausCache: !!result.fromCache
        });
        await renderConfirm(result.matches, result.skipped, function (matches, delayCfg) {
            stopRequested = false;
            runBatch(matches, delayCfg);
        }, {
            source: result.source,
            fromCache: !!result.fromCache,
            ageSeconds: result.ageSeconds || 0,
            onReload: function () { startBatchFlow({ force: true }); },
            onBackup: function (matches) { startBackupFlow(matches); },
            onExtend: function (matches) { startExtendFlow(matches); },
            onText: function (matches, snippet) { startTextFlow(matches, snippet); }
        });
    }

    // Pure Klassifikation eines Result-Werts aus localStorage (Vertrag mit dem
    // Worker-Script: dataLoss nur bei save_failed:delete_ok). Gibt null zurueck, wenn der Wert nicht
    // verwertbar ist (leer oder unbekanntes Format), sonst das fertige
    // Ergebnis-Payload fuer finish().
    function classifyResultValue(raw) {
        if (!raw) return null;
        if (raw === 'ok') {
            return { ok: true };
        }
        // 'ok:<hinweis>' = die neue Anzeige steht, aber etwas ist erwaehnenswert.
        // Aktuell nur 'delete_failed': das Original blieb bestehen, es existiert
        // also ein Duplikat. Kein Datenverlust, aber der Nutzer muss es wissen.
        if (raw.indexOf('ok:') === 0) {
            return { ok: true, warning: raw.slice(3) || 'unbekannt' };
        }
        if (raw.indexOf('error:') === 0) {
            const tail = raw.slice(6);
            let code = tail.split(':')[0] || 'unknown';
            let dataLoss = false;
            if (code === 'save_failed') {
                const sub = tail.split(':')[1] || '';
                dataLoss = (sub === 'delete_ok');
            }
            return { ok: false, error: tail, code: code, dataLoss: dataLoss, keepTab: dataLoss };
        }
        return null;
    }

    // spec (optional): { hash, prefix } fuer andere Auftraege als
    // #smartRepublish, z. B. den Textbaustein (#kaText=<id>, ka-text-result-).
    function processOne(item, spec) {
        return new Promise(function (resolve) {
            const adId = item.adId;
            const lsKey = ((spec && spec.prefix) || LS_RESULT_PREFIX) + adId;
            // Einmal gebildet statt zweimal -- der Hash steuert laut PROTOCOL.md
            // das Verhalten des Workers und muss in beiden Zweigen derselbe sein.
            const url = 'https://www.kleinanzeigen.de/p-anzeige-bearbeiten.html?adId=' + adId + ((spec && spec.hash) || '#smartRepublish');
            try { localStorage.removeItem(lsKey); } catch (e) {}

            log('Öffne Tab für adId ' + adId);
            // GM_openInTab gibt ein Handle mit close()/closed/onclose zurueck,
            // das auch nach Navigation des Tabs weiter funktioniert.
            // Fallback auf window.open, falls @grant aus irgendeinem Grund fehlt.
            let tabHandle = null;
            try {
                if (typeof GM_openInTab === 'function') {
                    tabHandle = GM_openInTab(
                        url,
                        { active: true, insert: true, setParent: true }
                    );
                }
            } catch (e) {
                warn('GM_openInTab fehlgeschlagen, fallback auf window.open', e);
            }
            if (!tabHandle) {
                const w = window.open(
                    url,
                    '_blank'
                );
                if (!w) {
                    resolve({ ok: false, error: 'Popup blockiert', code: 'popup_blocked' });
                    return;
                }
                // Pseudo-Handle, das nicht zuverlaessig schliesst -- aber das ist
                // der Fallback, kein Default.
                tabHandle = { close: function () { try { w.close(); } catch (e) {} }, get closed() { return w.closed; } };
            }

            let done = false;
            const cleanup = function (closeTab) {
                window.removeEventListener('storage', onStorage);
                clearTimeout(timeoutId);
                clearInterval(pollId);
                if (closeTab) {
                    try { tabHandle.close(); } catch (e) {}
                }
                try { localStorage.removeItem(lsKey); } catch (e) {}
            };

            const finish = function (payload) {
                if (done) return;
                done = true;
                cleanup(payload.keepTab !== true);
                resolve(payload);
            };

            const handleValue = function (raw) {
                const payload = classifyResultValue(raw);
                if (!payload) return false;
                finish(payload);
                return true;
            };

            const onStorage = function (e) {
                if (e.key !== lsKey) return;
                handleValue(e.newValue);
            };
            window.addEventListener('storage', onStorage);

            const pollId = setInterval(function () {
                try {
                    const v = localStorage.getItem(lsKey);
                    if (v) handleValue(v);
                } catch (err) {}
            }, 1000);

            const timeoutId = setTimeout(function () {
                finish({ ok: false, error: 'Timeout: kein Result vom Worker-Tab', code: 'timeout', dataLoss: false, keepTab: false, outcomeUnknown: true });
            }, RESULT_WAIT_TIMEOUT_MS);
        });
    }

    // Wartet `ms` Millisekunden und meldet die Restzeit im Sekundentakt.
    //
    // `shouldAbort` wird bei JEDEM Tick geprueft, nicht nur am Ende. Ohne diese
    // Pruefung wirkt ein Stop erst nach der Pause: bei der Standardeinstellung
    // von 3-6 Minuten liefe der Ticker nach dem Klick noch minutenlang sichtbar
    // weiter. Der Nutzer haelt das fuer kaputt und schliesst den Tab -- unter
    // Umstaenden mitten im naechsten Vorgang, wo genau das teuer ist.
    //
    // Rueckgabe: true = ausgewartet, false = abgebrochen. Der Aufrufer muss den
    // Unterschied kennen, weil nach einem Abbruch keine weitere Anzeige folgt.
    function waitMs(ms, onTick, shouldAbort) {
        return new Promise(function (resolve) {
            const start = Date.now();
            const step = function () {
                // Abbruch VOR der Restzeit-Meldung: ein abgebrochener Lauf soll
                // keine neue ETA mehr in die Oberflaeche schreiben.
                if (shouldAbort && shouldAbort()) {
                    clearInterval(tickId);
                    resolve(false);
                    return;
                }
                const remaining = Math.max(0, ms - (Date.now() - start));
                if (onTick) onTick(remaining);
                if (remaining <= 0) {
                    clearInterval(tickId);
                    resolve(true);
                }
            };
            const tickId = setInterval(step, 1000);
            // Einmal sofort: sonst bleibt die Restzeit die erste Sekunde leer,
            // und ein Stop in genau dieser Sekunde wuerde erst danach bemerkt.
            step();
        });
    }

    function formatRemaining(ms) {
        const sec = Math.round(ms / 1000);
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return m + ':' + (s < 10 ? '0' : '') + s;
    }

    async function runBatch(matches, delayCfg) {
        // Fehlt die Config (Altaufruf, Fehler im UI), gilt der Default -- nie
        // versehentlich "keine Pause".
        const delay = sanitizeDelayConfig(delayCfg);
        log('Pause zwischen zwei Anzeigen: ' + delay.min + '-' + delay.max + ' min');

        const state = {
            queue: matches.slice(),
            // Feste Gesamtzahl fuer die Anzeige. Aus queue.length laesst sie
            // sich nicht ableiten: die laufende Anzeige ist per shift() schon
            // aus der Queue heraus, steht aber noch in keiner Ergebnisliste.
            total: matches.length,
            processed: [],
            failed: [],
            warnings: [],
            currentLabel: '',
            nextEtaText: '',
            aborted: false,
            autoStopped: false,
            stopping: false
        };

        const onStop = function () {
            stopRequested = true;
            state.aborted = true;
            // Sofort neu zeichnen, damit der Klick sichtbar ankommt. Ein
            // laufender Vorgang wird NICHT abgebrochen -- der Worker-Tab
            // arbeitet zu Ende, sonst bliebe eine halb angelegte Anzeige
            // zurueck. Der Hinweis sagt genau das, statt Sofort-Stop zu
            // versprechen.
            state.stopping = true;
            log('Stop angefordert');
            renderProgress(state, onStop);
        };

        renderProgress(state, onStop);

        while (state.queue.length > 0) {
            if (stopRequested) break;
            const item = state.queue.shift();
            state.currentLabel = item.title + ' (ID ' + item.adId + ')';
            state.nextEtaText = '';
            renderProgress(state, onStop);

            const res = await processOne(item);
            if (res.ok) {
                state.processed.push({ adId: item.adId, warning: res.warning || null });
                if (res.warning) {
                    state.warnings.push({ adId: item.adId, title: item.title, warning: res.warning });
                    warn('OK mit Hinweis adId ' + item.adId + ': ' + res.warning);
                } else {
                    log('OK adId ' + item.adId);
                }
                // Snapshot kann gelöscht werden -- kein Datenverlust
                try { await deleteSnapshot(item.adId); } catch (e) { warn('Snapshot-Loeschung fehlgeschlagen', e); }
            } else {
                state.failed.push({ adId: item.adId, error: res.error });
                warn('Fehler adId ' + item.adId, res.error);
                if (res.dataLoss) {
                    // P3: Auto-Stop bei Datenverlust
                    state.autoStopped = true;
                    log('Datenverlust erkannt -- Batch wird gestoppt. Snapshot bleibt erhalten.');
                    break;
                }
                if (res.outcomeUnknown) {
                    // BUG-003: Ausgang unbekannt (z. B. Timeout) -- Snapshot behalten
                    log('Ausgang unbekannt: Snapshot behalten');
                } else {
                    // Kein Datenverlust: Snapshot kann weg
                    try { await deleteSnapshot(item.adId); } catch (e) { warn('Snapshot-Loeschung fehlgeschlagen', e); }
                }
            }
            renderProgress(state, onStop);

            if (state.queue.length > 0 && !stopRequested) {
                const wait = randomDelayMs(delay);
                if (wait > 0) {
                    log('Warte ' + Math.round(wait / 1000) + 's vor nächster Anzeige');
                    const ausgewartet = await waitMs(wait, function (remaining) {
                        state.nextEtaText = formatRemaining(remaining);
                        renderProgress(state, onStop);
                    }, function () { return stopRequested; });
                    state.nextEtaText = '';
                    if (!ausgewartet) {
                        log('Stop während der Pause – Batch endet ohne weitere Anzeige');
                    }
                } else {
                    // 0/0: kein Ticker, keine Wartephase -- direkt weiter.
                    log('Keine Pause konfiguriert – nächste Anzeige folgt direkt');
                }
            }
        }

        // Nach einem Lauf stimmt die zwischengespeicherte Liste garantiert nicht
        // mehr: verarbeitete Anzeigen sind geloescht und durch neue ersetzt.
        invalidateAdListCache();
        log('Batch fertig', { ok: state.processed.length, fail: state.failed.length, aborted: state.aborted, autoStopped: state.autoStopped });
        renderDone(state);
    }

    // === INIT ===
    function tick() {
        addControlButtons();
        addBatchTriggerButton();
        addAdQuotaCounter();
    }

    // Test-Exports: nur in Node (Vitest) aktiv, im Browser wirkungslos.
    // Strenge Umgebungspruefung, damit eine Website mit globalem `module`
    // das Script nicht versehentlich deaktivieren kann.
    if (typeof module !== 'undefined' && module.exports &&
        typeof process !== 'undefined' && process.versions && process.versions.node) {
        module.exports = {
            MIN_DAYS_TO_END,
            AD_RUNTIME_DAYS,
            AGE_BANDS,
            parseEndDate,
            parseFavCount,
            parseJsonDate,
            daysSince,
            formatDate,
            mapJsonAd,
            ageFromJsonAd,
            fetchAdListJson,
            collectCandidatesJson,
            collectCandidatesResilient,
            invalidateAdListCache,
            AD_LIST_CACHE_MS,
            AD_QUOTA_JSON_PATH,
            FREE_AD_LIMIT,
            collectCandidates,
            fetchAdQuota,
            daysUntil,
            ageFromDaysLeft,
            ageBand,
            DEFAULT_DELAY_MIN_MINUTES,
            DEFAULT_DELAY_MAX_MINUTES,
            DELAY_LIMIT_MIN_MINUTES,
            DELAY_LIMIT_MAX_MINUTES,
            LS_DELAY_KEY,
            defaultDelayConfig,
            sanitizeDelayConfig,
            validateDelayInput,
            loadDelayConfig,
            saveDelayConfig,
            DEFAULT_PICK_OLDER_DAYS,
            RECOMMENDED_MIN_AGE_DAYS,
            DEFAULT_PICK_ENDING_DAYS,
            PICK_LIMIT_MAX_DAYS,
            LS_PICK_KEY,
            parsePickDays,
            sanitizePickConfig,
            loadPickConfig,
            savePickConfig,
            randomDelayMs,
            estimateRuntimeRange,
            formatRuntimeRange,
            waitMs,
            formatRemaining,
            renderConfirm,
            buildConfirmHeader, buildSourceLine, buildAdRow, buildAgeLegend,
            buildEstimateHint, buildSkippedNote,
            renderProgress,
            openDuplicate, processOne, RESULT_WAIT_TIMEOUT_MS, LS_RESULT_PREFIX,
            runBatch, renderDone, startBatchFlow, openSmartRepublish,
            addControlButtons, addBatchTriggerButton, addAdQuotaCounter,
            resetBatchStop: function () { stopRequested = false; },
            appendRecoverySection,
            appendRecoveryIfPresent, appendImportSection,
            readZip, snapshotsFromZipFiles, putSnapshot, importBackupZip,
            restoreUrl, openRestore, POST_AD_STEP1_URL, POST_AD_STEP2_URL,
            RESTORE_HASH_PREFIX, LS_RESTORE_RESULT_PREFIX, RESTORE_WAIT_TIMEOUT_MS,
            openIDB, listSnapshotMeta, getSnapshotsAll, deleteSnapshot, clearAllSnapshots,
            IDB_NAME, IDB_VERSION, IDB_STORE,
            sanitize,
            crc32,
            utf8,
            dosTime,
            buildZip,
            snapshotZipFiles,
            findAdIdInput, getAdFormRoot, readFormFields, collectImageUrls,
            fetchAdEditDocument, backupOneAd, buildBackupReport, buildBackupZip,
            runBackup, renderBackupProgress, renderBackupDone, startBackupFlow,
            requestBackupStop: function () { backupStopRequested = true; },
            AD_EDIT_PATH, BACKUP_GAP_MIN_MS, BACKUP_GAP_MAX_MS,
            isFreeExtendable, resolveCsrfToken, extendOneAd, evaluateExtendAnswer, fetchBundledAdIds, runExtend,
            renderExtendProgress, renderExtendDone, startExtendFlow,
            requestExtendStop: function () { extendStopRequested = true; },
            AD_EXTEND_JSON_PATH, AD_PROFILE_JSON_PATH,
            classifyResultValue,
            LS_SNIPPET_KEY, TEXT_HASH_PREFIX, LS_TEXT_RESULT_PREFIX, TEXT_GAP_MIN_MS, TEXT_GAP_MAX_MS,
            loadSnippets, descriptionContainsSnippet, appendSnippetText, precheckSnippet,
            runTextInsert, renderTextProgress, renderTextDone, startTextFlow, buildTextSection,
            requestTextStop: function () { textStopRequested = true; }
        };
        return; // im Test-Kontext keine Initialisierung/Timer
    }

    setTimeout(tick, 1500);

    let debounceTimer;
    const observer = new MutationObserver(function () {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(tick, 300);
    });
    observer.observe(document.body, { childList: true, subtree: true });
})();
