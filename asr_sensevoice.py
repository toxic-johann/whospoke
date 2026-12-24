#!/usr/bin/env python3
"""Offline Chinese+English speech-to-text using SenseVoiceSmall INT8 via sherpa-onnx."""

from __future__ import annotations

import sys
import wave
from pathlib import Path
import numpy as np
import sherpa_onnx

ROOT_DIR = Path(__file__).resolve().parent
MODEL_DIR = ROOT_DIR / "models" / "sense-voice-int8"


def load_wav_16k_mono(wav_path: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(wav_path), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if sw != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got {sw * 8}-bit")
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    return audio, sr


def main() -> None:
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: asr_sensevoice.py <audio.wav>\n")
        sys.exit(1)

    wav_path = Path(sys.argv[1]).expanduser().resolve()
    model_path = MODEL_DIR / "model.int8.onnx"
    tokens_path = MODEL_DIR / "tokens.txt"
    if not model_path.is_file() or not tokens_path.is_file():
        sys.stderr.write(f"SenseVoiceSmall INT8 model missing in {MODEL_DIR}\n")
        sys.exit(2)

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_path),
        tokens=str(tokens_path),
        num_threads=4,
        use_itn=True,
        language="auto",
        provider="cpu",
    )
    samples, sr = load_wav_16k_mono(wav_path)
    stream = recognizer.create_stream()
    stream.accept_waveform(sr, samples)
    recognizer.decode_stream(stream)
    print(stream.result.text.strip())


if __name__ == "__main__":
    main()
