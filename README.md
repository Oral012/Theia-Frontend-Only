# theia-browser-only-poc

Browser-only Eclipse Theia IDE (`"target": "browser-only"`) for Flutter Web, using OPFS storage and DartPad's client-side compiler and language server.

## Requirements

- Node.js 20+ (used for building and local static preview; the built `lib/frontend/` output is static)
- npm
- Dart SDK 3.14+ (used to compile `dartpad-bridge/`)
- A local copy of `flutter_sdk/` (excluded from git because `flutter_web.js` is 123.78 MB)

## Setup

1. Install npm packages:

   ```bash
   npm install
   ```

2. Fetch Dart dependencies for the bridge:

   ```bash
   cd dartpad-bridge
   dart pub get
   cd ..
   ```

3. Build the extension, Theia frontend bundle, and DartPad bridge:

   ```bash
   npm run build:prod
   ```

   Use `build:prod`; dev mode with DevTools open can hit browser out-of-memory errors.

4. Copy your `flutter_sdk` bundle into `lib/frontend/flutter_sdk/` so `worker.js`, `worker.wasm`, `sdk.tar`, `dart_sdk.js`, and `flutter_web.js` are served from `/flutter_sdk/`.

5. Serve `lib/frontend/` on port 3001 (avoid `http-server`, which crashes when reading `sdk.tar`):

   ```bash
   npm run preview
   ```

   This runs `npx --yes serve lib/frontend -l 3001`.

6. Open `http://localhost:3001` in Chrome or Brave. OPFS requires `localhost` or HTTPS.

## Project structure

```text
theia-browser-only-poc/
├── dartpad-bridge/           # Dart wrapper around package:dartpad compiled to dartpad_bridge.js
├── flutter-browser-runner/   # Frontend-only Theia extension (syntax, LSP, OPFS seed, preview, toolbar)
├── lib/frontend/             # Generated production bundle and flutter_sdk/ (ignored in git)
└── package.json              # Root Theia browser-only workspace configuration
```
