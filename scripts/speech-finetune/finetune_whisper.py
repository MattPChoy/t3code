#!/usr/bin/env python3
"""Fine-tune a Hugging Face Whisper checkpoint on a T3 Code training data export."""

from __future__ import annotations

import argparse
import json
import random
import re
import sys
import wave
from pathlib import Path

SAMPLE_RATE = 16_000
# Whisper reads at most 30 seconds of audio and 448 decoder tokens at a time.
MAX_SECONDS = 30.0
MAX_LABEL_TOKENS = 448
# Below this many clips an evaluation split is too small to mean anything.
MIN_CLIPS_FOR_EVAL = 10


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export_dir", type=Path, help="folder that contains metadata.jsonl")
    parser.add_argument("--output", type=Path, required=True, help="where to save the model")
    parser.add_argument("--model", default="openai/whisper-small", help="Whisper checkpoint")
    parser.add_argument("--language", help="e.g. en or english; detected per clip if omitted")
    parser.add_argument(
        "--reviewed-only",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="train only on recordings you reviewed (default)",
    )
    parser.add_argument(
        "--include-unreviewed", dest="reviewed_only", action="store_false",
        help="also train on unreviewed transcripts",
    )
    parser.add_argument("--epochs", type=float, default=5)
    parser.add_argument("--learning-rate", type=float, help="default 1e-5, or 1e-3 with --lora")
    parser.add_argument("--batch-size", type=int, default=4)
    parser.add_argument("--gradient-accumulation", type=int, default=2)
    parser.add_argument("--eval-fraction", type=float, default=0.1)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--lora", action="store_true", help="train LoRA adapters (needs peft)")
    return parser.parse_args()


def load_clips(export_dir: Path, reviewed_only: bool) -> list[dict]:
    manifest = export_dir / "metadata.jsonl"
    if not manifest.is_file():
        sys.exit(f"No metadata.jsonl in {export_dir}")
    clips, skipped = [], {"unreviewed": 0, "empty text": 0, "longer than 30 s": 0}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if reviewed_only and not row.get("reviewed"):
            skipped["unreviewed"] += 1
        elif not row["text"].strip():
            skipped["empty text"] += 1
        elif row["duration"] > MAX_SECONDS:
            skipped["longer than 30 s"] += 1
        else:
            clips.append({"path": export_dir / row["file_name"], "text": row["text"].strip(),
                          "duration": row["duration"]})
    for reason, count in skipped.items():
        if count:
            print(f"Skipped {count} recording(s): {reason}")
    if not clips:
        hint = " Review some, or pass --include-unreviewed." if reviewed_only else ""
        sys.exit(f"No usable recordings.{hint}")
    return clips


