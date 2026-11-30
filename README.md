# Cab Automation

Monitors a WhatsApp cab drivers' group for Uber Reserve ride screenshots and text messages, checks whether the **pickup** location is in Warangal district, and immediately replies **"Yakub 1786"**.

## Features
- **Local OCR first** (`tesseract.js`) — crops out the map widget and reads the pickup address locally (~300–700ms).
- **Optional Gemini 2.0 Flash fallback** — used only if local OCR confidence is low.
- **Pickup-only matching** — checks only the extracted pickup address against `pickupAllowlist` in `config.json` (never triggers on Warangal drop-offs).
- **Deduplication** — 15-second cooldown after each reply to avoid replying twice to an image + follow-up text.
- **Safe uncertain handling** — if OCR cannot read the pickup, skips auto-reply and notifies your self-chat.
- **Reply-first** — sends the group reply before logging or sending the self-chat notification.

## Setup

1. Install **Node.js v18+** from [nodejs.org](https://nodejs.org).
2. Install dependencies:
   ```bash
   npm install
   ```
3. *(Optional)* Add a free Gemini API key from [aistudio.google.com](https://aistudio.google.com) to `.env`:
   ```env
   GEMINI_API_KEY=your_key_here
   ```
4. Edit `config.json`:
   - Set `"groupName"` to the **exact** name of your WhatsApp group.
   - Set `"selfChatName"` to `"You"` (or `""` to disable self-chat notifications).
   - Adjust `"pickupAllowlist"` if needed.
5. Start the monitor:
   ```bash
   npm start
   ```
6. On the first run, scan the WhatsApp Web QR code in the Chromium window. Your session is saved in `auth/session/`.
7. Press **`P`** in the terminal to pause/resume monitoring, or **`Ctrl+C`** to exit.

## Tests

```bash
npm run test:matcher
npm run test:ocr
```
