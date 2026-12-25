# MiniCloud

Archive of a school software project (RPL): a web-based file storage and sharing app featuring AES-256-CBC encryption, OTP authentication via Brevo, session tokens, and real-time share notifications over SSE.

## Features

- User registration and password reset with email OTP (Brevo API)
- Login with `bcryptjs`-hashed passwords and `sessionToken`
- Encrypted file uploads using AES-256-CBC (random IV per file, stored in `uploads/*.enc`)
- Private and shared file downloads (streaming decryption)
- File sharing between users with real-time SSE notifications
- Per-user storage quota (2 GB) and per-file size limit via `MAX_FILE_BYTES`
- Legacy frontend compatibility mode (`ALLOW_LEGACY_AUTH=true`)

## Tech Stack

- Node.js + Express
- Multer (`memoryStorage`)
- Axios (Brevo API)
- bcryptjs
- SSE (`/api/stream`)
- JSON storage (`db.json`) with atomic writes

## Project Structure

```text
MiniCloud/
├── public/              # static frontend
├── server/
│   └── server.js        # Express backend
├── uploads/             # encrypted files (*.enc)
├── db.json              # runtime JSON database
├── .env                 # local config (do not commit)
├── .env.example         # config template
├── .gitignore
└── package.json
```

## Prerequisites

- Node.js 18+
- Brevo account for OTP email delivery

## Installation

1. Clone the repository and enter the project directory:
   ```bash
   git clone https://github.com/Alezonyth1/MiniCloud.git
   cd MiniCloud
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Create `.env` from the template:
   ```bash
   cp .env.example .env
   ```
4. Fill in the variables in `.env`:
   ```env
   PORT=3000
   BREVO_API_KEY=your_brevo_api_key
   BREVO_SENDER_EMAIL=your_sender@example.com
   ENCRYPTION_SECRET=change_me_long_random_secret
   ENCRYPTION_SALT=change_me_random_salt
   MAX_FILE_BYTES=52428800
   ALLOW_LEGACY_AUTH=true
   ```
   `ENCRYPTION_SECRET` and `ENCRYPTION_SALT` are required; the server exits if either is missing. The sender email is read from `BREVO_SENDER_EMAIL` instead of being hardcoded in `server.js`.

## Running the Server

```bash
node server/server.js
```

The server listens on `http://localhost:3000` by default.

## Compatibility Notes

- `ALLOW_LEGACY_AUTH=true` keeps the legacy frontend working by accepting `username` in query/body without requiring a `sessionToken`.
- To enforce tokens on every request, set `ALLOW_LEGACY_AUTH=false` and send `sessionToken` via the `x-session-token` header or `sessionToken` query param (including for the `EventSource` at `/api/stream`).
- If existing `.enc` files must remain decryptable, set `ENCRYPTION_SECRET` and `ENCRYPTION_SALT` to the previous values before migrating. Otherwise, old files must be re-uploaded.

## Main Endpoints

- `POST /api/request-register-otp`
- `POST /api/verify-register`
- `POST /api/login`
- `POST /api/session-check`
- `POST /api/request-reset-otp`
- `POST /api/reset-password`
- `GET /api/stream`
- `GET /api/files`
- `GET /api/shared-files`
- `POST /api/upload`
- `DELETE /api/files/:id`
- `GET /api/download/:id`
- `GET /api/download-shared/:id`
- `POST /api/share`

## Security and Repository Notes
- Never commit `.env`, `db.json`, `uploads/`, or `node_modules/`.
- Ensure `.gitignore` lists each pattern on its own line (`node_modules/`, `.env`, `*.log`, `db.json`, `uploads/`, `.DS_Store`).
- This project is archived for portfolio/school purposes; for production, migrate from JSON storage to a proper database.
