# Blob Clash server

Node.js + Socket.io multiplayer server for the Blob Clash client.

## Run locally
    npm install
    npm start          # listens on http://localhost:3001

Quick check: open http://localhost:3001/health

## Deploy
Any Node host works (Railway, Render, Fly.io). Set the start command to `npm start`.
The server reads `PORT` from the environment.

Optional tuning via env vars: BC_WORLD_SIZE, BC_FOOD_COUNT, BC_START_MASS,
BC_SPLIT_MIN_MASS, BC_EJECT_MIN_MASS.

## Client
Edit `client/config.js` and set `SERVER_URL` to your deployed server URL
(e.g. https://blob-clash-server.up.railway.app), then upload the client folder.
