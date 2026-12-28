# NDPSI Node.js Payment Demo

## Run

1. Use Node.js 22 or newer.
2. Copy `.env.example` to `.env` and fill in the NDPSI UAT credentials and endpoints.
3. From this folder, run `npm install`.
4. Run `npm start`.
5. Open <http://localhost:3000>.

The demo uses only Node.js built-ins, so there are no package dependencies to install and no `node_modules` directory is included.

## Files

- `server.js` — HTTP server, order creation, encryption, callback handling, and receipt API.
- `public/` — checkout page, browser script, and styles.
- `.env.example` — configuration template; keep real credentials in the untracked `.env` file.
