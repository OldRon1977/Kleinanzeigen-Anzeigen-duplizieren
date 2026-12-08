// ==UserScript==
// @name          eBay Kleinanzeigen - Anzeige duplizieren / neu einstellen
// @namespace     https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren
// @description   Einfaches Duplizieren und Smart Neu-Einstellen von Anzeigen mit automatischer Bilderhaltung
// @icon          https://www.kleinanzeigen.de/favicon.ico
// @copyright     2026
// @license       MIT
// @version       3.13.0
// @author        OldRon1977
// @credits       J05HI - Original-Gist, Grundlage des Projekts: https://gist.github.com/J05HI/9f3fc7a496e8baeff5a56e0c1a710bb5
// @credits       karlvonbonin - Wiederherstellen aus Sicherung: Formular "Anzeige aufgeben" aus dem Snapshot befuellen (PR #74)
// @credits       Andi (Zer089) - Selektoren des Werbeblockers, MIT-Lizenz: https://github.com/Zer089/Kleinanzeigen.de-Anzeige_duplizieren_neu_einstellen
// @match         https://www.kleinanzeigen.de/p-anzeige-bearbeiten.html*
// @match         https://www.kleinanzeigen.de/p-anzeige-aufgeben-bestaetigung.html*
// @match         https://www.kleinanzeigen.de/*
// @homepage      https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren
// @updateURL     https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren/raw/main/kleinanzeigen-duplizieren.user.js
// @downloadURL   https://github.com/OldRon1977/Kleinanzeigen-Anzeigen-duplizieren/raw/main/kleinanzeigen-duplizieren.user.js
// @grant         none
// @run-at        document-idle
// ==/UserScript==

/*
 * Basierend auf dem Original-Script von J05HI
 * https://gist.github.com/J05HI/9f3fc7a496e8baeff5a56e0c1a710bb5
 */

