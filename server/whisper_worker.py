import json
import math
import os
import struct
import sys
import wave


def inspect_wav_metrics(audio_path: str) -> dict:
    """Compute duration and RMS energy for PCM WAV files without extra deps."""
    try:
        with wave.open(audio_path, "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate() or 16000
            width = wf.getsampwidth()
            channels = wf.getnchannels() or 1
            duration_sec = frames / float(rate)
            if width != 2 or frames == 0:
                return {"durationSec": round(duration_sec, 2), "rms": None}

            raw = wf.readframes(min(frames, rate * 180))
            step = 2 * channels
            sum_sq = 0.0
            count = 0
            for offset in range(0, len(raw) - 1, step * 4):
                sample = struct.unpack_from("<h", raw, offset)[0] / 32768.0
                sum_sq += sample * sample
                count += 1
            rms = math.sqrt(sum_sq / count) if count > 0 else 0.0
            return {"durationSec": round(duration_sec, 2), "rms": round(rms, 5)}
    except Exception:
        return {"durationSec": None, "rms": None}


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> int:
    # Ensure stdout is strictly UTF-8 JSON lines even on Windows codepages
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")

    model_name = os.environ.get("WHISPER_MODEL", "small").strip() or "small"
    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8").strip() or "int8"
    cpu_threads = int(os.environ.get("WHISPER_CPU_THREADS", "6") or "6")
    download_root = os.environ.get("WHISPER_CACHE_DIR") or None

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        emit({"event": "error", "error": f"faster-whisper import failed: {exc}"})
        return 1

    try:
        model = WhisperModel(
            model_name,
            device="cpu",
            compute_type=compute_type,
            cpu_threads=cpu_threads,
            download_root=download_root,
        )
    except Exception as exc:
        emit({"event": "error", "error": f"Failed to load Whisper model '{model_name}': {exc}"})
        return 1

    emit(
        {
            "event": "ready",
            "model": model_name,
            "computeType": compute_type,
            "cpuThreads": cpu_threads,
        }
    )

    default_prompt = (
        "Indian phone call in Hindi, Hinglish, and English. "
        "Namaste, hello, payment, invoice, order, call back, "
        "number vyast hai, switched off, sampark kshetra se bahar."
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")

            if cmd == "ping":
                emit({"id": req_id, "ok": True, "pong": True})
                continue
            if cmd == "shutdown":
                emit({"id": req_id, "ok": True, "shutdown": True})
                return 0

            audio_path = req.get("audioPath")
            if not audio_path or not os.path.exists(audio_path):
                emit({"id": req_id, "ok": False, "error": "Audio file path not found."})
                continue

            lang_setting = req.get("language")
            whisper_lang = None if not lang_setting or lang_setting == "auto" else str(lang_setting)
            initial_prompt = req.get("initialPrompt") or default_prompt

            wav_metrics = inspect_wav_metrics(audio_path)

            segments_iter, info = model.transcribe(
                audio_path,
                beam_size=1,
                best_of=1,
                temperature=0.0,
                vad_filter=True,
                vad_parameters={
                    "min_silence_duration_ms": 350,
                    "speech_pad_ms": 200,
                },
                language=whisper_lang,
                initial_prompt=initial_prompt,
            )

            segments = []
            speech_sec = 0.0
            no_speech_probs = []
            for seg in segments_iter:
                text = (seg.text or "").strip()
                if not text:
                    continue
                dur = max(0.0, float(seg.end) - float(seg.start))
                speech_sec += dur
                nsp = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
                no_speech_probs.append(nsp)
                segments.append(
                    {
                        "start": round(float(seg.start), 2),
                        "end": round(float(seg.end), 2),
                        "text": text,
                        "noSpeechProb": round(nsp, 3),
                    }
                )

            transcript = " ".join(s["text"] for s in segments).strip()
            avg_no_speech = (
                round(sum(no_speech_probs) / len(no_speech_probs), 3)
                if no_speech_probs
                else 1.0
            )
            duration_sec = round(float(getattr(info, "duration", 0.0) or wav_metrics.get("durationSec") or 0.0), 2)

            emit(
                {
                    "id": req_id,
                    "ok": True,
                    "transcript": transcript,
                    "detectedLanguage": getattr(info, "language", None),
                    "languageProbability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
                    "durationSec": duration_sec,
                    "speechDurationSec": round(speech_sec, 2),
                    "avgNoSpeechProb": avg_no_speech,
                    "rms": wav_metrics.get("rms"),
                    "segmentCount": len(segments),
                    "segments": segments,
                }
            )
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)})

    return 0


if __name__ == "__main__":
    sys.exit(main())
