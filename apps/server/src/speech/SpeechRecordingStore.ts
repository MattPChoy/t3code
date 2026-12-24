import {
  SpeechRecording,
  SpeechRecordingId,
  type EnvironmentSpeechRecordings,
  type EnvironmentSpeechRecordingsDeleteRequest,
  type EnvironmentSpeechRecordingUpdateRequest,
  type SpeechAudioEncoding,
  type SpeechRecordingsSummary,
} from "@t3tools/contracts/speech";
import { makeVoiceDecoder } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

const SAMPLE_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
const MAX_DECODED_BYTES = 512 * 1024 * 1024;

export class SpeechRecordingNotFoundError extends Schema.TaggedError<SpeechRecordingNotFoundError>()(
  "SpeechRecordingNotFoundError",
  { id: Schema.String },
) {
  override get message(): string {
    return "That recording no longer exists.";
  }
}

export class SpeechRecordingStoreError extends Schema.TaggedError<SpeechRecordingStoreError>()(
  "SpeechRecordingStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Speech recording ${this.operation} failed.`;
  }
}

/** 16 kHz mono audio, either decoded already or as it was uploaded. */
export type SpeechRecordingAudio =
  | { readonly samples: ReadonlyArray<Float32Array> }
  | { readonly bytes: Uint8Array; readonly encoding: SpeechAudioEncoding | "m4a" };

export class SpeechRecordingStore extends Context.Service<
  SpeechRecordingStore,
  {
    /**
     * Saves a dictation in the background when the environment's setting is on.
     * Never fails: dictation does not depend on it.
     */
    readonly record: (input: {
      readonly audio: SpeechRecordingAudio;
      readonly transcript: string;
      readonly source: SpeechRecording["source"];
      readonly modelId?: string | undefined;
      readonly language?: string | undefined;
    }) => Effect.Effect<void>;
    readonly list: Effect.Effect<EnvironmentSpeechRecordings, SpeechRecordingStoreError>;
    readonly audio: (
      id: string,
    ) => Effect.Effect<Uint8Array, SpeechRecordingNotFoundError | SpeechRecordingStoreError>;
    readonly update: (
      input: EnvironmentSpeechRecordingUpdateRequest,
    ) => Effect.Effect<SpeechRecording, SpeechRecordingNotFoundError | SpeechRecordingStoreError>;
    readonly remove: (
      input: EnvironmentSpeechRecordingsDeleteRequest,
    ) => Effect.Effect<SpeechRecordingsSummary, SpeechRecordingStoreError>;
    /** Writes the audio and a metadata.jsonl to a new folder for training scripts. */
    readonly exportDataset: Effect.Effect<
      { readonly path: string; readonly count: number },
      SpeechRecordingStoreError
    >;
  }
>()("t3/speech/SpeechRecordingStore") {}

const SidecarJson = Schema.fromJsonString(SpeechRecording);
const decodeSidecar = Schema.decodeUnknownEffect(SidecarJson);
const encodeSidecar = Schema.encodeSync(SidecarJson);
const encodeManifestLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isRecordingId = Schema.is(SpeechRecordingId);