def read_wav(path: Path):
    import numpy as np

    with wave.open(str(path), "rb") as audio:
        shape = (audio.getframerate(), audio.getnchannels(), audio.getsampwidth())
        if shape != (SAMPLE_RATE, 1, 2):
            sys.exit(f"{path} is not 16 kHz mono 16-bit PCM")
        pcm = audio.readframes(audio.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768.0


def normalize(text: str) -> str:
    return " ".join(re.sub(r"[^\w\s']", " ", text.lower()).split())


def word_error_rate(model, processor, clips: list[dict], language: str | None, device) -> float:
    import jiwer
    import torch

    options = {}
    if model.generation_config.is_multilingual:
        options["task"] = "transcribe"
        if language:
            options["language"] = language
    model.to(device).eval()
    predictions = []
    for clip in clips:
        features = processor.feature_extractor(
            read_wav(clip["path"]), sampling_rate=SAMPLE_RATE, return_tensors="pt"
        ).input_features.to(device, dtype=model.dtype)
        with torch.no_grad():
            tokens = model.generate(features, **options)
        predictions.append(processor.batch_decode(tokens, skip_special_tokens=True)[0])
    return jiwer.wer([normalize(c["text"]) for c in clips], [normalize(p) for p in predictions])


def prepare(model, processor, clips: list[dict], language: str | None) -> list[dict]:
    import torch

    multilingual = model.generation_config.is_multilingual
    id_to_language = {
        token_id: token.strip("<|>")
        for token, token_id in (getattr(model.generation_config, "lang_to_id", None) or {}).items()
    }
    examples = []
    for clip in clips:
        features = processor.feature_extractor(
            read_wav(clip["path"]), sampling_rate=SAMPLE_RATE, return_tensors="pt"
        ).input_features
        if multilingual:
            spoken = language
            if spoken is None:
                with torch.no_grad():
                    detected = model.detect_language(features.to(model.device, dtype=model.dtype))
                spoken = id_to_language[int(detected[0])]
            processor.tokenizer.set_prefix_tokens(language=spoken, task="transcribe")
        labels = processor.tokenizer(clip["text"]).input_ids
        if len(labels) > MAX_LABEL_TOKENS:
            print(f"Skipped {clip['path'].name}: transcript is too long for Whisper")
            continue
        examples.append({"input_features": features[0], "labels": labels})
    return examples


def make_collator(start_token_id: int, pad_token_id: int):
    import torch

    def collate(batch: list[dict]) -> dict:
        labels = [item["labels"] for item in batch]
        # The model prepends the start token itself when it shifts labels right.
        if all(row[0] == start_token_id for row in labels):
            labels = [row[1:] for row in labels]
        padded = torch.nn.utils.rnn.pad_sequence(
            [torch.tensor(row) for row in labels], batch_first=True, padding_value=-100
        )
        return {
            "input_features": torch.stack([item["input_features"] for item in batch]),
            "labels": padded,
        }

    return collate


def main() -> None:
    args = parse_args()
    clips = load_clips(args.export_dir, args.reviewed_only)
    minutes = sum(c["duration"] for c in clips) / 60
    print(f"{len(clips)} recording(s), {minutes:.1f} minutes of audio")

    import torch
    from transformers import (
        Seq2SeqTrainer,
        Seq2SeqTrainingArguments,
        WhisperForConditionalGeneration,
        WhisperProcessor,
        set_seed,
    )

    if args.lora:
        try:
            from peft import LoraConfig, get_peft_model
        except ImportError:
            sys.exit("--lora needs peft: pip install peft")

    set_seed(args.seed)
    random.Random(args.seed).shuffle(clips)
    held_out = 0
    if len(clips) >= MIN_CLIPS_FOR_EVAL and args.eval_fraction > 0:
        held_out = max(2, round(len(clips) * args.eval_fraction))
    eval_clips, train_clips = clips[:held_out], clips[held_out:]

    cuda = torch.cuda.is_available()
    device = torch.device("cuda" if cuda else "mps" if torch.backends.mps.is_available() else "cpu")
    print(f"Training on {device.type}: {len(train_clips)} train, {len(eval_clips)} eval")

    processor = WhisperProcessor.from_pretrained(args.model)
    model = WhisperForConditionalGeneration.from_pretrained(args.model, dtype=torch.float32)
    model.generation_config.forced_decoder_ids = None
    model.config.use_cache = False

    before = None
    if eval_clips:
        before = word_error_rate(model, processor, eval_clips, args.language, device)
        print(f"WER before: {before:.1%}")
    else:
        print(f"Fewer than {MIN_CLIPS_FOR_EVAL} recordings: skipping the word error rate check")

    model.to(device)
    examples = prepare(model, processor, train_clips, args.language)
    if not examples:
        sys.exit("No usable recordings to train on.")

    if args.lora:
        model = get_peft_model(
            model, LoraConfig(r=16, lora_alpha=32, lora_dropout=0.05,
                              target_modules=["q_proj", "v_proj"])
        )
        model.print_trainable_parameters()

    trainer = Seq2SeqTrainer(
        model=model,
        args=Seq2SeqTrainingArguments(
            output_dir=str(args.output),
            num_train_epochs=args.epochs,
            learning_rate=args.learning_rate or (1e-3 if args.lora else 1e-5),
            per_device_train_batch_size=args.batch_size,
            gradient_accumulation_steps=args.gradient_accumulation,
            fp16=cuda,
            logging_steps=1,
            save_strategy="no",
            report_to="none",
            remove_unused_columns=False,
            label_names=["labels"],
            dataloader_pin_memory=cuda,
            seed=args.seed,
        ),
        train_dataset=examples,
        data_collator=make_collator(
            model.config.decoder_start_token_id, processor.tokenizer.pad_token_id
        ),
    )
    result = trainer.train()
    print(f"Training loss: {result.training_loss:.4f}")

    if args.lora:
        model = model.merge_and_unload()
    model.config.use_cache = True

    if eval_clips:
        after = word_error_rate(model, processor, eval_clips, args.language, device)
        print(f"WER before: {before:.1%}  after: {after:.1%}  ({len(eval_clips)} held-out clips)")
        if after >= before:
            print("The fine-tuned model is not better on this split. Keep using the original.")

    model.save_pretrained(args.output)
    processor.save_pretrained(args.output)
    print(f"Saved model and processor to {args.output}")


if __name__ == "__main__":
    main()
