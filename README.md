# Hindi / Hinglish Call Summarizer — Microsoft Excel Task Pane Add-in

Record Hindi, Hinglish, or Indian English speakerphone calls directly through your PC microphone inside Microsoft Excel, summarize them with the Gemini API (`gemini-3.8-flash` or `gemini-4-hydrogen`), and automatically log outcomes into the right customer row and next open follow-up column.

---

## Features

- **Speakerphone Microphone Capture (WAV)**: Uses `navigator.mediaDevices.getUserMedia` + Web Audio 16 kHz mono PCM WAV encoding (`audio/wav`) with a live recording timer and real-time mic level meter. Noise suppression is kept off so ringtones and Indian carrier/IVR announcements remain intact.
- **Free Hybrid Mode (Local Whisper + Free Text AI)**:
  - Transcribes Hindi/Hinglish speakerphone audio **100% locally and free** on your PC using Python `faster-whisper` (`small` int8 CPU model)—zero audio API tokens or audio RPM limits!
  - Pure silence / ringing calls short-circuit locally via Silero VAD (`No Answer`) using **0 API calls**.
  - Spoken transcripts (~100 tiny text tokens) summarize via free Gemini Flash-Lite (`~1,500 free calls/day`), optional free Groq (`GROQ_API_KEY`), or automatic offline IVR/transcript fallback if all cloud quotas hit `429`.
  - Switchable anytime in Settings between **Free Hybrid (Auto)**, **Local Whisper + Free Text**, and **Gemini Audio Direct**.
- **Gemini Structured JSON Call Analysis**:
  - Classifies connected calls (`conversation_occurred: true`) vs ringing, silence, busy signals, and Indian carrier IVR messages (`"number vyast hai"`, `"switched off"`, `"sampark kshetra se bahar"`, etc.).
  - Summarizes calls in **English**, **Hindi (Devanagari)**, or **Hinglish (Roman script)** and extracts optional action items.
  - Defaults to `gemini-3.8-flash`, with config/UI switching to `gemini-4-hydrogen` or `gemini-3.1-flash-lite` and automatic fallback on `503`/`429`.
- **Smart Excel Logging (`Office.js`)**:
  - **Phone Number Normalization**: Strips spaces, dashes, parentheses, `+91`, and leading `0` to match follow-up calls to existing customer rows accurately.
  - **Auto-Select & Append**: Selects the matched row for repeat callers; uses the active row if empty, or appends a new row when the selected row holds a different phone number.
  - **Non-Destructive Follow-Up Columns**: Scans right from the configured Summary Start Column (or currently selected column) until finding the first empty cell—never overwriting prior call logs.
  - **Formatted Summaries & In-Cell Status Dropdowns**:
    - Connected calls write `[DD MMM] <summary>` with text wrapping and auto-fitted row height.
    - Non-connected calls attach an Excel `ListDataValidation` (`ExcelApi 1.8`) dropdown (`No Answer,Busy,Switched Off,Not Reachable,Call Back Later,Voicemail,Wrong Number`) and pre-fill the AI's `detected_status`.
- **Secure Local Architecture**: `GEMINI_API_KEY` stays strictly in the local Node.js/Express backend (`.env`). The Webpack HTTPS task pane proxies `/api/*` to the local backend over `https://localhost:3000`.

---

## Project Structure

```text
├── assets/                     # Ribbon & task pane PNG icons (16, 32, 64, 80)
├── manifest.xml                # Office Add-in manifest (Excel Workbook, ExcelApi 1.8)
├── package.json                # Scripts & dependencies
├── webpack.config.js           # HTTPS Webpack Dev Server + /api proxy to Express
├── .env.example                # Backend environment template
├── server/
│   ├── config.js               # Env loading, model/pipeline/MIME validation
│   ├── gemini.js               # @google/genai + Hybrid text/Groq analyzer
│   ├── localWhisper.js         # Persistent Node <-> Python Whisper bridge
│   ├── offlineClassifier.js    # Zero-cost VAD/IVR/offline fallback classifier
│   ├── whisper_worker.py       # Local faster-whisper (small int8) worker
│   ├── requirements.txt        # Python faster-whisper dependency
│   └── index.js                # Express API (/api/health, /api/analyze-call)
├── src/
│   ├── commands/               # Ribbon command runtime
│   └── taskpane/
│       ├── audio/wavEncoder.js # 16 kHz mono PCM WAV recorder & mic level meter
│       ├── excel/
│       │   ├── excelPlanner.js # Pure row/column targeting & payload formatting
│       │   └── excelService.js # Office.js Excel.run integration
│       ├── utils/
│       │   ├── phone.js        # Phone normalization & date badge helpers
│       │   └── settings.js     # localStorage settings persistence
│       ├── taskpane.html
│       ├── taskpane.css
│       └── taskpane.js
└── tests/
    ├── backend.test.js         # Express & Gemini structured output tests
    └── frontend.test.mjs       # Normalization, Excel planner, & WAV encoder tests
```

