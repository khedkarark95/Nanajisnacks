# Nanaji Snacks Corner POS: PWA Install Package

## Included
- `index.html`: Existing POS app with PWA install lifecycle and browser-specific install help.
- `manifest.json`: Install metadata for Android and Windows.
- `sw.js`: Offline app-shell caching. It does not touch IndexedDB or business records.
- `icons/`: 192px, 512px and maskable 512px PNG icons.

## Deploy (required)
PWA installation does not work from `file://`. Host this folder at the website root over HTTPS.
Keep these paths together:
- `/index.html`
- `/manifest.json`
- `/sw.js`
- `/icons/icon-192.png`
- `/icons/icon-512.png`
- `/icons/icon-maskable-512.png`

Serve `sw.js` as JavaScript (`Content-Type: application/javascript`) and ensure it is not blocked by authentication or a redirect to an HTML login page. The app should be served from the same origin and service-worker scope.

## Install
### Android
1. Open the HTTPS URL in current Google Chrome.
2. Wait for the page to finish loading, then use the `+ Install App` button or Chrome menu > Install app / Add to Home screen.
3. Launch Nanaji POS from the home screen.

### Windows 10/11
1. Open the HTTPS URL in current Microsoft Edge or Google Chrome.
2. Use the install icon in the address bar, or the app's `+ Install App` button.
3. Confirm installation. Launch it from Start menu.

## Data safety notes
- Existing IndexedDB stores and app data structures are unchanged.
- The service worker caches only the app shell and icons. It never accesses, clears, or migrates POS business data.
- Browser storage remains device/browser-specific. Installing the PWA does not sync data between Android and Windows.
- Continue taking the app's existing JSON backups. Persistent storage is requested on supported browsers, but the browser may decline it.
- Before replacing an existing hosted app, download a full JSON backup from Backup & Restore.

## Validation checklist
- HTTPS URL (not `file://`).
- `manifest.json` and icons return HTTP 200.
- `sw.js` returns HTTP 200 with JavaScript MIME type.
- DevTools > Application > Manifest reports no installability errors.
- DevTools > Application > Service Workers shows the worker activated.
- Verify install and offline reload on Android Chrome and Windows Edge/Chrome.


## WhatsApp bill sharing
- In the bill preview, tap `Print / Save PDF` and save the receipt as a PDF.
- Tap `WhatsApp Share`, enter the customer's WhatsApp number, and the app opens the chat with a prefilled bill summary.
- In WhatsApp, tap Attach > Document, select the saved PDF, then Send.
- The browser cannot silently attach a generated PDF to WhatsApp. The customer must confirm sending and attach the saved PDF.
