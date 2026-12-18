const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ALLOWED_MODELS,
  ALLOWED_PIPELINES,
  CALL_STATUSES,
  DEFAULT_MODEL,
  normalizeAudioMimeType,
  resolveLanguage,
  resolveModel,
  resolvePipeline,
} = require("../server/config");
const {
  CALL_ANALYSIS_SCHEMA,
  analyzeCallAudio,
  buildAnalysisPrompt,
  buildTranscriptAnalysisPrompt,
  clearModelCooldowns,
  extractErrorStatus,
  isRetryableModelFailure,
  normalizeAnalysisResult,
} = require("../server/gemini");
const { classifyOfflineFromTranscript } = require("../server/offlineClassifier");
const { createApp } = require("../server/index");

function createValidWavBuffer(samplesCount = 1600) {
  const byteLength = 44 + samplesCount * 2;
  const buf = Buffer.alloc(byteLength);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samplesCount * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samplesCount * 2, 40);
  return buf;
}

async function withTestServer(options, fn) {
  const app = createApp(options);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test("config helpers normalize MIME types, models, and languages", () => {
  assert.equal(DEFAULT_MODEL, "gemini-3.8-flash");
  assert.ok(ALLOWED_MODELS.includes("gemini-3.8-flash"));
  assert.ok(ALLOWED_MODELS.includes("gemini-4-hydrogen"));
  assert.ok(ALLOWED_MODELS.includes("gemini-3.1-flash-lite"));

  assert.equal(normalizeAudioMimeType("audio/wav"), "audio/wav");
  assert.equal(normalizeAudioMimeType("audio/x-wav"), "audio/wav");
  assert.equal(normalizeAudioMimeType("audio/ogg; codecs=opus"), "audio/ogg");
  assert.equal(normalizeAudioMimeType("text/plain"), null);

  assert.equal(resolveModel("", "gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(resolveModel("gemini-4-hydrogen"), "gemini-4-hydrogen");
  assert.equal(resolveModel("unknown-model"), null);

  assert.equal(resolveLanguage(undefined), "English");
  assert.equal(resolveLanguage("hinglish"), "Hinglish");
  assert.equal(resolveLanguage("Hindi"), "Hindi");
  assert.equal(resolveLanguage("French"), null);

  assert.deepEqual(ALLOWED_PIPELINES, ["auto", "hybrid", "gemini-audio"]);
  assert.equal(resolvePipeline("hybrid", "auto"), "hybrid");
  assert.equal(resolvePipeline(undefined, "auto"), "auto");
  assert.equal(resolvePipeline("invalid", "auto"), null);
});

test("buildAnalysisPrompt includes Indian telecom IVR cues and selected language", () => {
  const prompt = buildAnalysisPrompt({
    language: "Hinglish",
    phoneNumber: "+91 98765 43210",
  });
  assert.match(prompt, /number vyast hai/i);
  assert.match(prompt, /switched off/i);
  assert.match(prompt, /sampark kshetra se bahar/i);
  assert.match(prompt, /Roman-script Hinglish/i);
  assert.match(prompt, /\+91 98765 43210/);
});

test("normalizeAnalysisResult enforces schema invariants and allowed statuses", () => {
  const connected = normalizeAnalysisResult({
    conversation_occurred: true,
    detected_status: "Busy",
    summary: "Client confirmed   payment tomorrow.",
    action_item: "Send invoice",
  });
  assert.equal(connected.conversation_occurred, true);
  assert.equal(connected.detected_status, "Connected");
  assert.equal(connected.summary, "Client confirmed payment tomorrow.");
  assert.equal(connected.action_item, "Send invoice");

  const nonConnectedInvalid = normalizeAnalysisResult({
    conversation_occurred: false,
    detected_status: "Connected",
    summary: "",
    action_item: null,
  });
  assert.equal(nonConnectedInvalid.conversation_occurred, false);
  assert.equal(nonConnectedInvalid.detected_status, "No Answer");
  assert.equal(nonConnectedInvalid.action_item, "");

  const nonConnectedValid = normalizeAnalysisResult({
    conversation_occurred: false,
    detected_status: "switched off",
    summary: "Carrier message: switched off",
    action_item: "",
  });
  assert.equal(nonConnectedValid.detected_status, "Switched Off");
});

test("analyzeCallAudio passes strict JSON schema and inline audio to Gemini client", async () => {
  let capturedCall = null;
  const mockAiClient = {
    models: {
      async generateContent(params) {
        capturedCall = params;
        return {
          text: JSON.stringify({
            conversation_occurred: true,
            detected_status: "Connected",
            summary: "Customer agreed to transfer balance by 5 PM.",
            action_item: "Share payment link on WhatsApp",
          }),
        };
      },
    },
  };

  const wavBuf = createValidWavBuffer(800);
  const result = await analyzeCallAudio({
    audioBuffer: wavBuf,
    mimeType: "audio/wav",
    language: "English",
    model: "gemini-3.8-flash",
    aiClient: mockAiClient,
  });

  assert.equal(capturedCall.model, "gemini-3.8-flash");
  assert.equal(capturedCall.config.responseMimeType, "application/json");
  assert.deepEqual(capturedCall.config.responseSchema, CALL_ANALYSIS_SCHEMA);
  assert.deepEqual(
    capturedCall.config.responseSchema.properties.detected_status.enum,
    CALL_STATUSES
  );
  assert.equal(capturedCall.contents[0].inlineData.mimeType, "audio/wav");
  assert.equal(
    capturedCall.contents[0].inlineData.data,
    wavBuf.toString("base64")
  );
  assert.deepEqual(result, {
    conversation_occurred: true,
    detected_status: "Connected",
    summary: "Customer agreed to transfer balance by 5 PM.",
    action_item: "Share payment link on WhatsApp",
  });
});

test("HTTP GET /api/health and POST /api/analyze-call validate inputs and return structured JSON", async () => {
  await withTestServer({ geminiApiKey: "", whisperAvailable: false }, async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.apiKeyConfigured, false);
    assert.equal(healthJson.whisperAvailable, false);
    assert.equal(healthJson.defaultModel, "gemini-3.8-flash");

    const form = new FormData();
    form.append(
      "audio",
      new Blob([createValidWavBuffer()], { type: "audio/wav" }),
      "test.wav"
    );
    form.append("pipeline", "gemini-audio");
    const missingKeyRes = await fetch(`${baseUrl}/api/analyze-call`, {
      method: "POST",
      body: form,
    });
    assert.equal(missingKeyRes.status, 503);
  });

  let modelPassed = null;
  let mimePassed = null;
  const mockAiClient = {
    models: {
      async generateContent(params) {
        modelPassed = params.model;
        mimePassed = params.contents[0].inlineData.mimeType;
        return {
          text: JSON.stringify({
            conversation_occurred: false,
            detected_status: "Busy",
            summary: "Carrier message: number vyast hai",
            action_item: "",
          }),
        };
      },
    },
  };

  await withTestServer(
    { geminiApiKey: "test-key", whisperAvailable: false, aiClient: mockAiClient },
    async (baseUrl) => {
      // Bad mime type rejected
      const badForm = new FormData();
      badForm.append(
        "audio",
        new Blob([Buffer.from("not audio")], { type: "text/plain" }),
        "note.txt"
      );
      const badMimeRes = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: badForm,
      });
      assert.equal(badMimeRes.status, 400);

      // Empty 44-byte WAV rejected
      const emptyWavForm = new FormData();
      emptyWavForm.append(
        "audio",
        new Blob([createValidWavBuffer(0)], { type: "audio/wav" }),
        "empty.wav"
      );
      const emptyWavRes = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: emptyWavForm,
      });
      assert.equal(emptyWavRes.status, 400);

      // Valid OGG with codecs param and gemini-4-hydrogen override
      const okForm = new FormData();
      okForm.append(
        "audio",
        new Blob([Buffer.from("OggS-mock-audio-data")], {
          type: "audio/ogg; codecs=opus",
        }),
        "call.ogg"
      );
      okForm.append("mimeType", "audio/ogg; codecs=opus");
      okForm.append("model", "gemini-4-hydrogen");
      okForm.append("language", "Hinglish");

      const okRes = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: okForm,
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("x-gemini-model"), "gemini-4-hydrogen");
      assert.equal(modelPassed, "gemini-4-hydrogen");
      assert.equal(mimePassed, "audio/ogg");

      const payload = await okRes.json();
      assert.deepEqual(payload, {
        conversation_occurred: false,
        detected_status: "Busy",
        summary: "Carrier message: number vyast hai",
        action_item: "",
      });
    }
  );
});

