# Blob Clash

Multiplayer .io game.

- `index.html`: the game client (static site, served from the repo root)
- `server/`: the Node.js + Socket.io multiplayer server

Client: Render Static Site (publish path `.`), connects to https://blob-clash-server.onrender.com
Server: Render Web Service (root directory `server`, start `npm start`, health check `/health`)
