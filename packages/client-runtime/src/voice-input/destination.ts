import { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

/** The single grant web clients stored before the priority list; read once to migrate it. */
export const VOICE_AUDIO_GRANT_STORAGE_KEY = "t3code:voice-audio-grant:v1";

/** Where this device's microphone audio may go: the consent grants every web client stores. */
export const VOICE_AUDIO_PRIORITY_STORAGE_KEY = "t3code:voice-audio-priority:v1";

/** A pending cloud choice counts once this key, for its grant id, holds `true`. */
export const voiceAudioGrantSavedKey = (id: string) =>
  `${VOICE_AUDIO_GRANT_STORAGE_KEY}:saved:${id}`;

// "device" is Apple Speech in the macOS desktop app. Audio stays on this device, so it stays out of the shared contract.
export const AudioDestination = Schema.Union([
  VoiceTranscriptionDestination,
  Schema.Struct({ kind: Schema.Literal("device") }),
]);
export type AudioDestination = typeof AudioDestination.Type;

export const AudioGrant = Schema.Struct({ id: Schema.String, destination: AudioDestination });
export type AudioGrant = typeof AudioGrant.Type;

/** Null until a destination is chosen; "off" once voice input was switched off. */
export const SavedAudioChoice = Schema.Union([Schema.NullOr(AudioGrant), Schema.Literal("off")]);
export type SavedAudioChoice = typeof SavedAudioChoice.Type;

/** A cloud choice waits as `pending` until its key is saved; `previous` applies meanwhile. */
export const AudioChoice = Schema.Union([
  SavedAudioChoice,
  Schema.Struct({ pending: AudioGrant, previous: SavedAudioChoice }),
]);
export type AudioChoice = typeof AudioChoice.Type;

export const pendingAudioGrant = (choice: AudioChoice): AudioGrant | null =>
  choice && choice !== "off" && "pending" in choice ? choice.pending : null;

/**
 * The choice in effect, given the pending grant's saved marker: `null` when it is confirmed
 * missing, `undefined` when it could not be read.
 */
export function activeAudioChoice(
  choice: AudioChoice,
  marker: string | null | undefined,
): SavedAudioChoice {
  if (!choice || choice === "off" || !("pending" in choice)) return choice;
  // Only a confirmed missing marker means the previous grant still applies.
  if (marker === null) return choice.previous;
  return marker === "true" ? choice.pending : "off";
}

/** Highest rank first. Null until a destination is chosen; empty once voice input is off. */
export const AudioPriority = Schema.NullOr(Schema.Array(AudioGrant));
export type AudioPriority = typeof AudioPriority.Type;

/** A cloud entry waits as `pending` until its key is saved; `previous` applies meanwhile. */
export const AudioPriorityChoice = Schema.Union([
  AudioPriority,
  Schema.Struct({ pending: AudioGrant, previous: AudioPriority, replace: Schema.Boolean }),
]);
export type AudioPriorityChoice = typeof AudioPriorityChoice.Type;

export const audioPriorityFromChoice = (choice: SavedAudioChoice): AudioPriority =>
  choice === "off" ? [] : choice && [choice];

export const sameAudioDestination = Schema.toEquivalence(AudioDestination);

/** Appends; a destination already listed keeps its rank and consent id. */
export const addAudioGrant = (
  list: ReadonlyArray<AudioGrant>,
  grant: AudioGrant,
): ReadonlyArray<AudioGrant> =>
  list.some((entry) => sameAudioDestination(entry.destination, grant.destination))
    ? list
    : [...list, grant];

export const removeAudioGrant = (
  list: ReadonlyArray<AudioGrant>,
  id: string,
): ReadonlyArray<AudioGrant> => list.filter((entry) => entry.id !== id);

/** Puts `grant` at the rank of entry `id`, dropping any other entry for its destination. */
export const replaceAudioGrant = (
  list: ReadonlyArray<AudioGrant>,
  id: string,
  grant: AudioGrant,
): ReadonlyArray<AudioGrant> =>
  list.flatMap((entry) => {
    if (entry.id === id) return [grant];
    return sameAudioDestination(entry.destination, grant.destination) ? [] : [entry];
  });

/** `to` is a rank (for drag) or one step; ranks past either end clamp. */
export function moveAudioGrant(
  list: ReadonlyArray<AudioGrant>,
  id: string,
  to: number | "up" | "down",
): ReadonlyArray<AudioGrant> {
  const from = list.findIndex((entry) => entry.id === id);
  const entry = list[from];
  if (!entry) return list;
  const target = to === "up" ? from - 1 : to === "down" ? from + 1 : to;
  const next = removeAudioGrant(list, id);
  const rank = Math.max(0, Math.min(target, list.length - 1));
  return [...next.slice(0, rank), entry, ...next.slice(rank)];
}

export function pickAudioGrant(
  list: ReadonlyArray<AudioGrant>,
  isUsable: (grant: AudioGrant, index: number) => boolean,
): { readonly grant: AudioGrant; readonly index: number } | null {
  const index = list.findIndex(isUsable);
  const grant = list[index];
  return grant ? { grant, index } : null;
}

/** `activeAudioChoice` for the list: the marker is read the same way. */
export function activeAudioPriority(
  choice: AudioPriorityChoice,
  marker: string | null | undefined,
): AudioPriority {
  if (!choice || !("pending" in choice)) return choice;
  if (marker === null) return choice.previous;
  if (marker !== "true") return [];
  return choice.replace ? [choice.pending] : addAudioGrant(choice.previous ?? [], choice.pending);
}