test("POST /api/analyze-call automatically falls back when primary model returns 503", async () => {
  const attemptedModels = [];
  const fallbackAiClient = {
    models: {
      async generateContent(params) {
        attemptedModels.push(params.model);
        if (params.model === "gemini-3.8-flash") {
          const err = new Error("This model is currently experiencing high demand.");
          err.status = 503;
          throw err;
        }
        return {
          text: JSON.stringify({
            conversation_occurred: true,
            detected_status: "Connected",
            summary: "Customer confirmed payment by evening.",
            action_item: "",
          }),
        };
      },
    },
  };

  await withTestServer(
    {
      geminiApiKey: "test-key",
      whisperAvailable: false,
      aiClient: fallbackAiClient,
      enableFallback: true,
    },
    async (baseUrl) => {
      const form = new FormData();
      form.append(
        "audio",
        new Blob([createValidWavBuffer()], { type: "audio/wav" }),
        "call.wav"
      );
      form.append("model", "gemini-3.8-flash");
      form.append("language", "English");

      const res = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(attemptedModels, ["gemini-3.8-flash", "gemini-3.1-flash-lite"]);
      assert.equal(res.headers.get("x-gemini-model"), "gemini-3.1-flash-lite");
      assert.equal(res.headers.get("x-gemini-fallback"), "true");

      const body = await res.json();
      assert.equal(body.conversation_occurred, true);
      assert.equal(body.detected_status, "Connected");
    }
  );
});

