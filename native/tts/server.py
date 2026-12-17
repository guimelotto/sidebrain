# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["kokoro-onnx>=0.4.9,<0.5", "mlx-audio==0.6.9", "numpy"]
# ///
"""Read-aloud voices (D57, D58): a tiny TTS server on 127.0.0.1, owned by the brain tray.

  uv run --script native/tts/server.py --model models/kokoro-v1.0.onnx \
      --voices models/voices-v1.0.bin --port 8180 \
      [--clone-audio models/voice-pt.wav --clone-text models/voice-pt.txt \
       --qwen-model mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit [--preload-clone]]

Two engines:
  kokoro  Kokoro-82M (ONNX, CPU) — preset voices, fast. Loaded at start.
  qwen    Qwen3-TTS (MLX, Apple GPU) speaking in the owner's own voice, copied from a short
          reference recording (--clone-audio + its transcript). Loaded on first use (~2 GB).

GET /      → 200 "ok" once Kokoro is loaded (the tray waits for it).
POST /tts  → {"text", "engine", "voice", "lang", "speed"} → audio/wav (24 kHz mono s16le).
Text in, audio out, all on this Mac — nothing leaves it.
"""
import argparse
import io
import json
import sys
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread

import numpy as np
from kokoro_onnx import Kokoro


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def _safe(fn):
    try:
        fn()
    except Exception as e:
        log(f"qwen preload failed: {e}")


def wav_bytes(samples, rate):
    pcm = (np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


class Qwen:
    """Qwen3-TTS voice clone, loaded on first use; the reference is decoded once."""

    def __init__(self, model_id, ref_audio, ref_text):
        self.model_id = model_id
        self.ref_audio_path = ref_audio
        self.ref_text = ref_text
        self.model = None
        self.ref_audio = None
        self.loading = Lock()

    def load(self):
        with self.loading:  # the background preload and a first request may race
            if self.model is not None:
                return
            self._load()

    def _load(self):
        t0 = time.time()
        from mlx_audio.tts.utils import load_model
        from mlx_audio.utils import load_audio

        self.model = load_model(model_path=self.model_id)
        self.ref_audio = load_audio(self.ref_audio_path, sample_rate=self.model.sample_rate)
        log(f"qwen loaded in {time.time() - t0:.1f}s")

    def create(self, text, lang="pt", speed=1.0):
        self.load()
        import mlx.core as mx

        parts = []
        for r in self.model.generate(
            text=text, ref_audio=self.ref_audio, ref_text=self.ref_text, lang_code=lang, speed=speed, verbose=False
        ):
            parts.append(np.array(r.audio.astype(mx.float32)))
        audio = np.concatenate(parts) if parts else np.zeros(1, dtype=np.float32)
        return audio, self.model.sample_rate


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--voices", required=True)
    ap.add_argument("--port", type=int, default=8180)
    ap.add_argument("--clone-audio")
    ap.add_argument("--clone-text")
    ap.add_argument("--preload-clone", action="store_true")
    ap.add_argument("--qwen-model", default="mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit")
    a = ap.parse_args()

    t0 = time.time()
    kokoro = Kokoro(a.model, a.voices)
    kokoro.create("ok", voice="af_heart", lang="en-us")  # warm up the graph
    log(f"kokoro loaded in {time.time() - t0:.1f}s")
    qwen = None
    if a.clone_audio and a.clone_text:
        with open(a.clone_text, encoding="utf-8") as f:
            qwen = Qwen(a.qwen_model, a.clone_audio, f.read().strip())
        if a.preload_clone:
            # Load it now, in the background: the server only runs while reading, and the
            # first sentence shouldn't wait for it. Off when Kokoro is the chosen pt voice
            # (D59): then it loads only if the menu switches back to the own voice.
            Thread(target=lambda: _safe(qwen.load), daemon=True).start()
    lock = Lock()  # one synthesis at a time: each engine already uses the whole CPU / GPU

    class H(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, code, body, ctype="text/plain"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self._send(200, b"ok")

        def do_POST(self):
            if self.path != "/tts":
                return self._send(404, b"not found")
            try:
                n = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(n) or b"{}")
                text = str(req.get("text") or "").strip()
                if not text:
                    return self._send(400, b"empty text")
                speed = float(req.get("speed") or 1.0)
                with lock:
                    if req.get("engine") == "qwen":
                        if not qwen:
                            return self._send(400, b"no voice clone configured")
                        samples, rate = qwen.create(text, lang=req.get("lang") or "pt", speed=speed)
                    else:
                        samples, rate = kokoro.create(
                            text, voice=req.get("voice") or "af_heart", speed=speed, lang=req.get("lang") or "en-us"
                        )
                self._send(200, wav_bytes(samples, rate), "audio/wav")
            except Exception as e:  # report, keep serving
                log(f"tts error: {e}")
                self._send(500, str(e).encode())

    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    log(f"listening on 127.0.0.1:{a.port}")
    srv.serve_forever()


if __name__ == "__main__":
    main()
