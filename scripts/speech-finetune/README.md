# Fine-tune Whisper on your own voice

`finetune_whisper.py` trains a [Whisper](https://huggingface.co/openai/whisper-small) checkpoint on the recordings you export from **Settings → Voice → Training data**.

**T3 Code cannot load the fine-tuned model.** Local dictation accepts only the model files in its built-in catalog: a file you add with **Use existing** must match a catalog entry's exact size and SHA-256. The result is a Hugging Face model that you use [outside T3 Code](#use-the-model).

## Setup

You need Python 3.10 or later.

```sh
cd scripts/speech-finetune
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install peft   # only for --lora
```

The first run downloads the base checkpoint from Hugging Face. Your recordings are not uploaded.

## Run

The export folder is on the environment that transcribed the dictation, under `<T3 data dir>/userdata/speech/exports/<timestamp>/` (the data dir is `~/.t3` by default). If you train on another machine, copy the whole folder.

```sh
python finetune_whisper.py ~/.t3/userdata/speech/exports/<timestamp> \
  --output ~/whisper-mine --language en
```

| Option                                    | Default                |                                                  |
| ----------------------------------------- | ---------------------- | ------------------------------------------------ |
| `--model`                                 | `openai/whisper-small` | Base checkpoint.                                 |
| `--language`                              | detected per clip      | Set it if you always dictate in one language.    |
| `--include-unreviewed`                    | off                    | Also train on transcripts you have not reviewed. |
| `--epochs`                                | 5                      |                                                  |
| `--learning-rate`                         | `1e-5` (`1e-3` LoRA)   |                                                  |
| `--batch-size`, `--gradient-accumulation` | 4, 2                   | Lower the batch size if you run out of memory.   |
| `--lora`                                  | off                    | Train small adapters, then merge them.           |

It uses CUDA (with fp16) or Apple MPS when available. CPU works but is slow.

Recordings longer than 30 seconds are skipped, because that is all Whisper reads at once. So are empty transcripts.

## How much audio you need

A few minutes only checks that the script runs. Aim for 30 minutes or more of reviewed audio before you expect a difference, and include the words and names you dictate most.

With 10 or more usable recordings, the script holds some out and prints the word error rate on them before and after training (ignoring case and punctuation). On a small set this number is noisy. If it does not improve, keep the original model.

## Use the model

The output folder loads with [Transformers](https://huggingface.co/docs/transformers/model_doc/whisper):

```python
from transformers import pipeline

transcribe = pipeline("automatic-speech-recognition", model="/path/to/whisper-mine")
print(transcribe("clip.wav")["text"])
```

Passing a file path needs `ffmpeg` on your PATH. Other runtimes, such as whisper.cpp, need the model converted to their format first; this script does not do that and the conversion has not been tested.
