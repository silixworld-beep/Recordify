const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const {
  ALLOWED_MODELS,
  ALLOWED_PIPELINES,
  SUPPORTED_LANGUAGES,
  getConfig,
  normalizeAudioMimeType,
  resolveLanguage,
  resolveModel,
  resolvePipeline,
} = require("./config");
const {
  analyzeCallAudioWithMeta,
  callGroqAudioTranscription,
  extractErrorStatus,
  summarizeTranscriptWithCloudOrOffline,
} = require("./gemini");
const {
  isLocalWhisperConfigured,
  transcribeAudioBuffer,
} = require("./localWhisper");

function createApp(options = {}) {
  const config = getConfig();
  const app = express();
  app.set("trust proxy", 1);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.maxAudioBytes,
    },
  });

  app.use(
    cors({
      origin: true,
      credentials: false,
      exposedHeaders: [
        "X-Gemini-Model",
        "X-Gemini-Requested-Model",
        "X-Gemini-Fallback",
        "X-Pipeline-Used",
        "X-Summary-Language",
      ],
    })
  );
  app.use(express.json({ limit: "35mb" }));

  app.get("/api/health", (_req, res) => {
    const current = getConfig();
    const apiKey = options.geminiApiKey ?? current.geminiApiKey;
    const whisperAvailable =
      options.whisperAvailable ?? isLocalWhisperConfigured();
    const effectiveDefaultPipeline =
      current.defaultPipeline === "auto"
        ? whisperAvailable
          ? "hybrid"
          : "gemini-audio"
        : current.defaultPipeline;

    res.json({
      ok: true,
      apiKeyConfigured: Boolean(apiKey),
      groqConfigured: Boolean(current.groqApiKey),
      whisperAvailable,
      whisperModel: current.whisperModel,
      defaultPipeline: effectiveDefaultPipeline,
      defaultModel: current.defaultModel,
      allowedModels: ALLOWED_MODELS,
      allowedPipelines: ALLOWED_PIPELINES,
      supportedLanguages: SUPPORTED_LANGUAGES,
      timestamp: new Date().toISOString(),
    });
  });

  app.post("/api/analyze-call", upload.single("audio"), async (req, res) => {
    const startedAt = Date.now();
    try {
      const current = getConfig();
      const apiKey = options.geminiApiKey ?? current.geminiApiKey;
      const apiKeys =
        options.geminiApiKeys ??
        (options.geminiApiKey !== undefined
          ? options.geminiApiKey
            ? [options.geminiApiKey]
            : []
          : current.geminiApiKeys);

      const requestedPipeline = req.body?.pipeline;
      const resolvedPipelinePref = resolvePipeline(
        requestedPipeline,
        options.defaultPipeline ?? current.defaultPipeline
      );
      if (!resolvedPipelinePref) {
        return res.status(400).json({
          error: `Unsupported pipeline "${requestedPipeline}". Allowed: ${ALLOWED_PIPELINES.join(", ")}.`,
        });
      }

      const whisperReady =
        options.whisperAvailable ?? isLocalWhisperConfigured();
      const activePipeline =
        resolvedPipelinePref === "auto"
          ? whisperReady
            ? "hybrid"
            : "gemini-audio"
          : resolvedPipelinePref;

      const groqApiKey = options.groqApiKey ?? current.groqApiKey;
      if (
        activePipeline === "gemini-audio" &&
        apiKeys.length === 0 &&
        !groqApiKey &&
        !options.aiClient
      ) {
        return res.status(503).json({
          error:
            "GEMINI_API_KEY is not configured. Copy .env.example to .env and add your Gemini API key.",
        });
      }

      if (activePipeline === "hybrid" && !whisperReady && !options.transcribeAudio) {
        return res.status(503).json({
          error:
            "Local Whisper environment (.venv) is not installed. Run the Whisper setup or switch pipeline to Gemini Audio.",
        });
      }

      const requestedModel = req.body?.model;
      const model = resolveModel(requestedModel, current.defaultModel);
      if (!model) {
        return res.status(400).json({
          error: `Unsupported model "${requestedModel}". Allowed models: ${ALLOWED_MODELS.join(", ")}.`,
        });
      }

      const language = resolveLanguage(req.body?.language);
      if (!language) {
        return res.status(400).json({
          error: `Unsupported language "${req.body?.language}". Allowed languages: ${SUPPORTED_LANGUAGES.join(", ")}.`,
        });
      }

      let audioBuffer = null;
      let rawMimeType = null;

      if (req.file && req.file.buffer) {
        audioBuffer = req.file.buffer;
        rawMimeType = req.body?.mimeType || req.file.mimetype;
      } else if (req.body && typeof req.body.audioBase64 === "string") {
        audioBuffer = Buffer.from(req.body.audioBase64, "base64");
        rawMimeType = req.body.mimeType || "audio/wav";
      }

      if (!audioBuffer || audioBuffer.length === 0) {
        return res.status(400).json({
          error:
            'No audio provided. Send multipart/form-data with field "audio" or JSON "audioBase64".',
        });
      }

      const mimeType = normalizeAudioMimeType(rawMimeType);
      if (!mimeType) {
        return res.status(400).json({
          error: `Unsupported audio MIME type "${rawMimeType}". Encode audio as audio/wav or audio/ogg.`,
        });
      }

      if (mimeType === "audio/wav" && audioBuffer.length <= 44) {
        return res.status(400).json({
          error:
            "Recorded WAV audio is empty. Please record at least 1 second of audio.",
        });
      }

      console.log(
        `[POST /api/analyze-call] Analyzing ${(audioBuffer.length / 1024).toFixed(1)} KB (${mimeType}) | pipeline=${activePipeline} | model=${model} | lang=${language}`
      );

      let result;
      let modelUsed = model;
      let fallbackUsed = false;

      if (options.analyzeCallAudio) {
        result = await options.analyzeCallAudio({
          audioBuffer,
          mimeType,
          language,
          model,
          phoneNumber: req.body?.phoneNumber || "",
          apiKey,
          aiClient: options.aiClient,
        });
      } else if (activePipeline === "hybrid") {
        const transcribeFn = options.transcribeAudio || transcribeAudioBuffer;
        const transcription = await transcribeFn({
          audioBuffer,
          mimeType,
          language: current.whisperLanguage,
        });

        console.log(
          `[LocalWhisper] Transcribed ${transcription.durationSec}s audio (${transcription.speechDurationSec}s speech, lang=${transcription.detectedLanguage}): "${(transcription.transcript || "").slice(0, 90)}"`
        );

        const hybridOut = await summarizeTranscriptWithCloudOrOffline({
          transcription,
          language,
          phoneNumber: req.body?.phoneNumber || "",
          requestedModel: model,
          apiKeys,
          groqApiKey: options.groqApiKey ?? current.groqApiKey,
          aiClient: options.aiClient,
          timeoutMs: options.geminiTimeoutMs ?? current.geminiTimeoutMs,
          enableFallback:
            options.enableFallback ??
            (options.aiClient ? false : current.enableModelFallback),
        });
        result = hybridOut.analysis;
        modelUsed = hybridOut.modelUsed;
        fallbackUsed = hybridOut.fallbackUsed;
      } else {
        try {
          if (apiKeys.length === 0 && !options.aiClient && groqApiKey) {
            throw new Error("No Gemini key configured; falling back to Groq.");
          }
          const metaResult = await analyzeCallAudioWithMeta({
            audioBuffer,
            mimeType,
            language,
            model,
            phoneNumber: req.body?.phoneNumber || "",
            apiKey,
            apiKeys,
            aiClient: options.aiClient,
            timeoutMs: options.geminiTimeoutMs ?? current.geminiTimeoutMs,
            enableFallback:
              options.enableFallback ??
              (options.aiClient ? false : current.enableModelFallback),
          });
          result = metaResult.analysis;
          modelUsed = metaResult.modelUsed;
          fallbackUsed = metaResult.fallbackUsed;
        } catch (geminiErr) {
          if (!groqApiKey || options.aiClient) {
            throw geminiErr;
          }
          console.warn(
            `[Cloud Groq Fallback] Gemini audio failed (${geminiErr?.message}); using Groq Whisper...`
          );
          const transcription = await callGroqAudioTranscription({
            audioBuffer,
            mimeType,
            groqApiKey,
          });
          const hybridOut = await summarizeTranscriptWithCloudOrOffline({
            transcription,
            language,
            phoneNumber: req.body?.phoneNumber || "",
            requestedModel: model,
            apiKeys,
            groqApiKey,
            timeoutMs: options.geminiTimeoutMs ?? current.geminiTimeoutMs,
            enableFallback: true,
          });
          result = hybridOut.analysis;
          modelUsed = `groq-whisper+${hybridOut.modelUsed.replace(/^whisper\+/, "")}`;
          fallbackUsed = true;
        }
      }

      console.log(
        `[POST /api/analyze-call] Completed in ${Date.now() - startedAt}ms | pipeline=${activePipeline} | modelUsed=${modelUsed} | fallback=${fallbackUsed} | status=${result.detected_status}`
      );

      res.setHeader("X-Gemini-Model", modelUsed);
      res.setHeader("X-Gemini-Requested-Model", model);
      res.setHeader("X-Gemini-Fallback", String(fallbackUsed));
      res.setHeader("X-Pipeline-Used", activePipeline);
      res.setHeader("X-Summary-Language", language);
      return res.json(result);
    } catch (err) {
      const extracted = extractErrorStatus(err);
      const safeStatus = extracted >= 400 && extracted < 600 ? extracted : 500;
      console.error(
        `[POST /api/analyze-call] Failed after ${Date.now() - startedAt}ms (status=${safeStatus}):`,
        err?.message || err
      );
      let userMessage = err?.message || "Failed to analyze call audio.";
      if (safeStatus === 429) {
        userMessage =
          "Free AI rate limit reached temporarily (429). Wait ~30 seconds and click Retry, or configure a free GROQ_API_KEY.";
      } else if (safeStatus === 503 || safeStatus === 504) {
        userMessage =
          "AI service is temporarily busy or timed out. Please click Retry.";
      }
      return res.status(safeStatus).json({
        error: userMessage,
      });
    }
  });

  const shouldServeStatic =
    Boolean(options.serveStatic) ||
    process.argv.includes("--serve-static") ||
    process.env.SERVE_STATIC === "true" ||
    process.env.RENDER === "true" ||
    process.env.NODE_ENV === "production";

  const rootManifestPath = path.resolve(__dirname, "..", "manifest.xml");
  const setupBatPath = path.resolve(__dirname, "..", "scripts", "setup-client.bat");

  function getExternalOrigin(req) {
    const host = (req.get("x-forwarded-host") || req.get("host") || "").trim();
    if (!host) {
      return "https://localhost:3000";
    }
    const forwardedProto = (req.get("x-forwarded-proto") || req.protocol || "https")
      .split(",")[0]
      .trim();
    const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
    const proto = isLocal ? forwardedProto : "https";
    return `${proto}://${host}`;
  }

  app.get("/manifest.xml", (req, res) => {
    if (!fs.existsSync(rootManifestPath)) {
      return res.status(404).send("manifest.xml not found");
    }
    let xml = fs.readFileSync(rootManifestPath, "utf8");
    const origin = getExternalOrigin(req);
    if (!/^https:\/\/localhost:3000$/i.test(origin)) {
      xml = xml.replace(/https:\/\/localhost:3000/g, origin);
    }
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    return res.send(xml);
  });

  app.get("/setup-client.bat", (req, res) => {
    if (!fs.existsSync(setupBatPath)) {
      return res.status(404).send("setup-client.bat not found");
    }
    const origin = getExternalOrigin(req);
    let bat = fs.readFileSync(setupBatPath, "utf8");
    bat = bat.replace(/__DEFAULT_SERVER_URL__/g, origin);
    bat = bat.replace(/\r?\n/g, "\r\n");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", 'attachment; filename="setup-client.bat"');
    return res.send(bat);
  });

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  app.get("/setup", (req, res) => {
    const safeOrigin = escapeHtml(getExternalOrigin(req));
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Hindi Call Summarizer — Setup</title>
  <style>
    body { font-family: "Segoe UI", system-ui, sans-serif; background: #f4f6f8; color: #111827; margin: 0; padding: 32px 16px; }
    .wrap { max-width: 660px; margin: 0 auto; background: #fff; border: 1px solid #dfe4ea; border-radius: 12px; padding: 28px; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .sub { color: #5b6472; margin: 0 0 20px; font-size: 14px; }
    .btns { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 22px; }
    .btn { display: inline-block; padding: 11px 18px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; }
    .btn-primary { background: #107c41; color: #fff; }
    .btn-secondary { background: #f1f5f9; color: #111827; border: 1px solid #cbd5e1; }
    .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 9px; padding: 16px; margin-bottom: 14px; }
    .card h2 { margin: 0 0 8px; font-size: 15px; }
    ol { margin: 0; padding-left: 20px; line-height: 1.6; font-size: 14px; }
    code { background: #e2e8f0; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Hindi Call Summarizer for Excel</h1>
    <p class="sub">Server: <code>${safeOrigin}</code></p>
    <div class="btns">
      <a class="btn btn-primary" href="/setup-client.bat">Download Windows 1-Click Installer (.bat)</a>
      <a class="btn btn-secondary" href="/manifest.xml" download="manifest.xml">Download manifest.xml (Web / Mac)</a>
    </div>
    <div class="card">
      <h2>Windows Desktop Excel (1-Click Setup)</h2>
      <ol>
        <li>Click <strong>Download Windows 1-Click Installer (.bat)</strong> above.</li>
        <li>Double-click <code>setup-client.bat</code> (if Windows SmartScreen appears, click <em>More info → Run anyway</em>).</li>
        <li>Restart Microsoft Excel, then go to <strong>Home → Add-ins → More Add-ins → Developer Add-ins</strong> (or <strong>Shared Folder</strong>) and choose <strong>Hindi Call Summarizer</strong>.</li>
      </ol>
    </div>
    <div class="card">
      <h2>Excel on the Web (No Installer Needed)</h2>
      <ol>
        <li>Click <strong>Download manifest.xml</strong> above.</li>
        <li>Open Excel at <code>excel.office.com</code> → <strong>Home → Add-ins → More Add-ins → My Add-ins → Upload My Add-in</strong> and select <code>manifest.xml</code>.</li>
      </ol>
    </div>
  </div>
</body>
</html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(html);
  });

  if (shouldServeStatic) {
    const distDir = path.resolve(__dirname, "..", "dist");
    if (fs.existsSync(distDir)) {
      app.get("/", (_req, res) => {
        const indexHtml = path.join(distDir, "taskpane.html");
        if (fs.existsSync(indexHtml)) {
          return res.sendFile(indexHtml);
        }
        return res.redirect("/api/health");
      });
      app.use(express.static(distDir));
    }
  }

  app.use((err, _req, res, _next) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: `Audio file exceeds maximum allowed size (${Math.round(
            config.maxAudioBytes / (1024 * 1024)
          )} MB).`,
        });
      }
      return res.status(400).json({ error: err.message });
    }
    return res.status(500).json({ error: err?.message || "Internal server error" });
  });

  return app;
}

function startServer(options = {}) {
  const config = getConfig();
  const app = createApp(options);
  return app.listen(config.port, config.host, () => {
    console.log(
      `[CallSummarizer Backend] Listening on http://${config.host}:${config.port} (whisper=${isLocalWhisperConfigured() ? config.whisperModel : "not installed"}, defaultModel=${config.defaultModel})`
    );
    if (!config.geminiApiKey && !config.groqApiKey && !isLocalWhisperConfigured()) {
      console.warn(
        "[CallSummarizer Backend] WARNING: Neither GEMINI_API_KEY, GROQ_API_KEY, nor local Whisper is configured."
      );
    }
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { createApp, startServer };
