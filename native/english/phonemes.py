# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = [
#   "torch>=2.2",
#   "transformers>=4.40,<5",
#   "phonemizer-fork>=3.3",
#   "espeakng-loader>=0.2",
#   "numpy",
# ]
# ///
"""Pronunciation helper for the English tutor (D61). All local: audio never leaves the Mac.

  uv run --script native/english/phonemes.py < request.json > result.json

Request (stdin, JSON) — several WAVs per run, so the model loads once:
  {"model": "facebook/wav2vec2-xlsr-53-espeak-cv-ft",
   "jobs": [{"key": "2026-12-16-1718",
             "wav": "/path/me.wav",              16 kHz mono s16 WAV (a meeting's me.wav)
             "items": [{"id": "u3", "start": 1200, "end": 9800,   ms on the WAV
                        "words": ["I", "think", "that", ...]}]}]}

Answer (stdout, JSON):
  {"model": ..., "device": "mps", "ms": 1234,
   "jobs": [{"key": "2026-12-16-1718",
             "items": [{"id": "u3",
                        "heard": [["ð", 40], ["ɪ", 60], ...],   phones heard + ms offset
                        "expected": [["aɪ"], ["θ", "ɪ", "ŋ", "k"], ...]}]}]}   espeak en-us, per word

Two models, two jobs:
  - wav2vec2 XLSR-53 fine-tuned on multilingual Common Voice with espeak phoneme labels
    (facebook/wav2vec2-xlsr-53-espeak-cv-ft): it writes down the phones it hears, with no
    English dictionary behind it, so "tink" for "think" comes out as t-ɪ-ŋ-k.
  - espeak-ng (bundled by espeakng-loader, the same library Kokoro uses) gives the
    expected American pronunciation of each word.
The comparison and the Brazilian-specific patterns live in src/english/pronunciation.js.
"""
import json
import sys
import time
import wave

import numpy as np


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def expected_phones(words):
    import espeakng_loader
    from phonemizer.backend.espeak.wrapper import EspeakWrapper

    EspeakWrapper.set_library(espeakng_loader.get_library_path())
    EspeakWrapper.set_data_path(espeakng_loader.get_data_path())
    from phonemizer.backend import EspeakBackend
    from phonemizer.separator import Separator

    backend = EspeakBackend("en-us", preserve_punctuation=False, with_stress=False, language_switch="remove-flags")
    uniq = sorted({w for w in words if w})
    if not uniq:
        return {}
    out = backend.phonemize(uniq, separator=Separator(phone=" ", word=" | ", syllable=""), strip=True)
    table = {}
    for w, ph in zip(uniq, out):
        table[w] = [p for p in ph.replace("|", " ").split() if p]
    return table


def main():
    req = json.load(sys.stdin)
    t0 = time.time()
    import torch
    from huggingface_hub import hf_hub_download
    from transformers import Wav2Vec2FeatureExtractor, Wav2Vec2ForCTC

    name = req.get("model") or "facebook/wav2vec2-xlsr-53-espeak-cv-ft"
    vocab = json.load(open(hf_hub_download(name, "vocab.json")))
    id2tok = {i: t for t, i in vocab.items()}
    fe = Wav2Vec2FeatureExtractor.from_pretrained(name)
    model = Wav2Vec2ForCTC.from_pretrained(name).eval()
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model.to(device)
    blank = vocab.get("<pad>", 0)
    skip = {t for t in ("<pad>", "<s>", "</s>", "<unk>") if t in vocab}
    log(f"model loaded on {device} in {time.time() - t0:.1f}s")

    jobs = req.get("jobs") or [{"key": "", "wav": req["wav"], "items": req["items"]}]
    words = [w for job in jobs for it in job["items"] for w in it.get("words", [])]
    table = expected_phones([w.lower() for w in words])

    out_jobs = []
    for job in jobs:
        with wave.open(job["wav"], "rb") as w:
            if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
                raise SystemExit(f"phonemes.py wants a 16 kHz mono s16 WAV: {job['wav']}")
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
        items = []
        for it in job["items"]:
            a = max(0, int(it["start"] * 16))
            b = min(len(pcm), int(it["end"] * 16))
            audio = pcm[a:b].astype(np.float32) / 32768.0
            heard = []
            if len(audio) > 1600:
                inputs = fe(audio, sampling_rate=16000, return_tensors="pt")
                with torch.no_grad():
                    logits = model(inputs.input_values.to(device)).logits[0].float().cpu().numpy()
                ids = logits.argmax(-1)
                # 20 ms per frame. Greedy CTC: collapse repeats, drop blanks.
                prev = None
                for f, i in enumerate(ids):
                    i = int(i)
                    if i != prev and i != blank:
                        tok = id2tok.get(i, "")
                        if tok and tok not in skip:
                            heard.append([tok, f * 20])
                    prev = i
            items.append({"id": it["id"], "heard": heard, "expected": [table.get(w.lower(), []) for w in it.get("words", [])]})
        out_jobs.append({"key": job.get("key", ""), "items": items})
        log(f"  {len(out_jobs)}/{len(jobs)} recordings")
    json.dump({"model": name, "device": device, "ms": int((time.time() - t0) * 1000), "jobs": out_jobs}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