test("offlineClassifier classifies silence and Indian IVR phrases accurately", () => {
  assert.equal(
    classifyOfflineFromTranscript({ transcript: "", speechDurationSec: 0, rms: 0.0005 })
      .detected_status,
    "No Answer"
  );
  assert.equal(
    classifyOfflineFromTranscript({
      transcript: "Aapke dwara dial kiya gaya number abhi vyast hai",
      speechDurationSec: 3.1,
    }).detected_status,
    "Busy"
  );
  assert.equal(
    classifyOfflineFromTranscript({
      transcript: "Yeh number abhi switched off hai",
      speechDurationSec: 2.4,
    }).detected_status,
    "Switched Off"
  );
  assert.equal(
    classifyOfflineFromTranscript({
      transcript: "Dial kiya gaya number sampark kshetra se bahar hai",
      speechDurationSec: 3.0,
    }).detected_status,
    "Not Reachable"
  );
  const connected = classifyOfflineFromTranscript({
    transcript:
      "Haanji sir payment kal dopahar tak transfer ho jayegi aur aap WhatsApp par GST invoice bhej dena please thank you",
    speechDurationSec: 6.5,
  });
  assert.equal(connected.conversation_occurred, true);
  assert.equal(connected.detected_status, "Connected");
});

test("hybrid pipeline uses 0 cloud calls on silence, text-only Gemini on speech, and offline fallback on 429", async () => {
  let geminiCalls = 0;
  let lastPrompt = "";
  let force429 = false;

  const mockAiClient = {
    models: {
      async generateContent(params) {
        geminiCalls++;
        lastPrompt = params.contents.join("\n");
        if (force429) {
          const err = new Error("Quota exceeded");
          err.status = 429;
          throw err;
        }
        return {
          text: JSON.stringify({
            conversation_occurred: true,
            detected_status: "Connected",
            summary: "Customer confirmed payment by tomorrow afternoon.",
            action_item: "Send GST invoice on WhatsApp",
          }),
        };
      },
    },
  };

  let mockTranscription = {
    transcript: "",
    detectedLanguage: "hi",
    durationSec: 12,
    speechDurationSec: 0,
    rms: 0.001,
    segmentCount: 0,
    segments: [],
  };

  await withTestServer(
    {
      geminiApiKey: "test-key",
      whisperAvailable: true,
      transcribeAudio: async () => mockTranscription,
      aiClient: mockAiClient,
      enableFallback: true,
    },
    async (baseUrl) => {
      // 1. Silence/ringing: 0 Gemini calls
      const silentForm = new FormData();
      silentForm.append(
        "audio",
        new Blob([createValidWavBuffer()], { type: "audio/wav" }),
        "ring.wav"
      );
      silentForm.append("pipeline", "hybrid");
      const r1 = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: silentForm,
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("x-gemini-model"), "local-whisper-vad");
      assert.equal(geminiCalls, 0);
      assert.equal((await r1.json()).detected_status, "No Answer");

      // 2. Spoken Hinglish transcript -> tiny text-only prompt (no inlineData audio)
      mockTranscription = {
        transcript: "Haan bhai kal payment bhej dunga WhatsApp par bill bhej dena",
        detectedLanguage: "hi",
        durationSec: 18,
        speechDurationSec: 5.2,
        rms: 0.04,
        segmentCount: 1,
        segments: [
          {
            start: 1.0,
            end: 6.2,
            text: "Haan bhai kal payment bhej dunga WhatsApp par bill bhej dena",
          },
        ],
      };
      const speechForm = new FormData();
      speechForm.append(
        "audio",
        new Blob([createValidWavBuffer()], { type: "audio/wav" }),
        "call.wav"
      );
      speechForm.append("pipeline", "hybrid");
      const r2 = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: speechForm,
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("x-pipeline-used"), "hybrid");
      assert.equal(geminiCalls, 1);
      assert.match(lastPrompt, /Haan bhai kal payment/);
      const j2 = await r2.json();
      assert.equal(j2.conversation_occurred, true);
      assert.equal(j2.action_item, "Send GST invoice on WhatsApp");

      // 3. 429 quota exhausted -> still succeeds cleanly via offline fallback!
      force429 = true;
      mockTranscription = {
        transcript: "Aapke dwara dial kiya gaya number abhi vyast hai",
        detectedLanguage: "hi",
        durationSec: 8,
        speechDurationSec: 3.1,
        rms: 0.03,
        segmentCount: 1,
        segments: [],
      };
      const r3Form = new FormData();
      r3Form.append(
        "audio",
        new Blob([createValidWavBuffer()], { type: "audio/wav" }),
        "busy.wav"
      );
      r3Form.append("pipeline", "hybrid");
      const r3 = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: r3Form,
      });
      assert.equal(r3.status, 200);
      assert.equal(r3.headers.get("x-gemini-model"), "whisper+offline-fallback");
      const j3 = await r3.json();
      assert.equal(j3.conversation_occurred, false);
      assert.equal(j3.detected_status, "Busy");
    }
  );
});

