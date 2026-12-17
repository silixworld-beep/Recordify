const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const { getConfig } = require("./config");

const WORKER_SCRIPT = path.resolve(__dirname, "whisper_worker.py");

let workerProcess = null;
let workerReadyPromise = null;
let requestCounter = 0;
let queueTail = Promise.resolve();
const pendingRequests = new Map();

function rejectAllPending(reason) {
  for (const [, entry] of pendingRequests.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }
  pendingRequests.clear();
}

function resetWorkerState() {
  workerProcess = null;
  workerReadyPromise = null;
}

function ensureWorkerStarted() {
  if (workerReadyPromise && workerProcess && !workerProcess.killed) {
    return workerReadyPromise;
  }

  const config = getConfig();
  const pythonExe = config.pythonBin || "python";

  workerReadyPromise = new Promise((resolve, reject) => {
    const child = spawn(pythonExe, [WORKER_SCRIPT], {
      cwd: path.resolve(__dirname, ".."),
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        WHISPER_MODEL: config.whisperModel,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    workerProcess = child;
    let settled = false;
    let stderrBuf = "";

    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill();
        } catch {
          // Ignore
        }
        resetWorkerState();
        reject(
          new Error(
            "Local Whisper worker startup timed out (model download or init took too long)."
          )
        );
      }
    }, 180000);
    if (startupTimer.unref) startupTimer.unref();

    const rl = readline.createInterface({ input: child.stdout });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.event === "ready") {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          console.log(
            `[LocalWhisper] Worker ready (model=${msg.model}, compute=${msg.computeType}, threads=${msg.cpuThreads})`
          );
          resolve(child);
        }
        return;
      }

      if (msg.event === "error") {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          resetWorkerState();
          reject(new Error(msg.error || "Local Whisper worker failed to initialize."));
        }
        return;
      }

      if (msg.id && pendingRequests.has(msg.id)) {
        const entry = pendingRequests.get(msg.id);
        pendingRequests.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg);
        } else {
          entry.reject(new Error(msg.error || "Local Whisper transcription error."));
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      if (stderrBuf.length > 4000) {
        stderrBuf = stderrBuf.slice(-2000);
      }
    });

    child.on("error", (err) => {
      clearTimeout(startupTimer);
      resetWorkerState();
      if (!settled) {
        settled = true;
        reject(new Error(`Could not launch Python Whisper worker: ${err.message}`));
      } else {
        rejectAllPending(`Local Whisper worker error: ${err.message}`);
      }
    });

    child.on("exit", (code) => {
      clearTimeout(startupTimer);
      resetWorkerState();
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `Local Whisper worker exited early (code ${code}). ${stderrBuf.trim()}`
          )
        );
      } else {
        rejectAllPending(`Local Whisper worker exited (code ${code}).`);
      }
    });
  });

  return workerReadyPromise;
}

function runSerialized(fn) {
  const next = queueTail.then(fn, fn);
  queueTail = next.catch(() => {});
  return next;
}

async function transcribeAudioBuffer({
  audioBuffer,
  mimeType = "audio/wav",
  language = "auto",
  timeoutMs = 90000,
}) {
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw new Error("Audio buffer is empty.");
  }

  const ext = mimeType === "audio/ogg" ? "ogg" : "wav";
  const tempPath = path.join(
    os.tmpdir(),
    `call-summarizer-${crypto.randomUUID()}.${ext}`
  );

  await fs.promises.writeFile(tempPath, audioBuffer);

  try {
    return await runSerialized(async () => {
      const child = await ensureWorkerStarted();
      const id = `req-${++requestCounter}`;

      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(id);
          reject(new Error("Local Whisper transcription timed out."));
        }, timeoutMs);
        if (timer.unref) timer.unref();

        pendingRequests.set(id, { resolve, reject, timer });
        child.stdin.write(
          JSON.stringify({
            id,
            audioPath: tempPath,
            language: language || "auto",
          }) + "\n"
        );
      });
    });
  } finally {
    fs.promises.unlink(tempPath).catch(() => {});
  }
}

function isLocalWhisperConfigured() {
  const cfg = getConfig();
  return Boolean(cfg.pythonBin && fs.existsSync(WORKER_SCRIPT));
}

async function shutdownWhisperWorker() {
  if (!workerProcess) {
    return;
  }
  const child = workerProcess;
  resetWorkerState();
  rejectAllPending("Local Whisper worker shut down.");
  try {
    child.kill();
  } catch {
    // Ignore
  }
}

module.exports = {
  isLocalWhisperConfigured,
  transcribeAudioBuffer,
  shutdownWhisperWorker,
};