---

## Prerequisites

- **Node.js** 18+ (tested on Node 24)
- **Gemini API Key** from Google AI Studio
- **Microsoft Excel** (Desktop on Windows/Mac or Excel on the Web)

---

## Quick Setup

1. **Install Node & Python Whisper dependencies**:
   ```bash
   npm install
   npm run setup:whisper
   ```
   *(Uses Python 3.10+ to install `faster-whisper` in `.venv` for unlimited free local transcription.)*

2. **Configure environment variables**:
   ```bash
   # Windows PowerShell
   Copy-Item .env.example .env

   # macOS / Linux
   cp .env.example .env
   ```
   Edit `.env` and set your `GEMINI_API_KEY`:
   ```env
   GEMINI_API_KEY=your_actual_gemini_api_key
   GEMINI_MODEL=gemini-3.8-flash
   BACKEND_PORT=3001
   ```

3. **Generate & trust local HTTPS development certificates** (required once per machine):
   ```bash
   npm run certs
   ```
   Accept the certificate trust prompt when asked so Excel's WebView trusts `https://localhost:3000`.

4. **Validate manifest & run tests**:
   ```bash
   npm run validate
   npm test
   ```

---

## Running & Sideloading into Excel

### 1. Windows (Excel Desktop)

Run:
```bash
npm start
```
*(Or explicitly `npm run start:desktop`)*

This single command:
1. Starts the local Node.js/Express backend (`http://127.0.0.1:3001`).
2. Starts the HTTPS Webpack Task Pane server (`https://localhost:3000`, proxying `/api/*` to the backend).
3. Sideloads `manifest.xml` and opens Microsoft Excel with the **Call Summarizer** button on the **Home** ribbon tab.

To stop debugging and unregister the sideloaded manifest:
```bash
npm run stop
```

> **Manual Windows Sideload Fallback** (if desktop auto-launch is blocked by policy):
> 1. Run `npm run dev` in a terminal to start both backend and HTTPS task pane servers.
> 2. Place `manifest.xml` in a local shared folder (e.g. `\\YOUR-PC\AddinManifests`), trust that network path in **Excel → File → Options → Trust Center → Trust Center Settings → Trusted Add-in Catalogs**, restart Excel, and open **Home → Add-ins → Shared Folder**.

---

### 2. macOS (Excel Desktop)

1. Install and trust dev certificates:
   ```bash
   npm run certs
   ```
   *(If macOS Keychain prompts for administrator approval, allow trust for the localhost dev cert).*

2. Start servers & sideload into Excel for Mac:
   ```bash
   npm run start:desktop
   ```

> **Manual macOS Sideloading**:
> 1. Run `npm run dev`.
> 2. Copy `manifest.xml` into Excel's Mac sideload directory:
>    ```bash
>    mkdir -p ~/Library/Containers/com.microsoft.Excel/Data/Documents/wef
>    cp manifest.xml ~/Library/Containers/com.microsoft.Excel/Data/Documents/wef/
>    ```
> 3. Open (or restart) Microsoft Excel on Mac and select **Insert → Add-ins → My Add-ins → Hindi Call Summarizer** (or click **Call Summarizer** on the **Home** tab).

---

### 3. Excel on the Web (Browser)

Option A — **Automated Web Sideload** (pass your OneDrive/SharePoint workbook URL when prompted or set via `office-addin-debugging`):
```bash
npm run start:web
```

Option B — **Manual Upload in Excel on the Web** (works reliably across any Microsoft 365 account):
1. Ensure local certs are trusted (`npm run certs`) and start both servers:
   ```bash
   npm run dev
   ```
