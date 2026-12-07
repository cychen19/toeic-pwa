#!/usr/bin/env python3
"""
Batch generate word & example MP3 audio files using edge-tts.
- Reads docs/data/vocab.json
- Uses each entry's specified audio.voice
- Idempotent / resumable: skips any target MP3 that already exists and has size > 0
- Uses atomic temp-file writes to avoid corrupted partial files
"""

import asyncio
import json
import sys
from pathlib import Path

import edge_tts

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DOCS_DIR = PROJECT_ROOT / "docs"
VOCAB_PATH = DOCS_DIR / "data" / "vocab.json"
AUDIO_DIR = DOCS_DIR / "audio"

MAX_CONCURRENCY = 3
MAX_RETRIES = 3


async def synthesize_one(
    semaphore: asyncio.Semaphore,
    text: str,
    voice: str,
    target_path: Path,
    label: str,
) -> str:
    """Return status: 'skipped' | 'generated' | 'failed'."""
    if target_path.exists() and target_path.stat().st_size > 0:
        return "skipped"

    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(".mp3.tmp")

    async with semaphore:
        for attempt in range(1, MAX_RETRIES + 1):
            try:
                communicate = edge_tts.Communicate(text=text, voice=voice)
                await communicate.save(str(tmp_path))

                if tmp_path.exists() and tmp_path.stat().st_size > 0:
                    tmp_path.replace(target_path)
                    print(f"[GEN] {label} ({voice}) -> {target_path.name} ({target_path.stat().st_size} bytes)")
                    return "generated"
                raise RuntimeError("Generated file is empty")
            except Exception as exc:
                if tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)
                if attempt < MAX_RETRIES:
                    wait_sec = attempt * 1.5
                    print(f"[RETRY {attempt}/{MAX_RETRIES}] {label}: {exc} (waiting {wait_sec:.1f}s)")
                    await asyncio.sleep(wait_sec)
                else:
                    print(f"[FAIL] {label}: {exc}", file=sys.stderr)
                    return "failed"
    return "failed"


async def main() -> int:
    if not VOCAB_PATH.exists():
        print(f"Error: vocab file not found at {VOCAB_PATH}", file=sys.stderr)
        return 1

    with VOCAB_PATH.open("r", encoding="utf-8") as f:
        raw_data = json.load(f)

    if isinstance(raw_data, list):
        vocab = raw_data
    elif isinstance(raw_data, dict) and isinstance(raw_data.get("words"), list):
        vocab = raw_data["words"]
    else:
        print("Error: vocab.json must be a JSON array or an object with a 'words' array.", file=sys.stderr)
        return 1

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    semaphore = asyncio.Semaphore(MAX_CONCURRENCY)
    tasks = []

    for item in vocab:
        audio = item["audio"]
        voice = audio["voice"]

        word_rel = audio["word_file"].removeprefix("./")
        ex_rel = audio["example_file"].removeprefix("./")

        word_path = DOCS_DIR / word_rel
        ex_path = DOCS_DIR / ex_rel

        tasks.append(
            synthesize_one(
                semaphore=semaphore,
                text=item["word"],
                voice=voice,
                target_path=word_path,
                label=f"{item['id']} word '{item['word']}'",
            )
        )
        tasks.append(
            synthesize_one(
                semaphore=semaphore,
                text=item["example_en"],
                voice=voice,
                target_path=ex_path,
                label=f"{item['id']} example",
            )
        )

    print(f"Processing {len(tasks)} audio files from {len(vocab)} vocabulary entries...")
    results = await asyncio.gather(*tasks)

    generated = results.count("generated")
    skipped = results.count("skipped")
    failed = results.count("failed")

    print("-" * 50)
    print(f"Summary: generated={generated}, skipped={skipped}, failed={failed}, total={len(results)}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