(function () {
    'use strict';

    const SCRIPT_VERSION = '3.13.0'; // wird von scripts/build.js synchron zu package.json gehalten

    // === KONSTANTEN ===
    const CONFIG = {
        NOTIFICATION_TIMEOUT_MS: 4000,
        DELETE_REQUEST_TIMEOUT_MS: 8000,
        // Budget je Bild-Download beim Snapshot. Grosszuegiger als die
        // JSON-Requests, weil hier Bilddaten uebertragen werden; ein haengender
        // Download darf den Snapshot aber nicht endlos aufhalten -- solange er
        // laeuft, wird die neue Anzeige nicht gespeichert.
        IMAGE_FETCH_TIMEOUT_MS: 20000,
        // Verfallszeit der Vorgangs-Marker in sessionStorage. Ein Vorgang, der
        // nie bei der Bestaetigungs-Seite angekommen ist, darf spaeter keine
        // Loeschung mehr ausloesen. Der Watchdog raeumt die Marker nach 45s ab,
        // greift aber nur, solange der Tab offen und auf der Bearbeiten-Seite
        // ist -- verlaesst der Nutzer die Seite vorher, bleibt der Marker
        // liegen. Zehn Minuten sind reichlich fuer einen zusammenhaengenden
        // Vorgang inklusive Bild-Upload und deutlich mehr als die 180s, nach
        // denen der Helper aufgibt.
        MARKER_MAX_AGE_MS: 600000,
        // Wiederherstellen: Zwischen Befuellen und Absenden prueft der Nutzer
        // das Formular von Hand, womoeglich mit Pausen. Der Pending-Marker gilt
        // deshalb so lange, wie der Helper auf das Ergebnis wartet
        // (RESTORE_WAIT_TIMEOUT_MS dort). Mit zehn Minuten blieb nach einer
        // laengeren Pruefung der Snapshot stehen und der Helper erfuhr nichts.
        RESTORE_PENDING_MAX_AGE_MS: 1800000,
        // Eigenes Budget fuer das Nachladen des CSRF-Tokens. Bewusst getrennt
        // von DELETE_REQUEST_TIMEOUT_MS: beide Requests laufen nacheinander,
        // ein gemeinsamer Timer wuerde den Loesch-Request um die Zeit
        // verkuerzen, die das Nachladen gebraucht hat. Die Summe aus beiden
        // plus DELETE_WAIT_AFTER_CREATE_MS muss unter dem Result-Timeout des
        // Helpers bleiben (RESULT_WAIT_TIMEOUT_MS, 180s) -- hier 18s.
        CSRF_FETCH_TIMEOUT_MS: 8000,
        DELETE_WAIT_AFTER_CREATE_MS: 2000,
        INITIAL_RETRY_WAIT_MS: 500,
        MAX_RETRY_WAIT_MS: 8000,
        DUPLICATE_READY_SETTLE_MS: 1500,
        MAX_BUTTON_RETRIES: 5,
        POPUP_POLL_INTERVAL_MS: 200,
        POPUP_POLL_TIMEOUT_MS: 30000,
        POPUP_RECLICK_COOLDOWN_MS: 1000,
        SAVE_WATCHDOG_TIMEOUT_MS: 45000,
        // Pause zwischen Einfuegen des Textbausteins und der Pruefung, ob er
        // noch im Feld steht (Auftrag #kaText=).
        TEXT_SETTLE_MS: 500,
        // Gleichzeitige Bild-Downloads beim Snapshot. Bewusst niedrig: mehr
        // bringt kaum noch etwas (der Browser deckelt Verbindungen pro Host
        // ohnehin) und soll nicht nach einem Download-Sturm aussehen. Vier
        // liegt unter dem, was eine normale Bildergalerie beim Seitenaufbau
        // parallel laedt.
        IMAGE_FETCH_CONCURRENCY: 4
    };

    // Die beiden Buttons der Floating-Toolbar. Muss mit den Klassennamen in
    // createButtons() und der CSS-Regel in ensureStyles() uebereinstimmen.
    const ACTION_BUTTON_SELECTOR = '.ka-duplicate-btn, .ka-smart-btn';

    // === LOGGING ===
    const logger = {
        log: (msg, data) => console.log(`[KA-Script] ${msg}`, data || ''),
        warn: (msg, data) => console.warn(`[KA-Script] ${msg}`, data || ''),
        error: (msg, data) => console.error(`[KA-Script] ${msg}`, data || '')
    };

    // === BANNER & POPUP DISMISSER ===

    /**
     * Domainweiter Werbeblocker. Reines CSS, kein JavaScript: Das Script laeuft
     * dadurch zwar auf jeder Seite von kleinanzeigen.de, greift dort aber nur
     * ueber ein <style>-Element ein und fasst das DOM nicht an. Schlaegt ein
     * Selektor daneben, verschwindet schlimmstenfalls ein Layout-Element -- es
     * kann nichts klicken, nichts senden und nichts loeschen.
     *
     * Selektoren adaptiert aus dem Userscript von Andi (Zer089), MIT-Lizenz:
     * https://github.com/Zer089/Kleinanzeigen.de-Anzeige_duplizieren_neu_einstellen
     *
     * Auf Startseite, Suchergebnis und Detailseite (jeweils ohne Login)
     * geprueft. [live] = hat dort echte Werbung getroffen,
     * [ungeprueft] = kein Treffer auf den erreichbaren Seiten. Ungeprueftes
     * bleibt drin, weil es entweder eingeloggte Seiten betrifft oder folgenlos
     * ist -- ein Selektor ohne Treffer tut nichts. Gegenrichtung ebenfalls
     * geprueft: In einer Trefferliste mit 34 Eintraegen blieben alle 27 echten
     * Anzeigen sichtbar, ausgeblendet wurden genau die 7 Werbekacheln.
     */
    function injectSiteAdBlockerStyles() {
        if (document.querySelector('#ka-site-adblocker')) return;

        const style = document.createElement('style');
        style.id = 'ka-site-adblocker';
        style.textContent = `
            /* [live] Seitenbanner links/rechts (Detailseite: je 1 Treffer) */
            .site-base--left-banner--full,
            .site-base--right-banner--full,

            /* [live] #home-billboard (Startseite: 6), #btf-billboard (Suche: 1) */
            #home-billboard, #btf-billboard,
            /* [ungeprueft] vip-Slots -- auf der getesteten Detailseite kein Treffer */
            #vip-billboard, #vip-belly, #vip-middle, #vip-bottom,

            /* [ungeprueft] Werbung ueber den Suchergebnissen */
            #srchrslt-adtop, #srchrslt-adtop--flex, #srpb-top-banner,
            [data-testid="top-banner"],

            /* [ungeprueft] nur eingeloggt erreichbar: Merkliste, Nachrichten, Konto */
            #my-watchlist-atf, #my-msgbox-atf, #my-atf,

            /* [live] Liberty-Ad-Slots -- der wirksamste Selektor ueberhaupt
               (Startseite 4, Suche 16, Detailseite 5 Treffer) */
            .liberty-filled, .j-liberty-wrapper,

            /* [live] Werbe-Kacheln in der Trefferliste (je 7 Treffer bei 34
               Eintraegen); li[id^="home-teaser-ads-"] Startseite: 1 Treffer */
            ul#srchrslt-adtable > li:has([data-liberty-position-name]),
            ul#srchrslt-adtable > li:has([id^="srps-result-list"]),
            li[id^="home-teaser-ads-"],

            /* [ungeprueft] gesponserte Bloecke auf der Detailseite */
            [id^="vip-similar-ads-"], #pvap-featrs,

            /* [ungeprueft] generische Werbecontainer -- Cookie-Banner ausgenommen */
            .ad-module,
            div[data-testid*="ad-wrapper"],
            div[data-testid*="banner"]:not([data-testid*="gdpr"]) {
                display: none !important;
            }

            /* Cookie-Banner nicht versehentlich mitnehmen: Ohne Zustimmung
               laedt die Seite sonst gar nicht erst weiter. */
            #gdpr-banner-container, dialog#gdpr-banner {
                display: block !important;
                visibility: visible !important;
            }
        `;

        const target = document.head || document.documentElement;
        target.appendChild(style);
        logger.log('Werbeblocker-CSS injiziert');
    }

    /**
     * Injiziert CSS um störende Elemente sofort auszublenden:
     * - Kostenpflichtige Feature-Optionen (Highlight, Galerie, Bumpup)
     * - Info-Banner ("Das Bearbeiten deiner Anzeige schiebt sie nicht wieder hoch")
     */
    function injectBannerBlockerStyles() {
        if (document.querySelector('#ka-banner-blocker')) return;

        const style = document.createElement('style');
        style.id = 'ka-banner-blocker';
        style.textContent = `
            /* Kostenpflichtige Features ausblenden */
            fieldset:has(#ad-feature-group),
            fieldset:has(input[id^="ad-feature-"]) {
                display: none !important;
            }

            /* Info-Banner "Bearbeiten schiebt nicht hoch" ausblenden */
            span:has(> div.bg-accentContainer.border-accentContainer) {
                display: none !important;
            }
        `;

        const target = document.head || document.documentElement;
        target.appendChild(style);
        logger.log('Banner-Blocker CSS injiziert');
    }

    /**
     * Startet einen Polling-Mechanismus, der nach Upsell-Popups sucht und sie
     * automatisch schließt (z.B. "Ohne Hochschieben weiter").
     *
     * Härte gegen UI-Drift bei Kleinanzeigen:
     * - Suche ist auf Modal-Container eingeschränkt
     *   (`[role="dialog"], [aria-modal="true"]`). Buttons außerhalb von
     *   Modals werden nie geklickt -- ein generischer "Nein, danke"-Button
     *   in einem Permission-Dialog oder Form-Bereich fällt damit aus dem
     *   Suchraum.
     * - Match ist exakt auf den getrimmten textContent. Kein `includes`,
     *   damit zusammengesetzte Labels wie "Nein, danke aktivieren" nicht
     *   versehentlich getroffen werden.
     * - Kein One-Shot: Das "Effektiver verkaufen"-Modal rendert seine Buttons,
     *   bevor die Click-Handler aktiv sind (Spinner im Modal). Ein einzelner
     *   früher Klick verpufft dann. Deshalb wird mit Cooldown erneut
     *   geklickt, solange der Button noch im DOM steht.
     *
     * Lieber kein Auto-Click als ein falscher Click während der save-clicked-
     * Phase, in der das Original schon gelöscht ist.
     */
    function startPopupDismisser() {
        logger.log('Popup-Dismisser gestartet');

        const dismissTexts = new Set([
            'Ohne Hochschieben weiter',
            'Ohne Highlight weiter',
            'Nein, danke',
            'Überspringen'
        ]);

        let lastClickAt = 0;

        const interval = setInterval(() => {
            const modals = document.querySelectorAll('[role="dialog"], [aria-modal="true"]');
            for (const modal of modals) {
                const buttons = modal.querySelectorAll('button');
                for (const btn of buttons) {
                    const text = (btn.textContent || '').trim();
                    if (dismissTexts.has(text)) {
                        const now = Date.now();
                        if (now - lastClickAt < CONFIG.POPUP_RECLICK_COOLDOWN_MS) return;
                        lastClickAt = now;
                        logger.log(`Popup erkannt, klicke: "${text}"`);
                        btn.click();
                        return;
                    }
                }
            }
        }, CONFIG.POPUP_POLL_INTERVAL_MS);

        setTimeout(() => {
            clearInterval(interval);
        }, CONFIG.POPUP_POLL_TIMEOUT_MS);
    }

    // === HILFSFUNKTIONEN ===
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

    function getExponentialBackoffWait(retryCount) {
        const exponentialWait = Math.pow(2, retryCount - 1) * CONFIG.INITIAL_RETRY_WAIT_MS;
        return Math.min(exponentialWait, CONFIG.MAX_RETRY_WAIT_MS);
    }

    function showNotification(message, type = 'info') {
        ensureStyles();
        document.querySelectorAll('.ka-notification').forEach(n => n.remove());

        const notification = document.createElement('div');
        notification.className = `ka-notification ${type}`;
        // Ohne Live-Region bleibt die Meldung fuer Screenreader unsichtbar --
        // sie erscheint ohne Fokuswechsel irgendwo am Bildschirmrand. Fehler
        // unterbrechen (assertive), normale Hinweise warten (polite).
        notification.setAttribute('role', type === 'error' ? 'alert' : 'status');
        notification.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
        notification.textContent = message;

        document.body.appendChild(notification);
        setTimeout(() => notification.remove(), CONFIG.NOTIFICATION_TIMEOUT_MS);
    }

    function ensureStyles() {
        if (document.querySelector('#ka-styles')) return;

        const style = document.createElement('style');
        style.id = 'ka-styles';
        style.textContent = `
            @keyframes ka-spin { to { transform: rotate(360deg); } }

            .ka-spinner {
                position: fixed;
                inset: 0;
                background-color: rgba(0, 0, 0, 0.3);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 9999;
            }

            .ka-spinner > div {
                width: 40px;
                height: 40px;
                border: 4px solid #f3f3f3;
                border-top-color: #3498db;
                border-radius: 50%;
                animation: ka-spin 1s linear infinite;
            }

            .ka-notification {
                position: fixed;
                top: 20px;
                right: 20px;
                padding: 12px 20px;
                border-radius: 6px;
                font-size: 14px;
                font-weight: 500;
                color: white;
                z-index: 10000;
                box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
            }

            .ka-notification.error { background-color: #e74c3c; }
            .ka-notification.success { background-color: #27ae60; }
            .ka-notification.info { background-color: #3498db; }

            .ka-button-container {
                margin-top: 10px;
            }

            .ka-duplicate-btn, .ka-smart-btn {
                padding: 10px 20px;
                margin-left: 10px;
                margin-top: 10px;
                cursor: pointer;
                border: 1px solid #ccc;
                border-radius: 4px;
                background-color: #6c757d;
                color: white;
                font-size: 14px;
                font-weight: 500;
                transition: background-color 0.2s ease;
            }

            .ka-duplicate-btn:hover { background-color: #5a6268; }

            .ka-smart-btn {
                background-color: #007bff;
            }

            .ka-smart-btn:hover { background-color: #0056b3; }

            .ka-duplicate-btn:disabled, .ka-smart-btn:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }

            #ka-snippet-bar {
                position: fixed;
                bottom: 20px;
                left: 20px;
                z-index: 99999;
                font-size: 14px;
            }

            #ka-snippet-bar button, #ka-snippet-dialog button {
                cursor: pointer;
                border: 1px solid #ccc;
                border-radius: 4px;
                font-size: 14px;
            }

            .ka-snippet-toggle {
                padding: 10px 16px;
                background-color: #6c757d;
                color: white;
                box-shadow: 0 4px 20px rgba(0, 0, 0, 0.25);
            }

            .ka-snippet-toggle:hover { background-color: #5a6268; }

            .ka-snippet-menu {
                position: absolute;
                bottom: 100%;
                left: 0;
                margin-bottom: 6px;
                min-width: 220px;
                max-width: 360px;
                max-height: 50vh;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                background: white;
                border-radius: 6px;
                box-shadow: 0 4px 20px rgba(0, 0, 0, 0.25);
                padding: 4px;
            }

            .ka-snippet-item {
                text-align: left;
                padding: 8px 10px;
                margin: 2px 0;
                background: white;
                color: #222;
                border-color: transparent !important;
            }

            .ka-snippet-item:hover, .ka-snippet-item:focus { background: #eef3f8; }

            .ka-snippet-manage { border-top: 1px solid #ddd !important; color: #555; }

            #ka-snippet-dialog {
                position: fixed;
                inset: 0;
                z-index: 100000;
                background: rgba(0, 0, 0, 0.4);
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 14px;
                color: #222;
            }

            .ka-snippet-dialog {
                background: white;
                border-radius: 8px;
                padding: 16px 20px;
                width: min(640px, 92vw);
                max-height: 88vh;
                overflow-y: auto;
                box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
            }

            .ka-snippet-dialog h2 { font-size: 18px; margin: 0 0 8px; }

            .ka-snippet-hint { color: #555; margin: 0 0 12px; }

            .ka-snippet-row {
                border: 1px solid #ddd;
                border-radius: 6px;
                padding: 10px;
                margin-bottom: 10px;
                display: flex;
                flex-direction: column;
                gap: 6px;
            }

            .ka-snippet-row label { display: flex; flex-direction: column; gap: 2px; font-weight: 500; }

            .ka-snippet-row input, .ka-snippet-row textarea {
                font: inherit;
                font-weight: normal;
                padding: 6px;
                border: 1px solid #bbb;
                border-radius: 4px;
                resize: vertical;
            }

            .ka-snippet-del { align-self: flex-end; padding: 4px 10px; background: white; color: #b00020; }

            .ka-snippet-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 8px; }

            .ka-snippet-actions button { padding: 8px 14px; background: white; color: #222; }

            .ka-snippet-actions .ka-snippet-add { margin-right: auto; }

            .ka-snippet-actions .ka-snippet-save { background: #007bff; color: white; border-color: #007bff; }
        `;
        document.head.appendChild(style);
    }

    function showLoadingSpinner(show = true) {
        const existing = document.querySelector('.ka-spinner');
        if (existing) existing.remove();

        if (!show) return;

        ensureStyles();
        const spinner = document.createElement('div');
        spinner.className = 'ka-spinner';
        const spinnerInner = document.createElement('div');
        spinner.appendChild(spinnerInner);
        document.body.appendChild(spinner);
    }

    // Jeder Netzwerk-Request braucht eine Abbruchkante. Ohne sie haengt ein
    // nicht antwortender Server den ganzen Ablauf: beim Snapshot bleibt die
    // Neuanlage aus, und die Bestaetigungs-Seite wird nie erreicht.
    //
    // Der Fehlertext nennt die URL absichtlich NICHT -- Bild-URLs tragen
    // AccessKeyId bzw. jwt im Query-String, die haben in einem Log nichts zu
    // suchen.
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

    // === VORGANGS-MARKER ===
    // Die Marker in sessionStorage ueberbruecken die Navigation von der
    // Bearbeiten- zur Bestaetigungs-Seite. sessionStorage ist tab-gebunden und
    // ueberlebt Navigationen -- ein Marker aus einem abgebrochenen Vorgang
    // wuerde von einem spaeteren Vorgang im selben Tab ausgefuehrt. Deshalb
    // traegt jeder Marker den Zeitpunkt seiner Entstehung; beim Lesen faellt er
    // durch, wenn er zu alt ist.
    function writeVorgangMarker(key, value) {
        try {
            sessionStorage.setItem(key, JSON.stringify({ v: String(value), ts: Date.now() }));
        } catch (e) {}
    }

    // Werte im Alt-Format (reiner String ohne Zeitstempel) gelten weiter, weil
    // ein Script-Update einen Tab mit altem Marker hinterlassen kann. Sie haben
    // keine Verfallszeit. maxAgeMs (optional)
    // ersetzt CONFIG.MARKER_MAX_AGE_MS fuer Marker mit eigener Laufzeit.
    function readVorgangMarker(key, maxAgeMs) {
        let raw = null;
        try { raw = sessionStorage.getItem(key); } catch (e) { return null; }
        if (!raw) return null;

        let value = raw;
        let ts = null;
        if (raw.charAt(0) === '{') {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed.v === 'string') {
                    value = parsed.v;
                    ts = (typeof parsed.ts === 'number') ? parsed.ts : null;
                }
            } catch (e) {
                // Kaputtes JSON: wie Alt-Format behandeln, statt den Vorgang zu
                // verlieren.
            }
        }

        if (ts !== null && (Date.now() - ts) > (maxAgeMs || CONFIG.MARKER_MAX_AGE_MS)) {
            logger.warn('Vorgangs-Marker abgelaufen, wird verworfen', {
                key: key, alterMs: Date.now() - ts
            });
            return null;
        }
        return value;
    }

    // Spinner weg, Buttons wieder klickbar. Der Selektor muss zu den
    // Klassennamen aus createButtons() und zur CSS-Regel in ensureStyles()
    // passen.
    function releaseBusyUi() {
        showLoadingSpinner(false);
        document.querySelectorAll(ACTION_BUTTON_SELECTOR).forEach(btn => btn.disabled = false);
    }

    // === API FUNKTIONEN ===
    function getCsrfToken() {
        const metaTag = document.querySelector('meta[name="_csrf"], meta[name="csrf-token"]');
        if (metaTag) {
            const token = metaTag.getAttribute('content');
            if (token) return token;
        }
        const inputTag = document.querySelector('input[name="_csrf"]');
        if (inputTag && inputTag.value) return inputTag.value;

        throw new Error('CSRF-Token nicht gefunden (weder meta noch input)');
    }

    // Auf der Bestaetigungs-Seite steht das CSRF-Token nicht im DOM. Dann wird
    // es wie von der Seite selbst aus dem Profil geholt (Feld csrfToken);
    // "Meine Anzeigen" hat kein _csrf-Meta-Tag.
    async function resolveCsrfToken() {
        try {
            return getCsrfToken();
        } catch (e) {
            logger.log('CSRF-Token nicht im Dokument, lade aus dem Profil nach');
        }
        // Eigener Abbruch fuer diesen Request. Ohne ihn haengt die Loeschung
        // unbegrenzt, wenn der Server nicht antwortet -- und der Aufrufer
        // meldet dann nie ein Ergebnis.
        const csrfController = new AbortController();
        const csrfTimeout = setTimeout(() => csrfController.abort(), CONFIG.CSRF_FETCH_TIMEOUT_MS);
        let data;
        try {
            const res = await fetch('https://www.kleinanzeigen.de/m-mein-profil.json', {
                headers: { 'accept': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
                credentials: 'same-origin',
                signal: csrfController.signal
            });
            if (!res.ok) throw new Error('CSRF-Token nicht ermittelbar (HTTP ' + res.status + ')');
            data = await res.json();
        } catch (e) {
            // Der eigene Abbruch wird hier in einen sprechenden Fehler
            // uebersetzt. Sonst liest der Aufrufer einen AbortError und meldet
            // "Timeout beim Loeschen" -- eine Aussage ueber einen Request, der
            // nie gesendet wurde.
            if (e.name === 'AbortError') throw new Error('CSRF-Token nicht ermittelbar (Timeout)');
            throw e;
        } finally {
            clearTimeout(csrfTimeout);
        }
        if (!data || typeof data.csrfToken !== 'string' || !data.csrfToken) {
            throw new Error('CSRF-Token nicht ermittelbar (kein csrfToken im Profil)');
        }
        return data.csrfToken;
    }

    // Eine 2xx-Antwort kann die Anzeige unter `error` fuehren. Eine Antwort
    // ohne `success`- und `error`-Liste gilt weiter als Erfolg.
    function assertDeleteConfirmed(adId, data) {
        if (!data || typeof data !== 'object') return;
        const hasId = function (list) {
            return list.some(function (x) {
                return String(x !== null && typeof x === 'object' ? x.id : x) === String(adId);
            });
        };
        if (Array.isArray(data.error) && hasId(data.error)) {
            throw new Error('Löschen vom Server abgelehnt');
        }
        if (Array.isArray(data.success) && !hasId(data.success)) {
            throw new Error('Löschen vom Server nicht bestätigt');
        }
    }

    async function deleteAd(adId) {
        if (!adId || !/^\d{1,20}$/.test(adId)) {
            throw new Error('Ungültige Anzeigen-ID');
        }

        const controller = new AbortController();
        // Der Timer startet erst nach der Token-Aufloesung. Liefe er schon
        // davor, verbrauchte ein langsames Nachladen des CSRF-Tokens das
        // Budget des Loesch-Requests: der wuerde sofort mit AbortError
        // abgewiesen und als "Timeout beim Loeschen" gemeldet, obwohl er nie
        // gesendet wurde. resolveCsrfToken bringt sein eigenes Budget mit.
        let timeout = null;

        try {
            logger.log(`Lösche Anzeige mit ID: ${adId}`);

            const csrfToken = await resolveCsrfToken();
            timeout = setTimeout(() => controller.abort(), CONFIG.DELETE_REQUEST_TIMEOUT_MS);
            const response = await fetch(`https://www.kleinanzeigen.de/m-anzeigen-loeschen.json?ids=${adId}`, {
                method: 'POST',
                headers: {
                    'accept': 'application/json',
                    'x-csrf-token': csrfToken,
                    'content-type': 'application/json'
                },
                signal: controller.signal
            });

            clearTimeout(timeout);

            if (!response.ok) {
                if (response.status === 401 || response.status === 403) {
                    logger.warn('Session abgelaufen', { status: response.status });
                    throw new Error('Sitzung abgelaufen - bitte neu einloggen und Seite neu laden.');
                }
                logger.error(`Anzeige-Löschung fehlgeschlagen`, { status: response.status });
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();
            assertDeleteConfirmed(adId, data);
            logger.log('Anzeige erfolgreich gelöscht');
            return data;

        } catch (error) {
            clearTimeout(timeout);
            if (error.name === 'AbortError') {
                logger.error('Timeout beim Löschen');
                throw new Error('Timeout beim Löschen');
            }
            logger.error('Fehler beim Löschen', error);
            throw error;
        }
    }

    // === HAUPTFUNKTIONEN ===
    // Die Erkennungsregel des Speichern-Buttons steht nur hier; der
    // Button-Text ist genau die Stelle, die Kleinanzeigen aendern kann.
    function findSaveButtonIn(doc) {
        return Array.from(doc.querySelectorAll('button')).find(
            b => b.textContent.trim().startsWith('Anzeige speichern')
        );
    }

    // Bleibt parameterlos: die Funktion wird als Referenz an waitForElement()
    // uebergeben und dort ohne Argument aufgerufen.
    function findSaveButton() {
        return findSaveButtonIn(document);
    }

    // Bekannte Namen/IDs des versteckten Ad-ID-Felds. Kleinanzeigen hat den
    // Feldnamen historisch schon zweimal geaendert (#postad-id -> name="id"
    // -> name="adId"), deshalb ist die Liste kumulativ.
    const AD_ID_SELECTOR = 'input[name="adId"], #postad-id, input[name="postad-id"], input[name="id"]';

    // Liest die adId aus der Query. Bewusst ueber URLSearchParams statt per
    // Regex: ein Muster wie /adId=(\d+)/ kennt keine Parametergrenze und wuerde
    // auch in "?myadId=123" treffen. Die Ziffernpruefung bleibt, weil der Wert
    // in Fetch-URLs und Storage-Schluessel wandert.
    function getUrlAdId(loc) {
        const search = (loc || window.location).search || '';
        try {
            const value = new URLSearchParams(search).get('adId');
            return value && /^\d{1,20}$/.test(value) ? value : null;
        } catch (e) {
            return null;
        }
    }

    /**
     * Loest das versteckte Ad-ID-Feld auf.
     *
     * Primaer ueber die bekannten Selektoren. Greift keiner, wird
     * namensunabhaengig das Input gesucht, dessen Wert exakt der adId aus der
     * URL entspricht -- auf der Bearbeiten-Seite ist dieser Treffer eindeutig,
     * weil der Wert die ID der gerade bearbeiteten Anzeige ist. Damit ueberlebt
     * die Aufloesung eine Umbenennung des Feldnamens.
     *
     * Bleibt der Treffer mehrdeutig, wird bewusst null geliefert: lieber
     * abbrechen als das falsche Feld neutralisieren.
     */
    function findAdIdInput(doc, urlAdId) {
        const direct = doc.querySelector(AD_ID_SELECTOR);
        if (direct) return direct;
        if (!urlAdId) return null;

        // Bewusst nur Hidden-Felder: das Ad-ID-Feld ist versteckt. Ein
        // sichtbares Feld mit zufaellig gleichem Wert
        // (etwa ein Titel, der nur aus der ID besteht) wuerde durch die
        // Neutralisierung geleert -- die Kopie waere beschaedigt.
        const candidates = Array.from(doc.querySelectorAll('input[type="hidden"]'))
            .filter(function (i) { return i.value === urlAdId; });
        return candidates.length === 1 ? candidates[0] : null;
    }

    /**
     * Beschreibt, ueber welchen Weg ein Feld aufgeloest wurde. Muss VOR der
     * Neutralisierung aufgerufen werden -- das Entfernen des name-Attributs
     * veraendert das Selektor-Matching.
     *
     * Ein Treffer per Fallback bedeutet: Kleinanzeigen hat den Feldnamen
     * geaendert. Das soll im Log stehen, bevor der naechste Selektor-Bruch
     * kommt -- sonst ist aus einem erfolgreichen Lauf nicht ablesbar, dass die
     * bekannten Selektoren nicht mehr greifen.
     */
    function describeAdIdResolution(el) {
        const perSelektor = el.matches(AD_ID_SELECTOR);
        return {
            weg: perSelektor ? 'bekannter Selektor' : 'Fallback ueber Feldwert',
            feldName: el.name || el.id || '(ohne name)',
            selektorVeraltet: !perSelektor
        };
    }

    function logAdIdResolution(el) {
        const info = describeAdIdResolution(el);
        logger.log('adId-Feld aufgeloest', info);
        if (info.selektorVeraltet) {
            logger.warn('Bekannte adId-Selektoren greifen nicht mehr, Feld heisst jetzt "' +
                info.feldName + '" - bitte im Repository melden');
        }
    }

    /**
     * Bestandsaufnahme fuer den Abbruch-Fall. Ohne die Feldnamen aus der
     * betroffenen Umgebung ist nicht entscheidbar, ob das Feld nur umbenannt
     * wurde oder ganz fehlt -- die Ausgabe ist bewusst so knapp,
     * dass sie gefahrlos in ein Issue kopiert werden kann: nur Feldnamen und
     * Wertlaengen, keine Feldinhalte.
     */
    function describeAdIdLookup(doc, urlAdId) {
        return {
            urlAdId: urlAdId ? 'vorhanden' : 'fehlt',
            speichernButton: !!findSaveButtonIn(doc),
            inputs: doc.querySelectorAll('input').length,
            hiddenFelder: Array.from(doc.querySelectorAll('input[type="hidden"]'))
                .map(function (i) { return (i.name || i.id || '(ohne name)') + ':' + (i.value || '').length; })
        };
    }

    function waitForElement(finderFn, timeoutMs) {
        return new Promise(function (resolve) {
            const el = finderFn();
            if (el) return resolve(el);
            const interval = setInterval(function () {
                const el = finderFn();
                if (el) { clearInterval(interval); resolve(el); }
            }, 300);
            setTimeout(function () { clearInterval(interval); resolve(null); }, timeoutMs);
        });
    }

    // Wartet auf vollstaendiges Laden der Seite (window 'load'). Wichtig beim
    // Auto-Trigger via #duplicate-Hash: ein Klick auf "Anzeige speichern" bevor
    // die React-Form hydratisiert ist verpufft (Spinner dreht endlos). Blockiert
    // nie unbegrenzt -- ein Fallback-Timeout loest das Promise auf jeden Fall.
    function waitUntilPageLoaded(fallbackMs) {
        return new Promise(function (resolve) {
            if (document.readyState === 'complete') { resolve(); return; }
            let done = false;
            const finish = function () { if (done) return; done = true; resolve(); };
            window.addEventListener('load', finish, { once: true });
            setTimeout(finish, fallbackMs || 10000);
        });
    }

    /**
     * Wartet, bis die React-Form wirklich bedienbar ist.
     *
     * NICHT ENTFERNEN, auch wenn es ueberfluessig aussieht: Wird der Ablauf per
     * Hash-Trigger (#duplicate / #smartRepublish) direkt beim Laden gestartet,
     * ist die Form noch nicht hydratisiert. Ein Speichern-Klick verpufft dann
     * -- der Vollbild-Spinner dreht endlos und der Batch meldet einen Fehler.
     */
    async function awaitFormReady() {
        await waitUntilPageLoaded();
        await delay(CONFIG.DUPLICATE_READY_SETTLE_MS);
    }

    // Verhindert einen dauerhaft blockierten Vollbild-Spinner: falls nach dem
    // Klick auf "Anzeige speichern" die erwartete Seiten-Navigation ausbleibt
    // (z.B. Serverfehler ohne Redirect), raeumt dieser Watchdog UI-Overlay
    // und Buttons auf, statt die Seite dauerhaft klick-blockiert zu lassen.
    function startSaveWatchdog() {
        setTimeout(function () {
            try {
                if (isEditPage()) {
                    logger.error('Save-Watchdog: Keine Navigation nach Speichern-Klick erkannt, gebe UI frei');
                    releaseBusyUi();
                    showNotification('Speichern scheint fehlgeschlagen - bitte Seite prüfen und ggf. manuell speichern.', 'error');
                    // Der Tab steht noch hier, war also nie auf der Bestaetigungs-Seite.
                    // Damit ist dieser Vorgang beendet und seine Marker sind wertlos.
                    // Bleiben sie stehen, arbeitet ein spaeterer Vorgang im selben Tab
                    // sie ab: ka-delete-after-create loescht dann eine Anzeige, die in
                    // diesem Vorgang niemand neu eingestellt hat, und ka-manual-mode
                    // raeumt zusaetzlich den Snapshot ab -- also die Rettungskopie.
                    // sessionStorage ist tab-gebunden und ueberlebt Navigationen; sich
                    // auf das Aufraeumen der Bestaetigungs-Seite zu verlassen genuegt
                    // deshalb nicht.
                    try {
                        sessionStorage.removeItem('ka-batch-original-adid');
                        sessionStorage.removeItem('ka-manual-mode');
                        sessionStorage.removeItem('ka-delete-after-create');
                    } catch (e) {}
                }
            } catch (e) {}
        }, CONFIG.SAVE_WATCHDOG_TIMEOUT_MS);
    }

    async function duplicateAd() {
        try {
            logger.log('Starte Duplikat-Prozess');
            showLoadingSpinner();

            const urlAdId = getUrlAdId();
            let saveBtn = await waitForElement(findSaveButton, 10000);
            if (!saveBtn) throw new Error('Speichern-Button nicht gefunden (Timeout)');

            let adIdInput = await waitForElement(
                () => findAdIdInput(document, urlAdId),
                10000
            );
            // Harter Abbruch, wenn das adId-Feld nicht auffindbar ist: ohne
            // Neutralisierung haette der Submit Bearbeiten- statt Neuanlage-
            // Semantik. Der catch-Block raeumt UI und Buttons auf.
            if (!adIdInput) {
                logger.error('adId-Feld nicht auffindbar - Bestandsaufnahme fuer Issue-Meldung',
                    describeAdIdLookup(document, urlAdId));
                throw new Error('adId-Feld nicht gefunden - Abbruch, um versehentliches Bearbeiten zu verhindern');
            }

            // Beim Auto-Trigger via #duplicate-Hash startet das Script direkt beim
            // Laden. Ein zu frueher Speichern-Klick verpufft, weil die React-Form
            // noch nicht hydratisiert ist -> der Vollbild-Spinner dreht endlos.
            // Deshalb erst auf vollstaendiges Laden + kurze Settle-Zeit warten.
            // Im manuellen Modus (Klick nach Laden) ist die Seite laengst bereit,
            // der Wait ist dann faktisch ein No-Op.
            await awaitFormReady();

            // Referenzen koennen durch React-Re-Render veraltet sein -> neu aufloesen.
            if (!saveBtn.isConnected) {
                saveBtn = await waitForElement(findSaveButton, 5000);
            }
            if (!adIdInput.isConnected) {
                adIdInput = await waitForElement(() => findAdIdInput(document, urlAdId), 5000);
            }
            if (!saveBtn || !adIdInput) {
                throw new Error('Formular nach Laden nicht auffindbar - Abbruch, um versehentliches Bearbeiten zu verhindern');
            }

            // Neutralisierung erst unmittelbar vor dem Klick, damit ein spaeter
            // React-Re-Render das name-Attribut nicht wiederherstellt.
            logAdIdResolution(adIdInput);
            adIdInput.removeAttribute('name');
            adIdInput.value = '';
            logger.log('adId Input: name-Attribut entfernt und Wert geleert');

            logger.log('Anzeige-ID geleert, klicke Speichern-Button');
            showNotification('Anzeige wird dupliziert...');

            // Nur im Helper-Modus (aus "Meine Anzeigen" via #duplicate-Hash):
            // Marker setzen, damit die Bestaetigungs-Seite dem Helper 'ok'
            // signalisiert und dieser den Worker-Tab schliesst. Im manuellen
            // On-Page-Modus (Button direkt auf der Bearbeiten-Seite) bleibt der
            // Tab bewusst offen -- es gibt keinen Helper, der ihn schliessen soll,
            // und es waere der Haupt-Tab des Users.
            if (window.location.hash === '#duplicate' && urlAdId) {
                try { sessionStorage.setItem('ka-duplicate-adid', urlAdId); } catch (e) {}
            }

            // Popup-Dismisser starten bevor wir klicken
            startPopupDismisser();
            saveBtn.click();
            startSaveWatchdog();

        } catch (error) {
            logger.error('Fehler beim Duplizieren', error);
            showNotification('Fehler: ' + error.message, 'error');
            releaseBusyUi();
        }
    }

    // === BATCH-WORKER: Snapshot/Recovery via IndexedDB ===
    // Geteiltes Tab-Protokoll: Werte muessen in beiden Scripts synchron bleiben
    const BATCH_IDB_NAME = 'ka-batch';
    const BATCH_IDB_VERSION = 1;
    const BATCH_IDB_STORE = 'snapshots';

    function batchOpenIDB() {
        return new Promise(function (resolve, reject) {
            const req = indexedDB.open(BATCH_IDB_NAME, BATCH_IDB_VERSION);
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(BATCH_IDB_STORE)) {
                    db.createObjectStore(BATCH_IDB_STORE, { keyPath: 'adId' });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
    }
    function batchPutSnapshot(snap) {
        return batchOpenIDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                const tx = db.transaction(BATCH_IDB_STORE, 'readwrite');
                const req = tx.objectStore(BATCH_IDB_STORE).put(snap);
                req.onsuccess = function () { resolve(); };
                req.onerror = function () { reject(req.error); };
            });
        });
    }

    function batchDeleteSnapshot(adId) {
        return batchOpenIDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                const tx = db.transaction(BATCH_IDB_STORE, 'readwrite');
                const req = tx.objectStore(BATCH_IDB_STORE).delete(String(adId));
                req.onsuccess = function () { resolve(); };
                req.onerror = function () { reject(req.error); };
            });
        });
    }

    function batchSetResult(adId, value) {
        try { localStorage.setItem('ka-batch-result-' + adId, value); }
        catch (e) { logger.warn('localStorage write fehlgeschlagen', e); }
    }

    function isBatchMode() { return window.location.hash === '#smartRepublish'; }

    // Steht der Tab auf der Bearbeiten-Seite? Wird zum Aufrufzeitpunkt gelesen,
    // nicht beim Definieren -- beide Watchdogs pruefen das 45 Sekunden spaeter.
    function isEditPage() { return window.location.pathname.indexOf('/p-anzeige-bearbeiten.html') === 0; }


    // === WIEDERHERSTELLEN: Formular "Anzeige aufgeben" aus einem Snapshot befuellen ===
    // Ein Snapshot (IndexedDB ka-batch) entsteht beim Neu-Einstellen oder beim
    // Import einer Sicherungs-ZIP im Helper. Ist eine Anzeige verloren --
    // gescheiterte Neuanlage, versehentliche Loeschung --, oeffnet der Helper
    // das Formular "Anzeige aufgeben" mit dem Hash #kaRestore=<adId>. Dieses
    // Script traegt Texte, Felder und Bilder aus dem Snapshot ein und haelt
    // dann an: Den Klick auf "Anzeige aufgeben" macht der Nutzer. Kategorie-
    // Attribute wie Art, Farbe oder Zustand liegen in versteckten Feldern
    // hinter eigenen Auswahlknoepfen von Kleinanzeigen und lassen sich von
    // aussen nicht sicher setzen -- vor dem Absenden muss ein Mensch draufschauen.
    const POST_AD_STEP1_PATH = '/p-anzeige-aufgeben.html';
    const POST_AD_STEP2_PATH = '/p-anzeige-aufgeben-schritt2.html';
    const RESTORE_HASH_PREFIX = '#kaRestore=';
    // sessionStorage: Auftrag "dieses Formular aus Snapshot <adId> befuellen".
    // Ueberlebt die Kategorie-Wahl: Schritt 1 -> Schritt 2 ist ein POST, der
    // Hash geht dabei verloren. Verfaellt wie die uebrigen Marker nach
    // CONFIG.MARKER_MAX_AGE_MS.
    const RESTORE_MARKER_KEY = 'ka-restore-adid';
    // sessionStorage: Formular ist befuellt. Erreicht der Tab die
    // Bestaetigungs-Seite, wird der Snapshot abgeraeumt und dem Helper 'ok'
    // gemeldet.
    const RESTORE_PENDING_KEY = 'ka-restore-pending-adid';
    const LS_RESTORE_RESULT_PREFIX = 'ka-restore-result-';
    const RESTORE_PANEL_ID = 'ka-restore-panel';

    // Felder, die nie aus dem Snapshot ins Formular wandern: Sitzungs- und
    // Vorgangswerte des Servers, kostenpflichtige Extras (articles), die
    // Marketing-Einwilligung und die Kategorie. Die Kategorie bestimmt die URL
    // bzw. die Wahl des Nutzers -- ein Formular fuer Kategorie A darf nicht
    // still auf Kategorie B umgebogen werden, die Attributfelder passen dann
    // nicht mehr zusammen.
    // Die Versandmethoden (shippingOptions[n].id) fuehrt das Formular aus
    // seiner eigenen Auswahl und der Paketgroessen-Empfehlung; ein direkt
    // gesetzter Wert haelt nicht (gesichert eine Methode, danach stehen drei
    // im Formular). Sie werden nur verglichen, siehe
    // compareShippingOptions.
    const RESTORE_SKIP_FIELD = /^(adId|adDraftUuid|posterType|trackingId|postAdWenkseSessionId|locationId|buyNowEligible|articles|marketingOptIn|categoryId|parentCategoryId)$|^adImages\[|^shippingOptions\[/;

    function isPostAdStep1Page(loc) { return ((loc || window.location).pathname || '').indexOf(POST_AD_STEP1_PATH) === 0; }
    function isPostAdStep2Page(loc) { return ((loc || window.location).pathname || '').indexOf(POST_AD_STEP2_PATH) === 0; }

    // adId aus "#kaRestore=<adId>"; nur Ziffern, alles andere ist kein Auftrag.
    function restoreAdIdFromHash(hash) {
        const h = String(hash || '');
        if (h.indexOf(RESTORE_HASH_PREFIX) !== 0) return null;
        const id = h.slice(RESTORE_HASH_PREFIX.length);
        return /^\d+$/.test(id) ? id : null;
    }

    function batchGetSnapshot(adId) {
        return batchOpenIDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                const tx = db.transaction(BATCH_IDB_STORE, 'readonly');
                const req = tx.objectStore(BATCH_IDB_STORE).get(String(adId));
                req.onsuccess = function () { resolve(req.result || null); };
                req.onerror = function () { reject(req.error); };
            });
        });
    }

    // Das Formular "Anzeige aufgeben" ist das mit dem Titelfeld. Anders als
    // auf der Bearbeiten-Seite gibt es kein adId-Feld mit Wert, deshalb nicht
    // getAdFormRoot.
    function findPostAdForm(doc) {
        const d = doc || document;
        const el = d.querySelector('form input[name="title"], form textarea[name="description"]');
        return el ? el.form : null;
    }

    // React-Formulare lesen Eingaben ueber ihre eigenen Setter-Hooks. Ein
    // direktes el.value = x geht an React vorbei und wird beim naechsten
    // Re-Render ueberschrieben; der native Setter plus input/change-Events
    // nimmt denselben Weg wie eine Tastatureingabe.
    function setNativeValue(el, value) {
        const proto = (el.tagName === 'TEXTAREA') ? HTMLTextAreaElement.prototype :
            (el.tagName === 'SELECT') ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && typeof desc.set === 'function') desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Feldnamen wie attributeMap[kinderzimmermoebel.versand] enthalten Zeichen
    // mit Bedeutung im Selektor; in Anfuehrungszeichen sind nur " und \ heikel.
    function fieldSelector(name) {
        return '[name="' + String(name).replace(/["\\]/g, '\\$&') + '"]';
    }

    // Ein Kaestchen oder Radio setzen wie per Klick, damit React den Wechsel
    // mitbekommt. Faellt der Klick-Handler aus (z. B. preventDefault), wird
    // der Zustand direkt gesetzt und ein change-Event nachgereicht.
    function checkLikeUser(el) {
        el.click();
        if (!el.checked) {
            el.checked = true;
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    // Einen Snapshot-Wert in das Formular schreiben. Rueckgabe: 'set', 'kept'
    // (stand schon so), 'missing' (kein solches Feld) oder 'novalue' (Radio
    // ohne passende Option).
    function applyFieldValue(root, name, value) {
        const els = Array.prototype.slice.call(root.querySelectorAll(fieldSelector(name)));
        if (!els.length) return 'missing';
        const first = els[0];
        if (first.type === 'radio') {
            const hit = els.filter(function (e) { return e.value === value; })[0];
            if (!hit) return 'novalue';
            if (hit.checked) return 'kept';
            checkLikeUser(hit);
            return 'set';
        }
        if (first.type === 'checkbox') {
            // Im Snapshot stehen nur angehakte Kaestchen (readFormFields); der
            // Wert ist ihr value-Attribut, meist "on".
            const hit = els.filter(function (e) { return e.value === value; })[0] || first;
            if (hit.checked) return 'kept';
            checkLikeUser(hit);
            return 'set';
        }
        if (first.value === value) return 'kept';
        setNativeValue(first, value);
        return 'set';
    }

    /**
     * Traegt rawFields und hiddenFields eines Snapshots in das Formular ein.
     * hiddenFields nur dort, wo das Formular das Feld selbst als Hidden-Feld
     * fuehrt (Preistyp) -- ein sichtbares Feld wird nie aus einem versteckten
     * Wert ueberschrieben. Versteckte Kategorie-Attribute (attributeMap[...])
     * bleiben hier unberuehrt: sie setzt applyAttributeWidgets ueber die
     * Auswahlknoepfe. Ein vorab direkt gesetzter Wert wuerde dort die Pruefung
     * nach dem Klick aushebeln -- das Feld truege den Sollwert dann schon,
     * egal ob der Klick gewirkt hat. Bei Snapshots ohne hiddenFields bleiben
     * Preistyp und Attribute auf dem Standard des Formulars.
     *
     * Rueckgabe: { set, kept, missing, skipped, attributes } -- jeweils
     * Feldnamen; attributes fuellt erst applyAttributeWidgets.
     */
    function applySnapshotToForm(root, snap) {
        const report = { set: [], kept: [], missing: [], skipped: [], attributes: [] };
        const raw = (snap && snap.rawFields) || {};
        const hidden = (snap && snap.hiddenFields) || {};
        Object.keys(raw).forEach(function (name) {
            if (RESTORE_SKIP_FIELD.test(name)) { report.skipped.push(name); return; }
            const r = applyFieldValue(root, name, String(raw[name]));
            report[r === 'novalue' ? 'missing' : r].push(name);
        });
        Object.keys(hidden).forEach(function (name) {
            if (RESTORE_SKIP_FIELD.test(name) || Object.prototype.hasOwnProperty.call(raw, name)) {
                report.skipped.push(name);
                return;
            }
            const el = root.querySelector(fieldSelector(name));
            if (!el || el.type !== 'hidden') { report.missing.push(name); return; }
            if (ATTRIBUTE_FIELD.test(name)) return; // applyAttributeWidgets
            const r = applyFieldValue(root, name, String(hidden[name]));
            report[r].push(name);
        });
        return report;
    }

    // === KATEGORIE-ATTRIBUTE UEBER DIE AUSWAHLKNOEPFE VON KLEINANZEIGEN ===
    // Art, Farbe, Zustand und andere Attribute haengen an einem versteckten
    // Feld, das React kontrolliert: ein direkt gesetzter Wert ueberlebt den
    // naechsten Re-Render nicht. Verlaesslich ist nur
    // der Weg des Nutzers -- Knopf oeffnen, Eintrag waehlen. Zwei Bauarten:
    //  - Listbox: button#<key>[role=combobox] und ul#<key>-menu mit
    //    li[role=option]. Die Eintraege tragen keinen Wert, nur ihren Text; der
    //    Wert ergibt sich aus dem Text (Betten & Wiegen -> betten_wiegen,
    //    Gruen -> gruen). Nach dem Klick wird gegen das versteckte Feld
    //    geprueft, ein Fehlgriff wird zurueckgenommen.
    //  - Dialog (Zustand): button[aria-haspopup=dialog] oeffnet einen Dialog
    //    mit echten Radios (value=new|like_new|ok|...) und "Bestaetigen".
    const ATTRIBUTE_FIELD = /^attributeMap\[([^\]]+)\]$/;
    const ATTRIBUTE_CONFIRM_TEXT = /best[aä]tigen|[uü]bernehmen|speichern|fertig|ausw[aä]hlen/i;
    const ATTRIBUTE_CANCEL_TEXT = /abbrechen|schlie[sß]en/i;
    const WIDGET_WAIT_MS = 1500;
    const WIDGET_SETTLE_MS = 200;

    // Normalisierte Schreibweisen eines Eintrags: einmal mit Umlauten (Farbe:
    // "Gruen" -> gruen), einmal umschrieben (Art: "Schraenke & Kommoden" ->
    // schraenke_kommoden). Kleinanzeigen nutzt beides.
    function labelCandidates(label) {
        const base = String(label || '').trim().toLowerCase().replace(/&/g, ' ');
        const keep = base.replace(/[^a-z0-9äöüß]+/g, '_').replace(/^_+|_+$/g, '');
        const translit = base.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
            .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        return [keep, translit];
    }

    // Passt ein Eintrag zum gesuchten Wert? Verglichen wird mit und ohne
    // Unterstriche; "Weitere …"/"Sonstige …" steht fuer den Sammelwert
    // sonstige/andere/other.
    function optionMatchesValue(label, value) {
        const v = String(value === undefined || value === null ? '' : value).toLowerCase();
        if (!v) return false;
        const flat = v.replace(/_/g, '');
        const hit = labelCandidates(label).some(function (c) {
            return c === v || c.replace(/_/g, '') === flat;
        });
        if (hit) return true;
        return /^(sonstige|sonstiges|andere|other|weitere)$/.test(v) &&
            /^(weitere|sonstige|andere)\b/.test(String(label || '').trim().toLowerCase());
    }

    function attributeKey(name) {
        const m = ATTRIBUTE_FIELD.exec(name);
        return m ? m[1] : null;
    }

    // Nur ein echter Auswahlknopf (type=button), nie irgendein Knopf: Liegt
    // das versteckte Feld direkt im Formular, waere der erste Knopf dort
    // womoeglich "Anzeige aufgeben" -- ein Klick schickte die Anzeige ab.
    // Gesucht wird deshalb nur im eigenen Rahmen des Feldes und nur nach
    // Knoepfen, die eine Auswahl oeffnen (Zustand: aria-haspopup=dialog).
    function isSelectButton(el) {
        return !!el && el.tagName === 'BUTTON' && el.type === 'button';
    }

    function findAttributeButton(hiddenInput, key) {
        const byId = key ? document.getElementById(key) : null;
        if (isSelectButton(byId)) return byId;
        const box = hiddenInput.parentElement;
        if (!box || box.tagName === 'FORM') return null;
        return Array.prototype.slice.call(box.querySelectorAll('button[aria-haspopup], button[role="combobox"]'))
            .filter(isSelectButton)[0] || null;
    }

    function findDialog() {
        return document.querySelector('dialog[open], [role="dialog"]');
    }

    function clickButtonByText(container, re) {
        const btn = Array.prototype.slice.call(container.querySelectorAll('button')).filter(function (b) {
            return re.test((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || ''));
        })[0];
        if (btn) btn.click();
        return !!btn;
    }

    async function selectListboxOption(btn, key, hiddenInput, value) {
        const menuWithOptions = function () {
            const m = document.getElementById(key + '-menu');
            return (m && m.querySelector('[role="option"]')) ? m : null;
        };
        let menu = menuWithOptions();
        if (!menu) {
            btn.click();
            menu = await waitForElement(menuWithOptions, WIDGET_WAIT_MS);
        }
        if (!menu) return 'widget_missing';
        const options = Array.prototype.slice.call(menu.querySelectorAll('[role="option"]'));
        const hit = options.filter(function (o) { return optionMatchesValue(o.textContent, value); })[0];
        if (!hit) {
            if (btn.getAttribute('aria-expanded') === 'true') btn.click();
            return 'no_match';
        }
        hit.click();
        await delay(WIDGET_SETTLE_MS);
        if (hiddenInput.value === value) return 'set';
        // Fehlgriff: zurueck auf den Platzhalter, der Nutzer waehlt selbst.
        if (options[0] && options[0] !== hit) {
            if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
            await delay(WIDGET_SETTLE_MS);
            options[0].click();
        }
        return 'mismatch';
    }

    async function selectDialogOption(btn, hiddenInput, value) {
        btn.click();
        const dlg = await waitForElement(findDialog, WIDGET_WAIT_MS);
        if (!dlg) return 'widget_missing';
        const radio = dlg.querySelector('input[type="radio"][value="' + String(value).replace(/["\\]/g, '\\$&') + '"]');
        if (!radio) {
            clickButtonByText(dlg, ATTRIBUTE_CANCEL_TEXT);
            return 'no_match';
        }
        checkLikeUser(radio);
        clickButtonByText(dlg, ATTRIBUTE_CONFIRM_TEXT);
        await delay(WIDGET_SETTLE_MS);
        return hiddenInput.value === value ? 'set' : 'mismatch';
    }

    /**
     * Traegt die Kategorie-Attribute aus hiddenFields ueber die Auswahlknoepfe
     * ein. Ergaenzt report.set/kept, report.attributes (gesetzt) und
     * report.unmatched ({ name, value, reason }) -- letzteres nennt das Panel
     * zum Waehlen von Hand.
     *
     * Ohne Auswahlknopf:
     *  - Gibt es zum Attribut ein anderes Bedienelement (etwa die Marke als
     *    Eingabefeld mit Vorschlagsliste, input#<key>), wird nichts gesetzt
     *    ('widget_unsupported'). Ein direkt gesetzter Wert haelt dort nicht;
     *    das Panel nennt das Feld zum Eintragen von Hand.
     *  - Gibt es gar kein Bedienelement, ist der direkte Wert der einzige Weg.
     */
    async function applyAttributeWidgets(root, snap, report) {
        report.unmatched = report.unmatched || [];
        const hidden = (snap && snap.hiddenFields) || {};
        const raw = (snap && snap.rawFields) || {};
        const names = Object.keys(hidden).filter(function (n) {
            return ATTRIBUTE_FIELD.test(n) && !RESTORE_SKIP_FIELD.test(n) && !Object.prototype.hasOwnProperty.call(raw, n);
        });
        for (const name of names) {
            const value = String(hidden[name]);
            const input = root.querySelector(fieldSelector(name));
            if (!input || input.type !== 'hidden') continue; // steht schon als missing im Report
            if (input.value === value) { report.kept.push(name); continue; }
            const key = attributeKey(name);
            const btn = findAttributeButton(input, key);
            let outcome;
            if (btn) {
                try {
                    outcome = (btn.getAttribute('aria-haspopup') === 'dialog')
                        ? await selectDialogOption(btn, input, value)
                        : await selectListboxOption(btn, key, input, value);
                } catch (e) {
                    logger.warn('Attribut-Auswahl fehlgeschlagen', { name: name, error: String(e) });
                    outcome = 'error';
                }
            } else if (key && document.getElementById(key)) {
                outcome = 'widget_unsupported';
            } else {
                outcome = applyFieldValue(root, name, value);
            }
            if (outcome === 'set') {
                report.set.push(name);
                report.attributes.push(name);
            } else {
                report.unmatched.push({ name: name, value: value, reason: outcome });
                logger.warn('Attribut nicht zuordenbar', { name: name, value: value, reason: outcome });
            }
        }
        return report;
    }

    function restoreImageFileName(index, mime) {
        const ext = (mime && mime.indexOf('png') >= 0) ? 'png' : 'jpg';
        return 'image_' + String(index + 1).padStart(2, '0') + '.' + ext;
    }

    // Bilder ohne Daten -- Snapshot einer aelteren Version oder ein
    // fehlgeschlagener Download -- werden ueber ihre URL nachgeladen. Der CDN
    // liefert Bilder geloeschter Anzeigen noch eine Weile aus; normalizeImageUrl
    // macht aus einer signierten 96px-Vorschau die volle Aufloesung. Geladen
    // wird nur von img.kleinanzeigen.de: Die Adressen koennen aus einer
    // importierten ZIP stammen, und was dort steht, landet sonst als Bild in
    // der Anzeige.
    async function completeSnapshotImages(images) {
        return mapLimit(images || [], CONFIG.IMAGE_FETCH_CONCURRENCY, async function (img) {
            if (!img || img.blob || !img.url) return img;
            const url = normalizeImageUrl(img.url);
            if (!url) return img;
            try {
                const blob = await fetchAsBlob(url);
                return { url: img.url, blob: blob, mime: blob.type || 'image/jpeg' };
            } catch (e) {
                logger.warn('Bild fuer die Wiederherstellung nicht nachladbar', { error: String(e) });
                return img;
            }
        });
    }

    // Haengt die Bilder an das Datei-Feld des Formulars, wie eine Dateiauswahl
    // oder ein Drop. Reihenfolge = Reihenfolge im Snapshot (erstes Bild =
    // Titelbild). Rueckgabe: { uploaded, total, reason }.
    function applyImagesToForm(root, images) {
        const all = images || [];
        const withData = all.filter(function (i) { return i && i.blob; });
        if (!withData.length) return { uploaded: 0, total: all.length, reason: all.length ? 'no_image_data' : null };
        const input = root.querySelector('input[type="file"]') || document.querySelector('form input[type="file"]');
        if (!input) return { uploaded: 0, total: all.length, reason: 'file_input_missing' };
        if (typeof DataTransfer === 'undefined' || typeof File === 'undefined') {
            return { uploaded: 0, total: all.length, reason: 'datatransfer_unsupported' };
        }
        try {
            const dt = new DataTransfer();
            withData.forEach(function (img, i) {
                dt.items.add(new File([img.blob], restoreImageFileName(i, img.mime), { type: img.mime || 'image/jpeg' }));
            });
            try {
                input.files = dt.files;
            } catch (assignError) {
                // Manche Umgebungen nehmen nur eine echte FileList an; der
                // Eigenschafts-Override stellt die Liste trotzdem bereit.
                Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
            }
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return { uploaded: withData.length, total: all.length, reason: null };
        } catch (e) {
            logger.warn('Bilder konnten nicht an das Datei-Feld uebergeben werden', e);
            return { uploaded: 0, total: all.length, reason: 'file_input_rejected' };
        }
    }

    const RESTORE_IMAGE_REASONS = {
        no_image_data: 'keine Bilddaten in der Sicherung',
        file_input_missing: 'Datei-Feld nicht gefunden',
        datatransfer_unsupported: 'Browser unterstützt die Übergabe nicht',
        file_input_rejected: 'Datei-Feld hat die Bilder abgelehnt'
    };

    // Versandmethoden (shippingOptions[n].id) aus Snapshot und Formular
    // vergleichen. Gesetzt werden sie nicht (siehe RESTORE_SKIP_FIELD); weichen
    // sie ab, nennt das Panel beide Listen. Rueckgabe: null (nichts gesichert
    // oder gleich) oder { saved, form }.
    const SHIPPING_FIELD = /^shippingOptions\[\d+\]\.id$/;

    function compareShippingOptions(root, snap) {
        const hidden = (snap && snap.hiddenFields) || {};
        const saved = Object.keys(hidden).filter(function (n) { return SHIPPING_FIELD.test(n); })
            .map(function (n) { return String(hidden[n]); }).sort();
        if (!saved.length) return null;
        const form = Array.prototype.slice.call(root.querySelectorAll('input[name^="shippingOptions["]'))
            .filter(function (el) { return SHIPPING_FIELD.test(el.name) && el.value; })
            .map(function (el) { return el.value; }).sort();
        if (saved.join('|') === form.join('|')) return null;
        return { saved: saved, form: form };
    }

    const RESTORE_UNMATCHED_REASONS = {
        no_match: 'kein passender Eintrag',
        widget_unsupported: 'Eingabefeld, bitte selbst eintragen',
        widget_missing: 'Auswahl ließ sich nicht öffnen',
        mismatch: 'Auswahl hat nicht gegriffen',
        error: 'Auswahl hat nicht gegriffen'
    };

    // Lesbarer Name eines Attributfelds: attributeMap[kinderzimmermoebel.art] -> art
    function attributeLabel(name) {
        const m = /^attributeMap\[[^.\]]*\.?([^\]]*)\]$/.exec(name);
        return m && m[1] ? m[1] : name;
    }

    // Bleibt stehen, bis der Nutzer sie schliesst -- anders als showNotification.
    // Hier steht, was er vor dem Absenden pruefen soll.
    function showRestorePanel(snap, report, imgReport, shipping) {
        const old = document.getElementById(RESTORE_PANEL_ID);
        if (old) old.remove();

        const panel = document.createElement('div');
        panel.id = RESTORE_PANEL_ID;
        panel.setAttribute('role', 'status');
        panel.setAttribute('aria-live', 'polite');
        panel.style.cssText = [
            'position:fixed', 'bottom:20px', 'right:20px', 'z-index:99999',
            'width:360px', 'max-width:calc(100vw - 40px)', 'padding:12px 14px',
            'background:#fff', 'border:1px solid #d0d0d0', 'border-radius:8px',
            'box-shadow:0 4px 20px rgba(0,0,0,0.25)',
            'font-family:system-ui, sans-serif', 'font-size:13px', 'color:#222', 'line-height:1.5'
        ].join(';');

        const head = document.createElement('div');
        head.style.cssText = 'font-weight:600;margin-bottom:6px;';
        head.textContent = 'Aus Sicherung befüllt: ' + (snap.title || ('Anzeige ' + snap.adId));
        panel.appendChild(head);

        const ul = document.createElement('ul');
        ul.style.cssText = 'margin:0 0 8px 18px;padding:0;';
        const lines = [];
        const taken = report.set.length + report.kept.length;
        lines.push('Felder: ' + taken + ' übernommen' +
            (report.missing.length ? ', ' + report.missing.length + ' nicht gefunden (' +
                report.missing.slice(0, 4).map(attributeLabel).join(', ') + (report.missing.length > 4 ? ', …' : '') + ')' : ''));
        lines.push('Bilder: ' + imgReport.uploaded + ' von ' + imgReport.total +
            (imgReport.reason ? ' (' + (RESTORE_IMAGE_REASONS[imgReport.reason] || imgReport.reason) + ')' : ''));
        if (report.attributes.length) {
            lines.push('Attribute gewählt: ' + report.attributes.map(attributeLabel).join(', ') + ' – bitte kurz gegenprüfen.');
        }
        if (report.unmatched && report.unmatched.length) {
            lines.push('Von Hand wählen: ' + report.unmatched.map(function (u) {
                return attributeLabel(u.name) + ' (' + u.value + ', ' +
                    (RESTORE_UNMATCHED_REASONS[u.reason] || 'nicht gesetzt') + ')';
            }).join('; ') + '.');
        }
        if (shipping) {
            lines.push('Versandmethoden prüfen: gesichert ' + shipping.saved.join(', ') +
                ', im Formular ' + (shipping.form.length ? shipping.form.join(', ') : 'keine') + '.');
        }
        lines.push('Nichts wurde abgeschickt. Formular prüfen und selbst auf "Anzeige aufgeben" klicken.');
        lines.forEach(function (t) {
            const li = document.createElement('li');
            li.textContent = t;
            ul.appendChild(li);
        });
        panel.appendChild(ul);

        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = 'Schließen';
        close.style.cssText = 'padding:4px 10px;border:1px solid #ccc;border-radius:4px;background:#f5f5f5;cursor:pointer;';
        close.onclick = function () { panel.remove(); };
        panel.appendChild(close);

        document.body.appendChild(panel);
    }

    async function restoreFromSnapshot(adId) {
        showLoadingSpinner();
        try {
            const snap = await batchGetSnapshot(adId);
            if (!snap) {
                // Kein Auftrag mehr: sonst wuerde jedes weitere "Anzeige aufgeben"
                // in diesem Tab erneut nach einem Snapshot suchen, den es nicht gibt.
                try { sessionStorage.removeItem(RESTORE_MARKER_KEY); } catch (e) {}
                logger.error('Kein Snapshot fuer die Wiederherstellung gefunden', { adId: adId });
                showNotification('Keine Sicherung mit der ID ' + adId + ' gefunden.', 'error');
                return null;
            }

            await awaitFormReady();
            const root = await waitForElement(findPostAdForm, 10000);
            if (!root) throw new Error('Formular "Anzeige aufgeben" nicht gefunden');

            const report = applySnapshotToForm(root, snap);
            await applyAttributeWidgets(root, snap, report);
            const images = await completeSnapshotImages(snap.images || []);
            const imgReport = applyImagesToForm(root, images);
            const shipping = compareShippingOptions(root, snap);

            // Auftrag erledigt. Ab jetzt wartet nur noch die Bestaetigungs-Seite
            // auf den Nutzer; ein weiteres "Anzeige aufgeben" im selben Tab darf
            // nicht noch einmal befuellt werden.
            try { sessionStorage.removeItem(RESTORE_MARKER_KEY); } catch (e) {}
            writeVorgangMarker(RESTORE_PENDING_KEY, adId);

            logger.log('Formular aus Snapshot befuellt', {
                adId: adId, felder: report.set.length + report.kept.length,
                fehlend: report.missing, bilder: imgReport, versand: shipping
            });
            showRestorePanel(snap, report, imgReport, shipping);
            return { report: report, images: imgReport, shipping: shipping };
        } catch (error) {
            logger.error('Wiederherstellung fehlgeschlagen', error);
            showNotification('Wiederherstellung fehlgeschlagen: ' + error.message, 'error');
            return null;
        } finally {
            showLoadingSpinner(false);
        }
    }

    // Einstieg auf den Seiten "Anzeige aufgeben" (Schritt 1 und 2). Liefert
    // true, wenn ein Wiederherstellungs-Auftrag vorliegt. Ohne Auftrag fasst
    // es das Formular nicht an.
    function handleRestorePages() {
        const fromHash = restoreAdIdFromHash(window.location.hash);
        if (fromHash) writeVorgangMarker(RESTORE_MARKER_KEY, fromHash);
        const adId = fromHash || readVorgangMarker(RESTORE_MARKER_KEY);
        if (!adId) {
            // Schritt 1 ohne Auftrag: Hier beginnt eine andere Anzeige. Ein
            // Pending-Marker einer frueheren Wiederherstellung in diesem Tab
            // gehoert nicht zu ihr -- bliebe er stehen, loeschte die
            // Bestaetigungs-Seite den Snapshot einer Anzeige, die nie
            // abgeschickt wurde. Schritt 2 laesst ihn stehen: dorthin fuehrt
            // auch ein Neuladen des befuellten Formulars.
            if (isPostAdStep1Page()) {
                try { sessionStorage.removeItem(RESTORE_PENDING_KEY); } catch (e) {}
            }
            return false;
        }
        if (isPostAdStep1Page()) {
            // Kategorie unbekannt (Snapshot ohne hiddenFields) oder vom Nutzer
            // zur Wahl gestellt. Der Marker traegt den Auftrag zu Schritt 2.
            showNotification('Wiederherstellung: Kategorie wählen – das Formular wird danach aus der Sicherung befüllt.');
            return true;
        }
        restoreFromSnapshot(adId);
        return true;
    }

    /**
     * Wurzel fuer alle Formular-Lesevorgaenge: das Formular der Anzeige, nicht
     * das ganze Dokument. Sonst landen Felder aus Suchleiste, Newsletter-Box
     * oder Cookie-Bannern im Snapshot. Bevorzugt wird das Formular, in dem das
     * Ad-ID-Feld haengt; erst wenn das nicht aufloesbar ist, wird auf das erste
     * Formular und zuletzt auf das Dokument zurueckgefallen.
     */
    function getAdFormRoot(doc, urlAdId) {
        const d = doc || document;
        const adIdInput = findAdIdInput(d, urlAdId !== undefined ? urlAdId : getUrlAdId());
        if (adIdInput && adIdInput.form) return adIdInput.form;
        return d.querySelector('form') || d;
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

    // Bilder werden wie die Felder bevorzugt im Formular der Anzeige gesucht.
    // Die Begruendung aus getAdFormRoot gilt hier genauso: ein Bild aus einer
    // Empfehlungsliste oder einem Werbeblock hat im Recovery-Snapshot nichts zu
    // suchen, und der Filter auf img.kleinanzeigen.de mit /prod-ads/images/
    // schliesst fremde Anzeigenbilder gerade nicht aus.
    //
    // Zurueckgefallen wird bewusst auf das ganze Dokument, wenn im Formular kein
    // einziges Bild steckt: liegt die Galerie ausserhalb des <form>, waere ein
    // strikter Scope schlimmer als das Problem -- der Snapshot haette dann gar
    // keine Bilder mehr.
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
        const d = doc || document;
        const root = getAdFormRoot(d, urlAdId);
        const ordered = collectImageUrlsFromFields(root);
        if (ordered.length > 0) return ordered;
        const urls = collectImageUrlsIn(root);
        if (urls.length > 0 || root === d) return urls;
        return collectImageUrlsIn(d);
    }

    // Auf groesste Variante normalisieren (rule=$_57.JPG = full size).
    // Die gesamte Query wird ersetzt, nicht nur ein vorhandenes
    // rule=: Die Bearbeiten-Seite liefert Vorschaubilder als
    // ?AccessKeyId=...&jwt=..., wobei das signierte jwt die Groesse
    // auf 96x96 festlegt. Ohne rule= griff die alte Ersetzung nicht,
    // und der Snapshot enthielt nur diese Vorschauen. Die Bild-ID im
    // Pfad liefert mit rule=$_57.JPG ohne jwt die volle Aufloesung.
    // Nebenbei faellt damit das jwt weg -- es landet nie im Snapshot.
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

    // Ohne Cookies: img.kleinanzeigen.de antwortet mit
    // `Access-Control-Allow-Origin: *` und ohne `Access-Control-Allow-Credentials`.
    // Eine Anfrage mit `credentials: 'include'` verwirft der Browser deshalb
    // (CORS), und jedes Bild landete nur als URL-Platzhalter im Snapshot. Der
    // Zugang steht ohnehin in der URL (AccessKeyId/jwt bzw. oeffentliches Bild).
    async function fetchAsBlob(url) {
        const res = await fetchWithTimeout(url, { credentials: 'omit' }, CONFIG.IMAGE_FETCH_TIMEOUT_MS);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return await res.blob();
    }

    /**
     * Wendet `worker` auf alle `items` an, aber hoechstens `limit` davon
     * gleichzeitig, und liefert die Ergebnisse in der REIHENFOLGE DER EINGABE
     * zurueck -- nicht in der Reihenfolge, in der sie fertig wurden.
     *
     * Die Reihenfolge ist hier kein Schoenheitsdetail: Der Index im Array wird
     * im Recovery-ZIP zum Dateinamen (image_01, image_02, ...) und ist damit
     * die Bildreihenfolge der Anzeige. Ein Pool, der Ergebnisse einfach
     * anhaengt, wuerde sie nach Antwortzeit sortieren -- das Titelbild landete
     * dann irgendwo.
     *
     * `worker` darf nicht ablehnen: eine Rejection wuerde die uebrigen
     * Laeufer verwaisen lassen. Aufrufer fangen ihre Fehler selbst ab und
     * geben einen Platzhalter zurueck.
     */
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

    async function buildSnapshot(adId) {
        const ff = readFormFields();
        const urls = collectImageUrls();
        // Parallel statt nacheinander: Der Snapshot liegt im kritischen Pfad
        // VOR dem Speichern-Klick, und eine Anzeige darf bis zu 20 Bilder
        // haben. Sequenziell summierte sich das auf mehrere Sekunden, in denen
        // der Nutzer nur den Spinner sah.
        const images = await mapLimit(urls, CONFIG.IMAGE_FETCH_CONCURRENCY, async function (u) {
            try {
                const blob = await fetchAsBlob(u);
                return { url: u, blob: blob, mime: blob.type || 'image/jpeg' };
            } catch (e) {
                // Ein fehlgeschlagenes Bild darf den Snapshot nicht kippen --
                // der Rest ist immer noch die Rettung. Platzhalter mit URL,
                // damit die Luecke im ZIP nachvollziehbar bleibt.
                logger.warn('Bild-Fetch fehlgeschlagen, speichere nur URL', { url: u, error: String(e) });
                return { url: u, blob: null, mime: null };
            }
        });
        return {
            adId: String(adId),
            capturedAt: Date.now(),
            title: ff.fields.title || '',
            fields: ff.fields,
            rawFields: ff.rawFields,
            hiddenFields: ff.hiddenFields,
            images: images
        };
    }

    async function smartRepublish() {
        const originalId = getUrlAdId();
        const batchMode = isBatchMode();
        // Lifecycle-Marker fuer differenzierte Fehlerklassifikation:
        // wenn nach erfolgreichem Delete etwas schief geht, ist das Datenverlust.
        let phase = 'init';

        try {
            logger.log('Starte Smart-Republish-Prozess', { batchMode: batchMode, originalId: originalId });
            showLoadingSpinner();

            if (!originalId) throw new Error('Keine Anzeigen-ID in URL gefunden');

            // PREFLIGHT: Bevor irgendetwas Destruktives (Loeschung) passiert,
            // muessen Speichern-Button UND adId-Input vorhanden sein. Fehlt eines,
            // wird OHNE Loeschung abgebrochen - so kann das Original nicht verloren
            // gehen, wenn die Seite den Neuanlage-Submit gar nicht durchfuehren
            // koennte.
            let saveBtn = await waitForElement(findSaveButton, 10000);
            let adIdInput = await waitForElement(
                () => findAdIdInput(document, originalId),
                10000
            );
            if (!saveBtn || !adIdInput) {
                const missing = !saveBtn ? 'save_button_missing' : 'adid_input_missing';
                logger.error('Preflight fehlgeschlagen, Abbruch vor Loeschung', { missing: missing });
                if (!adIdInput) {
                    logger.error('adId-Feld nicht auffindbar - Bestandsaufnahme fuer Issue-Meldung',
                        describeAdIdLookup(document, originalId));
                }
                showNotification('Voraussetzung fehlt (' + missing + ') - Abbruch, Original bleibt erhalten.', 'error');
                releaseBusyUi();
                if (batchMode) {
                    batchSetResult(originalId, 'error:precondition_failed:' + missing);
                }
                return;
            }

            // Defensive: alten Result-Key abraeumen, falls ein vorheriger Run
            // crashte und einen Stale-Wert hinterlassen hat.
            if (batchMode) {
                try { localStorage.removeItem('ka-batch-result-' + originalId); } catch (e) {}
            }

            // Snapshot VOR Loeschung speichern (atomar, erst dann weiter). Laeuft
            // in BEIDEN Modi: im manuellen Modus dient er als Sicherung, wird aber
            // nach erfolgreicher Neuanlage auf der Bestaetigungs-Seite wieder
            // geloescht (siehe init()).
            try {
                showNotification('Snapshot wird erstellt...');
                const snap = await buildSnapshot(originalId);
                await batchPutSnapshot(snap);
                phase = 'snapshot_done';
                logger.log('Snapshot gespeichert', { adId: originalId, images: snap.images.length });
            } catch (e) {
                logger.error('Snapshot fehlgeschlagen, Abbruch vor Loeschung', e);
                showNotification('Snapshot fehlgeschlagen - Abbruch', 'error');
                releaseBusyUi();
                if (batchMode) {
                    batchSetResult(originalId, 'error:snapshot_failed:' + (e.message || 'unbekannt'));
                }
                return;
            }

            // REIHENFOLGE: erst anlegen, dann loeschen.
            // Das Original bleibt bestehen, bis der Server die Neuanlage
            // bestaetigt hat; geloescht wird erst auf der Bestaetigungs-Seite.
            // Der schlimmste Fall ist damit ein Duplikat, kein verlorener
            // Datensatz.

            // Erst wenn die Form bedienbar ist, darf neutralisiert und geklickt
            // werden -- im Batch startet dieser Ablauf direkt beim Seitenladen.
            await awaitFormReady();

            // Referenzen koennen durch ein React-Re-Render veraltet sein.
            if (!saveBtn.isConnected) {
                saveBtn = await waitForElement(findSaveButton, 5000);
            }
            if (!adIdInput.isConnected) {
                adIdInput = await waitForElement(() => findAdIdInput(document, originalId), 5000);
            }
            if (!saveBtn || !adIdInput) {
                logger.error('Referenzen vor dem Speichern nicht mehr aufloesbar');
                showNotification('Formular nicht auffindbar - Abbruch, das Original bleibt bestehen.', 'error');
                releaseBusyUi();
                if (batchMode) {
                    batchSetResult(originalId, 'error:save_failed:not_deleted');
                }
                return;
            }

            // Neutralisierung ist Pflicht: nur mit erfolgreich aufgeloestem Input
            // wird der Submit als Neuanlage (statt Bearbeiten) interpretiert.
            logAdIdResolution(adIdInput);
            adIdInput.removeAttribute('name');
            adIdInput.value = '';
            logger.log('adId Input: name-Attribut entfernt und Wert geleert');

            logger.log('Erstelle neue Anzeige (Original bleibt bis zur Bestaetigung bestehen)');
            showNotification('Neue Anzeige wird erstellt (mit allen Bildern)...');

            startPopupDismisser();
            // Marker fuer die Bestaetigungs-Seite in BEIDEN Modi setzen:
            // - Batch: dort wird 'ok' an den Helper gemeldet; der Helper schliesst
            //   den Tab via GM_openInTab.close() und loescht den Snapshot.
            // - Manuell: dort wird der eigene Snapshot wieder aus IndexedDB
            //   geloescht (ka-manual-mode markiert diesen Fall), damit keine
            //   Orphan-Snapshots das Recovery-UI des Helpers als Warnung anzeigen.
            writeVorgangMarker('ka-batch-original-adid', originalId);
            if (!batchMode) {
                try { sessionStorage.setItem('ka-manual-mode', '1'); } catch (e) {}
            }
            // Auftrag an die Bestaetigungs-Seite: DIESE Anzeige loeschen, sobald
            // die neue nachweislich existiert. Ohne diesen Marker wird nichts
            // geloescht -- ein verlorener Marker kostet ein Duplikat, kein Original.
            writeVorgangMarker('ka-delete-after-create', originalId);
            phase = 'save_clicked';
            saveBtn.click();
            startSaveWatchdog();

            // B) Self-Watchdog: steht der Tab nach CONFIG.SAVE_WATCHDOG_TIMEOUT_MS
            // noch auf der Bearbeiten-Seite, hat das Save serverseitig nicht
            // durchgegriffen. Ohne diesen Hinweis wuerde der Helper nur ein
            // generisches Timeout sehen. Bewusst dieselbe Frist wie
            // startSaveWatchdog() oben -- beide beurteilen denselben Vorgang
            // (Klick ohne Navigation), nur meldet der eine an den Nutzer und
            // der andere an den Helper. Zwei getrennte Werte koennten
            // auseinanderlaufen und den Batch anders bewerten als die UI.
            if (batchMode) {
                setTimeout(function () {
                    try {
                        if (isEditPage()) {
                            logger.error('Watchdog: Save scheint nicht navigiert zu haben');
                            // Nicht navigiert heisst: nie bei der Bestaetigungs-Seite
                            // angekommen, also wurde auch nichts geloescht.
                            try { sessionStorage.removeItem('ka-delete-after-create'); } catch (e) {}
                            batchSetResult(originalId, 'error:save_failed:not_deleted');
                        }
                    } catch (e) {}
                }, CONFIG.SAVE_WATCHDOG_TIMEOUT_MS);
            }

        } catch (error) {
            logger.error('Fehler beim Smart-Republish', error);
            showNotification('Fehler: ' + error.message, 'error');
            releaseBusyUi();
            // Kein Datenverlust mehr moeglich: Geloescht wird erst auf der
            // Bestaetigungs-Seite, und dorthin kommt der Ablauf nur, wenn die
            // neue Anzeige existiert. Scheitert hier etwas, steht das
            // Original noch.
            // Die Marker gehoeren in BEIDEN Modi weg, nicht nur im Batch: im
            // manuellen Modus wuerde sie sonst ein spaeterer Vorgang im selben Tab
            // abarbeiten -- Loeschung ohne zugehoerige Neuanlage, dazu die
            // Loeschung des Snapshots.
            try {
                sessionStorage.removeItem('ka-batch-original-adid');
                sessionStorage.removeItem('ka-manual-mode');
                sessionStorage.removeItem('ka-delete-after-create');
            } catch (e) {}
            if (batchMode && originalId) {
                if (phase === 'save_clicked') {
                    batchSetResult(originalId, 'error:save_failed:not_deleted');
                } else {
                    batchSetResult(originalId, 'error:exception:' + (error.message || 'unbekannt'));
                }
            }
        }
    }

    // === TEXTBAUSTEINE ===
    // Vom Nutzer gepflegte Absaetze (z. B. Haftungs- oder Versandhinweis), die
    // per Klick ans Ende der Beschreibung gehaengt werden. Gespeichert in
    // localStorage von www.kleinanzeigen.de, damit Bearbeiten-Seite, "Anzeige
    // aufgeben" und Helper dieselbe Liste sehen. Das Script fuegt nur ein;
    // gespeichert wird die Anzeige vom Nutzer.
    const SNIPPET_STORAGE_KEY = 'ka-textbausteine';
    const SNIPPET_BAR_ID = 'ka-snippet-bar';
    const SNIPPET_DIALOG_ID = 'ka-snippet-dialog';
    // maxlength der Beschreibung auf Bearbeiten-Seite und Schritt 2. Gilt nur,
    // wenn das Feld selbst kein maxlength traegt.
    const DESCRIPTION_MAX_LENGTH = 4000;

    function makeSnippetId() {
        return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    }

    // Liest die Liste; alles, was nicht die Form {id, name, text} hat, faellt
    // weg. Kaputter Speicher ergibt eine leere Liste statt eines Absturzes.
    function loadSnippets() {
        let raw = null;
        try { raw = localStorage.getItem(SNIPPET_STORAGE_KEY); } catch (e) { return []; }
        if (!raw) return [];
        let list;
        try { list = JSON.parse(raw); } catch (e) {
            logger.warn('Textbausteine nicht lesbar, Speicher ignoriert');
            return [];
        }
        if (!Array.isArray(list)) return [];
        return list.filter(function (s) {
            return s && typeof s.id === 'string' && typeof s.name === 'string' &&
                typeof s.text === 'string' && s.text.trim() !== '';
        });
    }

    function saveSnippets(list) {
        try {
            localStorage.setItem(SNIPPET_STORAGE_KEY, JSON.stringify(list));
            return true;
        } catch (e) {
            logger.warn('Textbausteine nicht gespeichert', e);
            return false;
        }
    }

    // Vergleich ohne Rolle fuer Zeilenumbrueche und Leerraum: Kleinanzeigen
    // liefert die Beschreibung mit \r\n zurueck, der Nutzer tippt evtl. mit
    // doppelten Leerzeichen.
    function normalizeSnippetText(s) {
        return String(s).replace(/\s+/g, ' ').trim();
    }

    function descriptionContainsSnippet(description, text) {
        const needle = normalizeSnippetText(text);
        return needle !== '' && normalizeSnippetText(description).indexOf(needle) !== -1;
    }

    // Haengt den Baustein mit einer Leerzeile Abstand an. Leerraum am Ende der
    // Beschreibung faellt weg, damit der Abstand immer gleich aussieht.
    function appendSnippetText(description, text) {
        const base = String(description || '').replace(/\s+$/, '');
        const add = String(text).trim();
        return base ? base + '\n\n' + add : add;
    }

    function findDescriptionField(doc) {
        return (doc || document).querySelector('textarea[name="description"], textarea#ad-description');
    }

    /**
     * Fuegt einen Baustein in die Beschreibung ein.
     * Ergebnis: { status, length?, max? } mit status
     *   'inserted'        eingefuegt
     *   'already_present' Text steht schon drin, nichts geaendert
     *   'too_long'        Ergebnis ueberschritte maxlength, nichts geaendert
     *   'no_field'        keine Beschreibung im Formular
     */
    function insertSnippet(field, snippet) {
        if (!field) return { status: 'no_field' };
        if (descriptionContainsSnippet(field.value, snippet.text)) return { status: 'already_present' };
        const next = appendSnippetText(field.value, snippet.text);
        const max = field.maxLength > 0 ? field.maxLength : DESCRIPTION_MAX_LENGTH;
        if (next.length > max) return { status: 'too_long', length: next.length, max: max };
        setNativeValue(field, next);
        return { status: 'inserted', length: next.length, max: max };
    }

    function insertSnippetWithFeedback(snippet) {
        const field = findDescriptionField(document);
        const r = insertSnippet(field, snippet);
        const name = '"' + snippet.name + '"';
        if (r.status === 'inserted') {
            try {
                field.focus();
                field.setSelectionRange(field.value.length, field.value.length);
                field.scrollTop = field.scrollHeight;
            } catch (e) {}
            showNotification('Textbaustein ' + name + ' eingefügt – Anzeige bitte selbst speichern.', 'success');
        } else if (r.status === 'already_present') {
            showNotification('Textbaustein ' + name + ' steht schon in der Beschreibung.', 'info');
        } else if (r.status === 'too_long') {
            showNotification('Textbaustein ' + name + ' passt nicht: Beschreibung hätte ' + r.length +
                ' von höchstens ' + r.max + ' Zeichen.', 'error');
        } else {
            showNotification('Keine Beschreibung im Formular gefunden.', 'error');
        }
        return r;
    }

    function closeSnippetMenu() {
        const bar = document.getElementById(SNIPPET_BAR_ID);
        if (!bar) return;
        const menu = bar.querySelector('.ka-snippet-menu');
        if (menu) menu.remove();
        const toggle = bar.querySelector('.ka-snippet-toggle');
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }

    function openSnippetMenu() {
        const bar = document.getElementById(SNIPPET_BAR_ID);
        if (!bar) return;
        closeSnippetMenu();
        const snippets = loadSnippets();
        if (!snippets.length) {
            openSnippetManager();
            return;
        }
        const menu = document.createElement('div');
        menu.className = 'ka-snippet-menu';
        menu.setAttribute('role', 'menu');
        snippets.forEach(function (s) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'ka-snippet-item';
            item.setAttribute('role', 'menuitem');
            item.textContent = s.name;
            item.title = s.text.length > 200 ? s.text.slice(0, 200) + ' …' : s.text;
            item.onclick = function (e) {
                e.preventDefault();
                closeSnippetMenu();
                insertSnippetWithFeedback(s);
            };
            menu.appendChild(item);
        });
        const manage = document.createElement('button');
        manage.type = 'button';
        manage.className = 'ka-snippet-item ka-snippet-manage';
        manage.setAttribute('role', 'menuitem');
        manage.textContent = 'Verwalten …';
        manage.onclick = function (e) {
            e.preventDefault();
            closeSnippetMenu();
            openSnippetManager();
        };
        menu.appendChild(manage);
        bar.appendChild(menu);
        bar.querySelector('.ka-snippet-toggle').setAttribute('aria-expanded', 'true');
        const first = menu.querySelector('button');
        if (first) first.focus();
    }

    function createSnippetBar() {
        if (document.getElementById(SNIPPET_BAR_ID)) return;
        ensureStyles();
        const bar = document.createElement('div');
        bar.id = SNIPPET_BAR_ID;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'ka-snippet-toggle';
        toggle.textContent = 'Textbaustein ▾';
        toggle.title = 'Gespeicherten Absatz ans Ende der Beschreibung anhängen';
        toggle.setAttribute('aria-haspopup', 'menu');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.onclick = function (e) {
            e.preventDefault();
            if (bar.querySelector('.ka-snippet-menu')) closeSnippetMenu();
            else openSnippetMenu();
        };
        bar.appendChild(toggle);
        bar.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') { closeSnippetMenu(); toggle.focus(); }
        });
        document.addEventListener('click', function (e) {
            const current = document.getElementById(SNIPPET_BAR_ID);
            if (current && !current.contains(e.target)) closeSnippetMenu();
        });
        document.body.appendChild(bar);
    }

    // Bearbeitet eine Arbeitskopie der Liste; gespeichert wird erst mit
    // "Speichern". Eintraege ohne Text fallen beim Speichern weg, ein leerer
    // Name wird durch "Baustein N" ersetzt.
    function openSnippetManager() {
        const old = document.getElementById(SNIPPET_DIALOG_ID);
        if (old) old.remove();
        ensureStyles();
        const opener = document.activeElement;
        let draft = loadSnippets().map(function (s) { return { id: s.id, name: s.name, text: s.text }; });

        const overlay = document.createElement('div');
        overlay.id = SNIPPET_DIALOG_ID;
        const dlg = document.createElement('div');
        dlg.className = 'ka-snippet-dialog';
        dlg.setAttribute('role', 'dialog');
        dlg.setAttribute('aria-modal', 'true');
        dlg.setAttribute('aria-labelledby', 'ka-snippet-dialog-title');
        overlay.appendChild(dlg);

        const h = document.createElement('h2');
        h.id = 'ka-snippet-dialog-title';
        h.textContent = 'Textbausteine';
        dlg.appendChild(h);

        const hint = document.createElement('p');
        hint.className = 'ka-snippet-hint';
        hint.textContent = 'Ein Klick auf einen Baustein hängt den Text mit einer Leerzeile ans Ende der ' +
            'Beschreibung. Steht der Text schon drin, passiert nichts. Gespeichert werden die Bausteine ' +
            'nur in diesem Browser.';
        dlg.appendChild(hint);

        const list = document.createElement('div');
        list.className = 'ka-snippet-list';
        dlg.appendChild(list);

        function render(focusLast) {
            list.textContent = '';
            if (!draft.length) {
                const empty = document.createElement('p');
                empty.className = 'ka-snippet-hint';
                empty.textContent = 'Noch keine Textbausteine.';
                list.appendChild(empty);
            }
            draft.forEach(function (s, i) {
                const row = document.createElement('div');
                row.className = 'ka-snippet-row';
                const nameLabel = document.createElement('label');
                nameLabel.textContent = 'Name';
                const name = document.createElement('input');
                name.type = 'text';
                name.className = 'ka-snippet-name';
                name.maxLength = 60;
                name.value = s.name;
                name.placeholder = 'z. B. Privatverkauf';
                name.oninput = function () { s.name = name.value; };
                nameLabel.appendChild(name);
                const textLabel = document.createElement('label');
                textLabel.textContent = 'Text';
                const text = document.createElement('textarea');
                text.className = 'ka-snippet-text';
                text.rows = 4;
                text.maxLength = DESCRIPTION_MAX_LENGTH;
                text.value = s.text;
                text.oninput = function () { s.text = text.value; };
                textLabel.appendChild(text);
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'ka-snippet-del';
                del.textContent = 'Entfernen';
                del.setAttribute('aria-label', 'Textbaustein ' + (s.name || (i + 1)) + ' entfernen');
                del.onclick = function () { draft.splice(i, 1); render(false); };
                row.appendChild(nameLabel);
                row.appendChild(textLabel);
                row.appendChild(del);
                list.appendChild(row);
            });
            if (focusLast) {
                const names = list.querySelectorAll('.ka-snippet-name');
                if (names.length) names[names.length - 1].focus();
            }
        }

        const actions = document.createElement('div');
        actions.className = 'ka-snippet-actions';
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'ka-snippet-add';
        add.textContent = 'Baustein hinzufügen';
        add.onclick = function () {
            draft.push({ id: makeSnippetId(), name: '', text: '' });
            render(true);
        };
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'ka-snippet-cancel';
        cancel.textContent = 'Abbrechen';
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'ka-snippet-save';
        save.textContent = 'Speichern';
        actions.appendChild(add);
        actions.appendChild(cancel);
        actions.appendChild(save);
        dlg.appendChild(actions);

        function close() {
            overlay.remove();
            if (opener && typeof opener.focus === 'function') { try { opener.focus(); } catch (e) {} }
        }
        cancel.onclick = close;
        save.onclick = function () {
            const cleaned = [];
            draft.forEach(function (s) {
                if (String(s.text).trim() === '') return;
                cleaned.push({
                    id: s.id,
                    name: String(s.name).trim() || ('Baustein ' + (cleaned.length + 1)),
                    text: String(s.text).trim()
                });
            });
            if (!saveSnippets(cleaned)) {
                showNotification('Textbausteine konnten nicht gespeichert werden.', 'error');
                return;
            }
            close();
            showNotification(cleaned.length + ' Textbaustein(e) gespeichert.', 'success');
        };
        overlay.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') { e.stopPropagation(); close(); }
        });
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) close();
        });

        if (!draft.length) draft.push({ id: makeSnippetId(), name: '', text: '' });
        render(false);
        document.body.appendChild(overlay);
        const firstField = dlg.querySelector('input, textarea');
        if (firstField) firstField.focus();
        return overlay;
    }

    // === TEXTBAUSTEIN PER AUFTRAG (Helper, #kaText=<id>) ===
    // Der Helper oeffnet die Bearbeiten-Seite mit #kaText=<Baustein-ID>. Das
    // Script haengt den Baustein an und speichert. Gespeichert wird die
    // BESTEHENDE Anzeige: das adId-Feld bleibt unangetastet. Ergebnis per
    // localStorage ka-text-result-<adId>; 'ok' schreibt erst die Bestaetigung
    // der Bearbeitung (edited=true, passende adId).
    const TEXT_HASH_PREFIX = '#kaText=';
    const TEXT_MARKER_KEY = 'ka-text-adid';
    const LS_TEXT_RESULT_PREFIX = 'ka-text-result-';

    function textSnippetIdFromHash(hash) {
        if (!hash || hash.indexOf(TEXT_HASH_PREFIX) !== 0) return null;
        let id = hash.slice(TEXT_HASH_PREFIX.length);
        try { id = decodeURIComponent(id); } catch (e) { return null; }
        return /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : null;
    }

    function setTextResult(adId, value) {
        try { localStorage.setItem(LS_TEXT_RESULT_PREFIX + adId, value); }
        catch (e) { logger.warn('localStorage write fehlgeschlagen', e); }
    }

    async function insertSnippetAndSave(snippetId) {
        const adId = getUrlAdId();
        if (!adId) {
            logger.error('Textbaustein-Auftrag ohne adId in der Adresse');
            return;
        }
        const fail = function (value, message) {
            logger.error('Textbaustein nicht gespeichert', { adId: adId, result: value });
            setTextResult(adId, value);
            showLoadingSpinner(false);
            showNotification(message, 'error');
        };
        try {
            try { localStorage.removeItem(LS_TEXT_RESULT_PREFIX + adId); } catch (e) {}
            const snippet = loadSnippets().filter(function (s) { return s.id === snippetId; })[0];
            if (!snippet) return fail('error:snippet_missing', 'Textbaustein nicht gefunden.');

            showLoadingSpinner();
            let saveBtn = await waitForElement(findSaveButton, 10000);
            if (!saveBtn) return fail('error:precondition_failed:save_button_missing', 'Speichern-Knopf nicht gefunden.');
            let field = await waitForElement(function () { return findDescriptionField(document); }, 10000);
            if (!field) return fail('error:precondition_failed:description_missing', 'Beschreibung nicht gefunden.');

            await awaitFormReady();
            if (!saveBtn.isConnected) saveBtn = await waitForElement(findSaveButton, 5000);
            if (!field.isConnected) field = await waitForElement(function () { return findDescriptionField(document); }, 5000);
            if (!saveBtn || !field) return fail('error:precondition_failed:form_gone', 'Formular nach dem Laden nicht auffindbar.');

            // Ohne adId-Feld mit dieser ID waere das Speichern eine Neuanlage.
            const idInput = findAdIdInput(document, adId);
            if (!idInput || idInput.value !== adId || !idInput.getAttribute('name')) {
                logger.error('adId-Feld fehlt', describeAdIdLookup(document, adId));
                return fail('error:precondition_failed:adid_input_missing', 'adId-Feld fehlt - nichts gespeichert.');
            }

            const r = insertSnippet(field, snippet);
            if (r.status === 'already_present') {
                showLoadingSpinner(false);
                setTextResult(adId, 'ok:already_present');
                return;
            }
            if (r.status === 'too_long') return fail('error:too_long:' + r.length, 'Beschreibung wäre zu lang (' + r.length + ' von ' + r.max + ' Zeichen).');
            if (r.status !== 'inserted') return fail('error:precondition_failed:description_missing', 'Beschreibung nicht gefunden.');

            // Ein Re-Render direkt nach dem Setzen darf den Text nicht
            // verworfen haben; sonst wuerde ohne ihn gespeichert.
            await delay(CONFIG.TEXT_SETTLE_MS);
            const current = findDescriptionField(document);
            if (!current || !descriptionContainsSnippet(current.value, snippet.text)) {
                return fail('error:insert_lost', 'Eingefügter Text wurde vom Formular verworfen - nichts gespeichert.');
            }
            if (!saveBtn.isConnected) saveBtn = findSaveButton();
            if (!saveBtn) return fail('error:precondition_failed:save_button_missing', 'Speichern-Knopf nicht gefunden.');

            writeVorgangMarker(TEXT_MARKER_KEY, adId);
            startPopupDismisser();
            logger.log('Textbaustein eingefuegt, speichere', { adId: adId, laenge: r.length });
            saveBtn.click();
            setTimeout(function () {
                if (!isEditPage()) return;
                try { sessionStorage.removeItem(TEXT_MARKER_KEY); } catch (e) {}
                fail('error:save_failed', 'Speichern scheint fehlgeschlagen - bitte Seite prüfen.');
            }, CONFIG.SAVE_WATCHDOG_TIMEOUT_MS);
        } catch (e) {
            try { sessionStorage.removeItem(TEXT_MARKER_KEY); } catch (e2) {}
            fail('error:exception:' + (e && e.message ? e.message : String(e)), 'Fehler: ' + (e && e.message ? e.message : e));
        }
    }

    // Bestaetigungs-Seite: gehoert sie zum Textbaustein-Auftrag dieses Tabs?
    // 'ok' nur bei Bestaetigung einer Bearbeitung derselben Anzeige.
    function reportTextResultOnConfirmation() {
        const adId = readVorgangMarker(TEXT_MARKER_KEY);
        if (!adId) return;
        try { sessionStorage.removeItem(TEXT_MARKER_KEY); } catch (e) {}
        const ok = isEditConfirmation(document, window.location.search) &&
            isConfirmationContent(document) && getUrlAdId() === adId;
        setTextResult(adId, ok ? 'ok' : 'error:save_unconfirmed');
        logger.log('Textbaustein-Auftrag: Bestaetigungs-Seite', { adId: adId, ok: ok });
    }

    // === BUTTONS ERSTELLEN (Floating Toolbar, außerhalb React-DOM) ===
    let buttonCreateRetries = 0;
    const TOOLBAR_ID = 'ka-floating-toolbar';

    function createButtons() {
        if (document.getElementById(TOOLBAR_ID)) return;

        const form = document.querySelector('form');
        if (!form) {
            if (buttonCreateRetries < CONFIG.MAX_BUTTON_RETRIES) {
                buttonCreateRetries++;
                const waitTime = getExponentialBackoffWait(buttonCreateRetries);
                logger.log(`Submit-Button nicht gefunden, Versuch ${buttonCreateRetries}/${CONFIG.MAX_BUTTON_RETRIES}`);
                setTimeout(createButtons, waitTime);
            } else {
                logger.error('Button-Erstellung fehlgeschlagen');
            }
            return;
        }

        logger.log('Erstelle Floating-Toolbar');
        ensureStyles();

        const toolbar = document.createElement('div');
        toolbar.id = TOOLBAR_ID;
        toolbar.setAttribute('role', 'toolbar');
        toolbar.setAttribute('aria-label', 'Anzeige duplizieren oder neu einstellen');
        toolbar.style.cssText = [
            'position:fixed',
            'bottom:20px',
            'right:20px',
            'z-index:99999',
            'display:flex',
            'gap:8px',
            'padding:12px',
            'background:white',
            'border-radius:8px',
            'box-shadow:0 4px 20px rgba(0,0,0,0.25)'
        ].join(';');

        const dupButton = document.createElement('button');
        dupButton.type = 'button';
        dupButton.className = 'ka-duplicate-btn';
        dupButton.textContent = 'Duplizieren';
        dupButton.title = 'Erstellt eine Kopie, Original bleibt erhalten';
        // title allein wird von Screenreadern nicht zuverlaessig vorgelesen;
        // aria-label traegt die Konsequenz des Klicks, nicht nur den Namen.
        dupButton.setAttribute('aria-label', 'Anzeige duplizieren - erstellt eine Kopie, das Original bleibt erhalten');

        const smartButton = document.createElement('button');
        smartButton.type = 'button';
        smartButton.className = 'ka-smart-btn';
        smartButton.textContent = 'Smart neu einstellen';
        smartButton.title = 'Löscht Original und erstellt neue Anzeige';
        smartButton.setAttribute('aria-label', 'Smart neu einstellen - löscht das Original und erstellt eine neue Anzeige');

        dupButton.onclick = (e) => {
            e.preventDefault();
            dupButton.disabled = true;
            smartButton.disabled = true;
            duplicateAd();
        };

        smartButton.onclick = (e) => {
            e.preventDefault();
            if (confirm('Original-Anzeige wird gelöscht und als neue Anzeige eingestellt.\n\nAlle Bilder bleiben erhalten.\n\nFortfahren?')) {
                dupButton.disabled = true;
                smartButton.disabled = true;
                smartRepublish();
            }
        };

        toolbar.appendChild(dupButton);
        toolbar.appendChild(smartButton);
        document.body.appendChild(toolbar);

        logger.log('Floating-Toolbar erstellt');
        showNotification('Duplikations-Buttons bereit!', 'success');
    }

    // Unter der Adresse der Bestaetigungs-Seite liefert Kleinanzeigen auch eine
    // Fehlerseite (HTTP 500, Titel "Fehler | 400", H1 "Fehler [400]", kein
    // <main>). `.outcomebox-error` taugt nicht: die echte Bestaetigung enthaelt
    // sie als versteckten Browser-Hinweis (#browser-unsupported-warning).
    // Nur der Inhalt beweist, dass die neue Anzeige existiert.
    function isConfirmationContent(doc) {
        const headings = Array.prototype.slice.call(doc.querySelectorAll('h1'));
        if (/^\s*fehler/i.test(doc.title) ||
            headings.some(function (h) { return /^\s*fehler/i.test(h.textContent); })) return false;
        return !!doc.querySelector('#pstad-cnfrm-contentbx, main h1');
    }

    // Nach dem Speichern einer BEARBEITETEN Anzeige fuehrt Kleinanzeigen auf
    // dieselbe Adresse, mit edited=true und dem Titel "Deine Aenderungen gehen
    // bald online"; vom Server kommt main h1 "Aenderungen werden gespeichert
    // ...". isConfirmationContent() haelt das fuer eine Neuanlage. Die Seite
    // beweist aber nur die Bearbeitung einer bestehenden Anzeige.
    function isEditConfirmation(doc, search) {
        try {
            if (new URLSearchParams(search || '').get('edited') === 'true') return true;
        } catch (e) {}
        if (/deine\s+änderungen/i.test(doc.title)) return true;
        return Array.prototype.some.call(doc.querySelectorAll('main h1'), function (h) {
            return /änderungen\s+werden\s+gespeichert|deine\s+änderungen/i.test(h.textContent);
        });
    }

    // Keine bestaetigte Neuanlage: nichts loeschen, Snapshots unangetastet.
    // Duplikat und Wiederherstellung werden nicht als erledigt gemeldet; der
    // Pending-Marker der Wiederherstellung bleibt stehen.
    // editConfirmation: Seite bestaetigt eine Bearbeitung. Ohne offenen
    // Auftrag ist das der Normalfall und kein Fehler.
    function handleUnconfirmedCreation(editConfirmation) {
        const origAdId = readVorgangMarker('ka-batch-original-adid');
        const manualMode = sessionStorage.getItem('ka-manual-mode') === '1';
        const hadTask = !!(origAdId || readVorgangMarker('ka-delete-after-create'));
        try {
            sessionStorage.removeItem('ka-duplicate-adid');
            sessionStorage.removeItem('ka-batch-original-adid');
            sessionStorage.removeItem('ka-manual-mode');
            sessionStorage.removeItem('ka-delete-after-create');
        } catch (e) {}
        if (!editConfirmation || hadTask) {
            logger.error('Bestaetigungs-Seite ohne Bestaetigung einer Neuanlage, nichts geloescht', { titel: document.title });
        }
        if (hadTask) {
            showNotification('Neue Anzeige nicht bestätigt - das Original wurde nicht gelöscht. Bitte "Meine Anzeigen" prüfen.', 'error');
        }
        if (origAdId && !manualMode) batchSetResult(origAdId, 'error:create_unconfirmed:not_deleted');
    }

    /**
     * Bestaetigungs-Seite nach erfolgreicher Neuanlage.
     *
     * Zeigt die Seite die Bestaetigung (isConfirmationContent), existiert die
     * neue Anzeige serverseitig. Deshalb faellt hier die Loeschung des
     * Originals -- und nur hier. Fehlt der Marker, wird nichts geloescht.
     */
    async function handleConfirmationPage() {
        try {
            reportTextResultOnConfirmation();
            if (isEditConfirmation(document, window.location.search)) {
                logger.log('Bestaetigung einer Bearbeitung, keine Neuanlage');
                handleUnconfirmedCreation(true);
                return;
            }
            if (!isConfirmationContent(document)) {
                handleUnconfirmedCreation();
                return;
            }

            // Duplikat via Helper: 'ok' signalisieren, damit der Helper den
            // Worker-Tab schliesst (kein Original zu loeschen, kein Snapshot).
            const dupAdId = sessionStorage.getItem('ka-duplicate-adid');
            if (dupAdId) {
                sessionStorage.removeItem('ka-duplicate-adid');
                logger.log('Bestaetigungs-Seite (Duplikat) erreicht, signalisiere ok an Helper', { dupAdId: dupAdId });
                try { localStorage.setItem('ka-duplicate-result-' + dupAdId, 'ok'); } catch (e) {}
            }

            // Wiederherstellung: Diese Seite beweist, dass die Anzeige aus dem
            // Snapshot wieder existiert. Erst jetzt darf der Snapshot weg; der
            // Helper erfaehrt es ueber den Result-Key und raeumt seine Liste auf.
            const restoredAdId = readVorgangMarker(RESTORE_PENDING_KEY, CONFIG.RESTORE_PENDING_MAX_AGE_MS);
            if (restoredAdId) {
                try { sessionStorage.removeItem(RESTORE_PENDING_KEY); } catch (e) {}
                logger.log('Bestaetigungs-Seite (Wiederherstellung) erreicht, loesche Snapshot', { adId: restoredAdId });
                try {
                    await batchDeleteSnapshot(restoredAdId);
                } catch (e) {
                    logger.warn('Snapshot-Loeschung nach Wiederherstellung fehlgeschlagen', e);
                }
                try { localStorage.setItem(LS_RESTORE_RESULT_PREFIX + restoredAdId, 'ok'); } catch (e) {}
            }

            // Abgelaufene Marker liefern null: dann gehoert diese
            // Bestaetigungs-Seite zu einem anderen Vorgang als der, der die
            // Marker gesetzt hat -- es wird nichts geloescht und nichts gemeldet.
            const origAdId = readVorgangMarker('ka-batch-original-adid');
            const manualMode = sessionStorage.getItem('ka-manual-mode') === '1';
            const deleteTarget = readVorgangMarker('ka-delete-after-create');

            // Marker sofort abraeumen: Ein Reload dieser Seite darf nicht ein
            // zweites Mal loeschen.
            try {
                sessionStorage.removeItem('ka-batch-original-adid');
                sessionStorage.removeItem('ka-manual-mode');
                sessionStorage.removeItem('ka-delete-after-create');
            } catch (e) {}

            let deleteFailed = false;
            if (deleteTarget) {
                logger.log('Neue Anzeige bestaetigt, loesche jetzt das Original', { adId: deleteTarget });
                showNotification('Neue Anzeige steht - Original wird gelöscht...');
                try {
                    await delay(CONFIG.DELETE_WAIT_AFTER_CREATE_MS);
                    await deleteAd(deleteTarget);
                    logger.log('Original geloescht', { adId: deleteTarget });
                } catch (e) {
                    // Kein Datenverlust, aber ein Duplikat: die neue Anzeige
                    // steht, das Original ebenfalls. Das muss der Nutzer wissen.
                    deleteFailed = true;
                    logger.error('Original konnte nach der Neuanlage nicht geloescht werden', e);
                    showNotification('Neue Anzeige steht, aber das Original blieb bestehen - bitte manuell löschen.', 'error');
                }
            }

            if (origAdId) {
                if (manualMode) {
                    // Manueller Modus: kein Helper beteiligt. Den eigenen
                    // Snapshot wieder abraeumen, damit keine Orphan-Snapshots
                    // das Recovery-UI des Helpers spaeter als Warnung anzeigen.
                    logger.log('Bestaetigungs-Seite (manuell) erreicht, loesche eigenen Snapshot', { origAdId: origAdId });
                    batchDeleteSnapshot(origAdId).catch(function (e) {
                        logger.warn('Snapshot-Loeschung (manuell) fehlgeschlagen', e);
                    });
                } else {
                    const value = deleteFailed ? 'ok:delete_failed' : 'ok';
                    logger.log('Bestaetigungs-Seite erreicht, signalisiere an Helper', { origAdId: origAdId, value: value });
                    try { localStorage.setItem('ka-batch-result-' + origAdId, value); } catch (e) {}
                }
            }
        } catch (e) {
            logger.warn('Bestaetigungs-Seite Hook fehlgeschlagen', e);
        }
    }

    // === INITIALISIERUNG ===
    function init() {
        logger.log('UserScript initialisiert (v' + SCRIPT_VERSION + ')');

        // Der Werbeblocker ist das Einzige, was auf JEDER Seite laeuft.
        injectSiteAdBlockerStyles();

        // Wenn wir auf der Bestaetigungs-Seite gelandet sind: Hier steht fest,
        // dass die neue Anzeige existiert -- erst jetzt wird das Original
        // geloescht und das Ergebnis an den Helper gemeldet.
        if (window.location.pathname.indexOf('/p-anzeige-aufgeben-bestaetigung.html') === 0) {
            handleConfirmationPage();
            return;
        }

        // "Anzeige aufgeben" (Schritt 1 und 2): Wiederherstellung nur mit
        // Auftrag -- Hash #kaRestore=<adId> oder Marker aus Schritt 1. Schritt 2
        // bekommt immer die Textbaustein-Leiste; sie liegt ausserhalb des
        // Formulars und aendert nichts ohne Klick.
        if (isPostAdStep1Page() || isPostAdStep2Page()) {
            const onReady = function () {
                handleRestorePages();
                if (isPostAdStep2Page()) createSnippetBar();
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', onReady);
            } else {
                onReady();
            }
            return;
        }

        // Ab hier nur noch die Bearbeiten-Seite. Auf allen uebrigen Seiten der
        // Domain bleibt es beim Werbeblocker oben -- keine Buttons, keine
        // Observer, kein Zugriff auf Formulare.
        if (!isEditPage()) {
            return;
        }

        // Banner-Blocker sofort injizieren
        injectBannerBlockerStyles();

        function startOrRepublish() {
            const hash = window.location.hash;
            if (hash === '#smartRepublish') {
                logger.log('Smart Republish via Helper erkannt');
                smartRepublish();
            } else if (hash === '#duplicate') {
                logger.log('Duplizieren via Helper erkannt');
                duplicateAd();
            } else if (textSnippetIdFromHash(hash)) {
                logger.log('Textbaustein-Auftrag via Helper erkannt');
                insertSnippetAndSave(textSnippetIdFromHash(hash));
            } else {
                createButtons();
                createSnippetBar();
            }
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', startOrRepublish);
        } else {
            startOrRepublish();
        }
    }

    // Test-Exports: nur in Node (Vitest) aktiv, im Browser wirkungslos.
    // Strenge Umgebungspruefung, damit eine Website mit globalem `module`
    // das Script nicht versehentlich deaktivieren kann.
    if (typeof module !== 'undefined' && module.exports &&
        typeof process !== 'undefined' && process.versions && process.versions.node) {
        module.exports = {
            CONFIG, getExponentialBackoffWait, readFormFields, getAdFormRoot, collectImageUrls, fetchAsBlob,
            injectSiteAdBlockerStyles,
            handleConfirmationPage, isConfirmationContent, isEditConfirmation,
            deleteAd, resolveCsrfToken,
            startSaveWatchdog,
            writeVorgangMarker, readVorgangMarker,
            awaitFormReady,
            waitUntilPageLoaded,
            findAdIdInput, describeAdIdLookup, describeAdIdResolution, getUrlAdId,
            mapLimit, buildSnapshot,
            batchPutSnapshot, batchGetSnapshot, batchDeleteSnapshot,
            POST_AD_STEP1_PATH, POST_AD_STEP2_PATH, RESTORE_HASH_PREFIX,
            RESTORE_MARKER_KEY, RESTORE_PENDING_KEY, LS_RESTORE_RESULT_PREFIX, RESTORE_PANEL_ID,
            RESTORE_SKIP_FIELD, isPostAdStep1Page, isPostAdStep2Page, restoreAdIdFromHash,
            findPostAdForm, applyFieldValue, applySnapshotToForm, completeSnapshotImages,
            labelCandidates, optionMatchesValue, applyAttributeWidgets, findAttributeButton,
            compareShippingOptions,
            applyImagesToForm, restoreFromSnapshot, handleRestorePages,
            smartRepublish, duplicateAd, findSaveButton, init, startPopupDismisser,
            injectBannerBlockerStyles, isBatchMode,
            SNIPPET_STORAGE_KEY, SNIPPET_BAR_ID, SNIPPET_DIALOG_ID, DESCRIPTION_MAX_LENGTH,
            loadSnippets, saveSnippets, descriptionContainsSnippet, appendSnippetText,
            findDescriptionField, insertSnippet, insertSnippetWithFeedback,
            createSnippetBar, openSnippetMenu, closeSnippetMenu, openSnippetManager,
            TEXT_HASH_PREFIX, TEXT_MARKER_KEY, LS_TEXT_RESULT_PREFIX,
            textSnippetIdFromHash, insertSnippetAndSave, reportTextResultOnConfirmation
        };
        return; // im Test-Kontext keine Initialisierung/Timer
    }

    // Start
    init();

})();
