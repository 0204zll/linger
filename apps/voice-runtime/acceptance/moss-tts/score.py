"""Score only the PCM that the player delivered. No network or model downloads."""

import json
import os
import re
import sys
import unicodedata
import wave
from difflib import SequenceMatcher
from pathlib import Path


def normalize(text):
    text = unicodedata.normalize("NFKC", text).casefold()
    return "".join(c for c in text if c.isalnum())


def review_length(span):
    return 4 if all(unicodedata.east_asian_width(c) in ("W", "F") for c in span) else 6


def text_metrics(expected, actual):
    ref, hyp = normalize(expected), normalize(actual)
    if not ref:
        raise ValueError("Empty reference")
    # True character edit distance for the rate. Use contiguous matches
    # separately for locating likely skipped or repeated passages.
    row = list(range(len(hyp) + 1))
    for i, a in enumerate(ref, 1):
        prev, row = row, [i]
        for j, b in enumerate(hyp, 1):
            row.append(min(prev[j] + 1, row[-1] + 1, prev[j - 1] + (a != b)))
    skipped, inserted, repeats = [], [], []
    for tag, i, j, u, v in SequenceMatcher(
        None, ref, hyp, autojunk=False
    ).get_opcodes():
        if tag == "equal":
            continue
        if j - i > v - u:
            skipped.append(
                {"start": i, "excess": j - i - (v - u), "reference": ref[i:j]}
            )
        if v - u > j - i:
            extra = hyp[u:v]
            inserted.append({"start": u, "excess": v - u - (j - i), "heard": extra})
            # An intended refrain already aligned to the reference is not an insertion.
            # Short wide-character phrases can already be an entire line of verse.
            if len(extra) >= review_length(extra) and (extra in hyp[:u] or extra in hyp[v:]):
                repeats.append(extra)
    return {
        "cer": round(row[-1] / len(ref), 4),
        "longest_loss": max((d["excess"] for d in skipped), default=0),
        "longest_extra": max((d["excess"] for d in inserted), default=0),
        "skips": skipped,
        "insertions": inserted,
        "repeats": repeats,
    }


def flags(run, text, adjacent):
    issues = []
    if run["incomplete"] or run["errors"] or not run["audioMs"]:
        issues.append("incomplete")
    if run.get("maxGapMs", 0) >= 20:
        issues.append("playback_gap")
    if any(s["excess"] >= review_length(s["reference"]) for s in text["skips"]):
        issues.append("omission")
    if text["repeats"]:
        issues.append("repetition")
    elif text["longest_extra"] >= 6:
        issues.append("insertion")
    if text["cer"] > 0.15:
        issues.append("transcription")
    # Flag discontinuities relative to the preceding pair as well as
    # low absolute scores. Changing language or prosody can also move these.
    measured = [score for score in adjacent if score is not None]
    sudden_drop = any(a - b >= 0.20 for a, b in zip(measured, measured[1:]))
    if sudden_drop or any(score < 0.55 for score in measured):
        issues.append("speaker_review")
    return issues


def analyze(path, recognizer, speaker, np):
    run = json.loads(path.read_text(encoding="utf-8"))
    with wave.open(str(path.with_suffix(".wav")), "rb") as wav:
        if (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) != (
            24000,
            2,
            1,
        ):
            raise ValueError("Expected 24 kHz mono PCM16")
        pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
    # Caption starts locate *delivered* audio, including partial clauses.
    # Never use their text as the ground truth or drop an incomplete clause.
    starts = sorted({0, *(s for s in run["starts"] if 0 <= s < len(pcm))})
    heard, adjacent = [], []
    previous = None
    for i, (start, end) in enumerate(zip(starts, starts[1:] + [len(pcm)])):
        segment = pcm[start:end].astype(np.float32) / 32768
        embedding = None
        transcript = ""
        if len(segment) >= 2400 and np.max(np.abs(segment)) > 0.001:
            stream = recognizer.create_stream()
            stream.accept_waveform(24000, segment)
            recognizer.decode_stream(stream)
            transcript = re.sub(r"<\|.*?\|>", "", stream.result.text)
            if len(segment) >= 12000:
                stream = speaker.create_stream()
                stream.accept_waveform(24000, segment)
                stream.input_finished()
                if speaker.is_ready(stream):
                    vector = np.asarray(speaker.compute(stream))
                    norm = np.linalg.norm(vector)
                    if np.isfinite(norm) and norm > 0:
                        embedding = vector / norm
        heard.append(transcript)
        if i:
            adjacent.append(
                round(float(previous @ embedding), 4)
                if previous is not None and embedding is not None
                else None
            )
        # Keep the time slot above, but bridge unscorable interjections.
        if embedding is not None:
            previous = embedding
    text = text_metrics(run["reference"], " ".join(heard))
    issues = flags(run, text, adjacent)
    if len(starts) > 1 and not any(s is not None for s in adjacent):
        issues.append("speaker_unscored")
    return {**run, **text, "heard": heard, "adjacent": adjacent, "issues": issues}


def main(out):
    import numpy as np
    import sherpa_onnx as sh

    directory = Path(os.environ["MOSS_ASR_DIR"])
    model = Path(os.environ["MOSS_SPEAKER_MODEL"])
    paths = [directory / "model.int8.onnx", directory / "tokens.txt", model]
    if not all(p.is_file() for p in paths):
        raise FileNotFoundError("Missing local scoring models")
    recognizer = sh.OfflineRecognizer.from_sense_voice(
        model=str(paths[0]),
        tokens=str(paths[1]),
        num_threads=1,
        use_itn=False,
    )
    speaker = sh.SpeakerEmbeddingExtractor(
        sh.SpeakerEmbeddingExtractorConfig(model=str(model), num_threads=1)
    )
    results = []
    for path in sorted(out.glob("*.json")):
        if path.name == "report.json":
            continue
        result = analyze(path, recognizer, speaker, np)
        results.append(result)
        print(
            result["id"],
            {
                k: result[k]
                for k in (
                    "cer",
                    "longest_loss",
                    "longest_extra",
                    "adjacent",
                    "maxGapMs",
                    "issues",
                )
            },
        )
    if not results:
        raise ValueError("No MOSS recordings")
    (out / "report.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    return int(any(row["issues"] for row in results))


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1])))
