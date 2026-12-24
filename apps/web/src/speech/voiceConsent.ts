import {
  activeAudioChoice,
  activeAudioPriority,
  addAudioGrant,
  AudioChoice,
  type AudioDestination,
  AudioGrant as Grant,
  type AudioPriority,
  AudioPriorityChoice,
  audioPriorityFromChoice,
  moveAudioGrant,
  pendingAudioGrant,
  removeAudioGrant,
  replaceAudioGrant,
  VOICE_AUDIO_GRANT_STORAGE_KEY as LEGACY_AUDIO_KEY,
  VOICE_AUDIO_PRIORITY_STORAGE_KEY as AUDIO_KEY,
  voiceAudioGrantSavedKey as savedKey,
} from "@t3tools/client-runtime/voice-input";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import { randomUUID } from "../lib/utils";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

export type { AudioDestination };

// Separate keys: a stale window saving ordinary preferences must not restore either grant.
const CLEANUP_KEY = "t3code:voice-cleanup-grant:v1";
const sameGrant = Schema.toEquivalence(Schema.NullOr(Grant));
const RAW_AUDIO_KEY = "t3code:voice-raw-audio:v1";
const RawAudioChoice = Schema.NullOr(Schema.Boolean);

/** Unset and false both dictate. Only unset still needs the first-use hint. */
export function useRawAudioChoice() {
  return useLocalStorage(RAW_AUDIO_KEY, null, RawAudioChoice);
}
export function readRawAudioChoice() {
  return readLocalStorageValue(RAW_AUDIO_KEY, null, RawAudioChoice);
}
const CleanupGrant = Schema.NullOr(Schema.String);
const decodeChoice = Schema.decodeSync(Schema.fromJsonString(AudioPriorityChoice));
const decodeLegacyChoice = Schema.decodeSync(Schema.fromJsonString(AudioChoice));
// Stored instead of anything unreadable: "never chosen" would let a mic press grant this machine.
const OFF_JSON = "[]";

function readSaveMarker(id: string | undefined) {
  try {
    return id ? window.localStorage.getItem(savedKey(id)) : null;
  } catch {
    return undefined;
  }
}

/** The single v1 grant as a list, moved to the new key so it cannot come back once revoked. */
function migrateLegacyChoice(): string | null {
  const legacy = window.localStorage.getItem(LEGACY_AUDIO_KEY);
  if (legacy === null) return null;
  const choice = decodeLegacyChoice(legacy);
  const id = pendingAudioGrant(choice)?.id;
  const marker = readSaveMarker(id);
  const priority = audioPriorityFromChoice(activeAudioChoice(choice, marker));
  if (priority === null) return null;
  const migrated = JSON.stringify(priority);
  if (marker === undefined) return migrated;
  try {
    window.localStorage.setItem(AUDIO_KEY, migrated);
    window.localStorage.removeItem(LEGACY_AUDIO_KEY);
    if (id) window.localStorage.removeItem(savedKey(id));
  } catch {
    // Storage refused the write; the next read migrates again.
  }
  return migrated;
}

function readStoredChoice(): string | null {
  try {
    return window.localStorage.getItem(AUDIO_KEY) ?? migrateLegacyChoice();
  } catch {
    return OFF_JSON;
  }
}

function parseChoice(raw: string | null): AudioPriorityChoice {
  if (raw === null) return null;
  try {
    return decodeChoice(raw);
  } catch {
    return [];
  }
}

const pendingId = (choice: AudioPriorityChoice) =>
  choice && "pending" in choice ? choice.pending.id : undefined;

const activeChoice = (choice: AudioPriorityChoice) =>
  activeAudioPriority(choice, readSaveMarker(pendingId(choice)));

export function readAudioPriority(): AudioPriority {
  return activeChoice(parseChoice(readStoredChoice()));
}

export function useAudioPriority(): AudioPriority {
  const raw = useSyncExternalStore(
    (notify) => subscribeLocalStorageKey(AUDIO_KEY, notify),
    readStoredChoice,
  );
  const choice = parseChoice(raw);
  const id = pendingId(choice);
  const marker = useSyncExternalStore(
    (notify) => (id ? subscribeLocalStorageKey(savedKey(id), notify) : () => {}),
    () => readSaveMarker(id),
    () => undefined,
  );
  return activeAudioPriority(choice, marker);
}

function writeChoice(choice: AudioPriorityChoice) {
  const old = pendingId(parseChoice(readStoredChoice()));
  writeLocalStorageValue(AUDIO_KEY, choice, null, AudioPriorityChoice);
  if (old && pendingId(parseChoice(readStoredChoice())) !== old)
    window.localStorage.removeItem(savedKey(old));
}

export function turnOffAudioDestinations() {
  writeChoice([]);
}

/** Replaces the whole list with this one destination, or turns voice input off. */
export function chooseAudioDestination(destination: AudioDestination | null) {
  if (destination) writeChoice([{ id: randomUUID(), destination }]);
  else turnOffAudioDestinations();
}

export function addAudioDestination(destination: AudioDestination) {
  writeChoice(addAudioGrant(readAudioPriority() ?? [], { id: randomUUID(), destination }));
}

/** A new destination is a new act of consent, so the entry takes a new id at its old rank. */
export function updateAudioDestination(id: string, destination: AudioDestination) {
  const list = readAudioPriority();
  if (list) writeChoice(replaceAudioGrant(list, id, { id: randomUUID(), destination }));
}

export function removeAudioDestination(id: string) {
  const list = readAudioPriority();
  if (list) writeChoice(removeAudioGrant(list, id));
}

export function moveAudioDestination(id: string, to: number | "up" | "down") {
  const list = readAudioPriority();
  if (list) writeChoice(moveAudioGrant(list, id, to));
}

/** The returned commit lists the cloud destination; call it once its key is saved. */
export function pendingCloudAudioDestination(
  destination: Extract<VoiceTranscriptionDestination, { kind: "cloud" }>,
  mode: "add" | "replace",
) {
  const pending = { id: randomUUID(), destination };
  writeChoice({ pending, previous: readAudioPriority(), replace: mode === "replace" });
  // A late response can acknowledge only its own choice, never write the destination another tab picked.
  return () => {
    if (pendingId(parseChoice(readStoredChoice())) === pending.id)
      writeLocalStorageValue(savedKey(pending.id), true, false, Schema.Boolean);
  };
}

// Bind this recording to this act of consent, even if the user later reselects the same destination.
export function bindAudioGrant(id: string) {
  try {
    let cachedRaw: string | null = null;
    let choice: AudioPriorityChoice = null;
    const current = () => {
      const raw = readStoredChoice();
      if (raw !== cachedRaw) {
        choice = parseChoice(raw);
        cachedRaw = raw;
      }
      return activeChoice(choice)?.find((grant) => grant.id === id) ?? null;
    };
    const bound = current();
    if (!bound) return () => false;
    return () => {
      try {
        return sameGrant(current(), bound);
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

export function useCleanupGrant() {
  return useLocalStorage(CLEANUP_KEY, null, CleanupGrant)[0];
}
export function readCleanupGrant() {
  return readLocalStorageValue(CLEANUP_KEY, null, CleanupGrant);
}
export function chooseTranscriptCleanup(enabled: boolean) {
  writeLocalStorageValue(CLEANUP_KEY, enabled ? randomUUID() : null, null, CleanupGrant);
}