function toWav(samples: ReadonlyArray<Float32Array>) {
  const joined = new Float32Array(samples.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of samples) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return encodeSpeechWav(joined);
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const decodeVoice = yield* makeVoiceDecoder;
  const pending = yield* FiberSet.make<void>();
  // Serializes changes to saved recordings, so an edit cannot restore a deleted one.
  const changes = yield* Semaphore.make(1);
  const directory = path.join(config.stateDir, "speech", "recordings");
  const exportsDirectory = path.join(config.stateDir, "speech", "exports");
  const wavPath = (id: string) => path.join(directory, `${id}.wav`);
  const sidecarPath = (id: string) => path.join(directory, `${id}.json`);

  const fileNames = fs.readDirectory(directory).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );

  // Left by a write the last process did not finish.
  for (const name of yield* fileNames.pipe(Effect.orElseSucceed(() => []))) {
    if (name.endsWith(".part"))
      yield* fs.remove(path.join(directory, name), { force: true }).pipe(Effect.ignore);
  }

  const writeAtomic = Effect.fnUntraced(function* (file: string, data: Uint8Array | string) {
    const partial = `${file}.part`;
    yield* (
      typeof data === "string"
        ? fs.writeFileString(partial, data, { mode: 0o600 })
        : fs.writeFile(partial, data, { mode: 0o600 })
    ).pipe(
      Effect.andThen(fs.rename(partial, file)),
      Effect.onError(() => fs.remove(partial, { force: true }).pipe(Effect.ignore)),
    );
  });

  const encodeAudio = Effect.fnUntraced(function* (audio: SpeechRecordingAudio) {
    if ("samples" in audio) return Option.some(toWav(audio.samples));
    const { bytes, encoding } = audio;
    if (encoding === "pcm16") return Option.some(encodeSpeechWav({ s16le: bytes }));
    if (encoding === "float32")
      return Option.some(encodeSpeechWav(new Float32Array(Uint8Array.from(bytes).buffer)));
    return Option.map(yield* decodeVoice(bytes, MAX_DECODED_BYTES), (s16le) =>
      encodeSpeechWav({ s16le }),
    );
  });

  const save = Effect.fn("SpeechRecordingStore.save")(function* (
    input: Parameters<SpeechRecordingStore["Service"]["record"]>[0],
  ) {
    if (!input.transcript.trim()) return;
    if (!(yield* settings.getSettings).speechSaveRecordings) return;
    const wav = yield* encodeAudio(input.audio);
    if (Option.isNone(wav)) {
      yield* Effect.logWarning("Speech recording not saved: its audio could not be decoded.");
      return;
    }
    const now = yield* DateTime.now;
    const createdAt = DateTime.formatIso(now);
    const id = `${createdAt.replace(/[-:.]/g, "")}-${(yield* random.uuidV4()).slice(0, 8)}`;
    const recording: SpeechRecording = {
      id,
      createdAt,
      durationSeconds: (wav.value.byteLength - WAV_HEADER_BYTES) / 2 / SAMPLE_RATE,
      source: input.source,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.language ? { language: input.language } : {}),
      transcript: input.transcript,
      text: input.transcript,
      reviewed: false,
    };
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    // The sidecar goes last: a recording exists once it does.
    yield* writeAtomic(wavPath(id), wav.value);
    yield* writeAtomic(sidecarPath(id), encodeSidecar(recording));
  });

  const record: SpeechRecordingStore["Service"]["record"] = (input) =>
    FiberSet.run(
      pending,
      save(input).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Speech recording was not saved.", cause)),
      ),
    ).pipe(Effect.asVoid);

  const storeError = (operation: string) => (cause: unknown) =>
    new SpeechRecordingStoreError({ operation, cause });

  // A file that vanished or does not parse is left out rather than failing the whole list.
  const readRecording = (id: string) =>
    fs
      .readFileString(sidecarPath(id))
      .pipe(Effect.flatMap(decodeSidecar), Effect.option, Effect.map(Option.getOrUndefined));

  const readAll = Effect.gen(function* () {
    // A dictation that just finished belongs in what is read.
    yield* FiberSet.awaitEmpty(pending);
    const ids = (yield* fileNames)
      .flatMap((name) => (name.endsWith(".json") ? [name.slice(0, -".json".length)] : []))
      .filter(isRecordingId)
      .sort()
      .reverse();
    const recordings = yield* Effect.forEach(ids, readRecording, { concurrency: 16 });
    return recordings.filter((recording) => recording !== undefined);
  });

  const summarize = Effect.fnUntraced(function* (recordings: ReadonlyArray<SpeechRecording>) {
    const sizes = yield* Effect.forEach(
      recordings,
      ({ id }) =>
        fs.stat(wavPath(id)).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        ),
      { concurrency: 16 },
    );
    return {
      count: recordings.length,
      reviewedCount: recordings.filter((recording) => recording.reviewed).length,
      totalBytes: sizes.reduce((sum, size) => sum + size, 0),
      totalSeconds: recordings.reduce((sum, recording) => sum + recording.durationSeconds, 0),
    };
  });

  const list = Effect.gen(function* () {
    const recordings = yield* readAll;
    return { summary: yield* summarize(recordings), recordings };
  }).pipe(Effect.mapError(storeError("listing")), Effect.withSpan("SpeechRecordingStore.list"));

  const requireRecording = Effect.fnUntraced(function* (id: string) {
    const recording = isRecordingId(id) ? yield* readRecording(id) : undefined;
    return recording ?? (yield* new SpeechRecordingNotFoundError({ id }));
  });

  const audio = Effect.fn("SpeechRecordingStore.audio")(function* (id: string) {
    yield* requireRecording(id);
    return yield* fs.readFile(wavPath(id)).pipe(Effect.mapError(storeError("playback")));
  });

  const update = Effect.fn("SpeechRecordingStore.update")(function* (
    input: EnvironmentSpeechRecordingUpdateRequest,
  ) {
    const current = yield* requireRecording(input.id);
    const next: SpeechRecording = {
      ...current,
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.reviewed === undefined ? {} : { reviewed: input.reviewed }),
    };
    yield* writeAtomic(sidecarPath(input.id), encodeSidecar(next)).pipe(
      Effect.mapError(storeError("update")),
    );
    return next;
  }, changes.withPermit);

  const remove = Effect.fn("SpeechRecordingStore.remove")(
    function* (input: EnvironmentSpeechRecordingsDeleteRequest) {
      yield* FiberSet.awaitEmpty(pending);
      const ids =
        "all" in input ? (yield* readAll).map(({ id }) => id) : input.ids.filter(isRecordingId);
      for (const id of ids) {
        yield* fs.remove(sidecarPath(id), { force: true });
        yield* fs.remove(wavPath(id), { force: true });
      }
      return yield* summarize(yield* readAll);
    },
    changes.withPermit,
    Effect.mapError(storeError("removal")),
  );

  const exportDataset = Effect.gen(function* () {
    const recordings = yield* readAll;
    const stamp = DateTime.formatIso(yield* DateTime.now)
      .slice(0, 19)
      .replace(/[-:]/g, "")
      .replace("T", "-");
    let target = path.join(exportsDirectory, stamp);
    for (let suffix = 2; yield* fs.exists(target); suffix++)
      target = path.join(exportsDirectory, `${stamp}-${suffix}`);
    yield* fs.makeDirectory(path.join(target, "audio"), { recursive: true, mode: 0o700 });
    const lines: string[] = [];
    // Oldest first, so a later export extends an earlier one.
    for (const recording of recordings.toReversed()) {
      const file = `audio/${recording.id}.wav`;
      yield* fs.copyFile(wavPath(recording.id), path.join(target, file));
      lines.push(
        encodeManifestLine({
          file_name: file,
          audio_filepath: file,
          duration: recording.durationSeconds,
          text: recording.text,
          reviewed: recording.reviewed,
        }),
      );
    }
    yield* writeAtomic(
      path.join(target, "metadata.jsonl"),
      lines.map((line) => `${line}\n`).join(""),
    );
    return { path: target, count: lines.length };
  }).pipe(
    changes.withPermit,
    Effect.mapError(storeError("export")),
    Effect.withSpan("SpeechRecordingStore.exportDataset"),
  );

  return SpeechRecordingStore.of({
    record,
    list,
    audio,
    update,
    remove,
    exportDataset,
  });
});

export const layer = Layer.effect(SpeechRecordingStore, make);