test("GET /manifest.xml dynamically rewrites localhost URLs for hosted HTTPS domains", async () => {
  await withTestServer({ geminiApiKey: "test-key", serveStatic: true }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/manifest.xml`, {
      headers: {
        "x-forwarded-host": "excel-call-summarizer.onrender.com",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/xml/);
    const xml = await res.text();
    assert.match(xml, /https:\/\/excel-call-summarizer\.onrender\.com\/taskpane\.html/);
    assert.match(xml, /https:\/\/excel-call-summarizer\.onrender\.com\/assets\/icon-64\.png/);
    assert.doesNotMatch(xml, /https:\/\/localhost:3000/);
  });
});

test("GET /setup-client.bat and GET /setup serve 1-click Windows installer with hosted URL", async () => {
  await withTestServer({ geminiApiKey: "test-key", serveStatic: true }, async (baseUrl) => {
    const batRes = await fetch(`${baseUrl}/setup-client.bat`, {
      headers: {
        "x-forwarded-host": "my-team-addin.onrender.com",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(batRes.status, 200);
    assert.match(batRes.headers.get("content-disposition"), /setup-client\.bat/);
    const batText = await batRes.text();
    assert.match(batText, /set "DEFAULT_SERVER_URL=https:\/\/my-team-addin\.onrender\.com"/);
    assert.match(batText, /\r\n/);

    const setupRes = await fetch(`${baseUrl}/setup`, {
      headers: {
        "x-forwarded-host": "my-team-addin.onrender.com",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(setupRes.status, 200);
    const html = await setupRes.text();
    assert.match(html, /href="\/setup-client\.bat"/);
    assert.match(html, /href="\/manifest\.xml"/);
    assert.match(html, /https:\/\/my-team-addin\.onrender\.com/);
  });
});

test("POST /api/analyze-call handles Retryable HTTP Error: Too Many Requests fallback and 429 status", async () => {
  clearModelCooldowns();
  assert.equal(
    extractErrorStatus(new Error("Retryable HTTP Error: Too Many Requests")),
    429
  );
  assert.equal(
    extractErrorStatus(new Error("Retryable HTTP Error: Gateway Timeout")),
    504
  );
  assert.equal(
    isRetryableModelFailure(new Error("Retryable HTTP Error: Too Many Requests")),
    true
  );

  // 1. Primary fails with status-less Retryable HTTP Error: Too Many Requests -> fallback succeeds
  const attempted = [];
  const fallbackClient = {
    models: {
      async generateContent(params) {
        attempted.push(params.model);
        if (params.model === "gemini-3.8-flash") {
          throw new Error("Retryable HTTP Error: Too Many Requests");
        }
        return {
          text: JSON.stringify({
            conversation_occurred: true,
            detected_status: "Connected",
            summary: "Order confirmed for Friday.",
            action_item: "",
          }),
        };
      },
    },
  };

  await withTestServer(
    {
      geminiApiKey: "test-key",
      whisperAvailable: false,
      aiClient: fallbackClient,
      enableFallback: true,
    },
    async (baseUrl) => {
      const form = new FormData();
      form.append(
        "audio",
        new Blob([createValidWavBuffer()], { type: "audio/wav" }),
        "call.wav"
      );
      form.append("model", "gemini-3.8-flash");
      const res = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(attempted, ["gemini-3.8-flash", "gemini-3.1-flash-lite"]);
      assert.equal(res.headers.get("x-gemini-model"), "gemini-3.1-flash-lite");
    }
  );

  // 2. All models fail with 429 -> returns clean HTTP 429 (not 500)
  const all429Client = {
    models: {
      async generateContent() {
        throw new Error("Retryable HTTP Error: Too Many Requests");
      },
    },
  };

  await withTestServer(
    {
      geminiApiKey: "test-key",
      whisperAvailable: false,
      aiClient: all429Client,
      enableFallback: true,
    },
    async (baseUrl) => {
      const form = new FormData();
      form.append(
        "audio",
        new Blob([createValidWavBuffer()], { type: "audio/wav" }),
        "call.wav"
      );
      form.append("model", "gemini-3.8-flash");
      const res = await fetch(`${baseUrl}/api/analyze-call`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 429);
      const body = await res.json();
      assert.match(body.error, /rate limit/i);
    }
  );
});