2. Open `https://localhost:3000/taskpane.html` once in your browser to confirm the page loads cleanly over HTTPS with no certificate warning.
3. Open any workbook in **Excel for the Web** (`https://excel.office.com`).
4. Go to **Home → Add-ins → More Add-ins** (or **Insert → Office Add-ins**).
5. Select **MY ADD-INS → Upload My Add-in** (or **Manage My Add-ins → Upload My Add-in**).
6. Browse to `manifest.xml` in this folder and click **Upload**.
7. Click **Call Summarizer** on the **Home** ribbon tab and allow microphone access when the browser prompts.

---

### 4. Hosting on Render (`render.com`)

A `render.yaml` Blueprint is included. In Render Web Service settings:

- **Build Command**: `npm install && npm run build`
- **Start Command**: `npm run start:prod` *(or `npm start` — it auto-detects Render/Linux and starts the production server without Excel desktop sideloading)*
- **Health Check Path**: `/api/health`
- **Environment Variables**:
  - `NODE_ENV=production`
  - `GEMINI_API_KEY=<your-free-gemini-key>`
  - *(Optional for extra free audio quota on Render Free Tier 512 MB RAM)* `GROQ_API_KEY=<your-free-groq-key>` (uses Groq `whisper-large-v3-turbo` + `llama-3.3-70b-versatile` automatically as backup)

Once deployed at `https://<your-app>.onrender.com`, share the setup page with any non-technical user:
```text
https://<your-app>.onrender.com/setup
```
From `/setup`, they can either:
- **Windows Desktop Excel (1-Click)**: Download `setup-client.bat` (pre-configured with your Render URL) and double-click it. It downloads `manifest.xml` into `%LOCALAPPDATA%\HindiCallSummarizer` and registers it with Excel automatically (`Developer Add-ins`, plus `Shared Folder` if run as Administrator). *(Run `setup-client.bat --uninstall` to remove.)*
- **Excel on the Web / Mac**: Download `manifest.xml` from `/manifest.xml` (automatically rewritten to your Render HTTPS domain) and upload it in Excel.

---

## Available npm Scripts

| Script | Purpose |
| :--- | :--- |
| `npm start` | Locally: starts backend + HTTPS task pane + sideloads Excel. On Render/Linux: runs production server |
| `npm run start:prod` | Production server serving built `dist/` + `/api/*` + dynamic `/manifest.xml` |
| `npm run start:desktop` | Explicitly sideloads into Excel Desktop |
| `npm run start:web` | Explicitly sideloads into Excel on the Web |
| `npm run stop` | Stops debugging and unregisters sideloaded add-in |
| `npm run dev` | Starts backend (`3001`) + HTTPS task pane (`3000`) without sideloading |
| `npm run setup:whisper` | Creates `.venv` and installs Python `faster-whisper` for free local transcription |
| `npm run certs` | Installs and trusts local `office-addin-dev-certs` SSL certificate |
| `npm run validate` | Validates `manifest.xml` against Office Add-in schema |
| `npm run build` | Builds production task pane bundle into `dist/` |
| `npm test` | Runs backend and frontend unit/integration tests |

---

## Usage Workflow

1. Open the **Call Summarizer** pane from the **Home** ribbon tab.
2. Configure **Settings** (persisted automatically in `localStorage`):
   - **Phone Number Col**: Default `A` (or choose another letter / `Use Currently Selected Row`).
   - **Summary Start Col**: Default `C` (or choose another letter / `Use Currently Selected Column`).
   - **Summary Language**: `English`, `Hindi`, or `Hinglish`.
   - **Gemini Model**: `gemini-3.8-flash` (default) or `gemini-4-hydrogen`.
   - **Write Mode**: `Review Before Writing` (default ON) or `Instant Auto-Write`.
3. Select a customer row in Excel (the Phone Number field auto-populates from your configured Phone Number column) or paste/type a number manually.
4. Put the phone call on speakerphone and click **Start Recording**. Watch the live **Mic Level** bar and timer.
5. Click **Stop & Summarize** when the call finishes:
   - If a conversation happened, Gemini generates a concise 1–2 line summary and optional action item. Review/edit if needed and click **Write to Excel** to insert `[DD MMM] <summary>` with wrapped text and auto-fitted row height.
   - If no real two-way conversation occurred (ringing, silence, `"number vyast hai"`, `"switched off"`, `"sampark kshetra se bahar"`, etc.), the target cell gets an in-cell Excel dropdown (`No Answer`, `Busy`, `Switched Off`, `Not Reachable`, `Call Back Later`, `Voicemail`, `Wrong Number`) pre-set to the detected status.
