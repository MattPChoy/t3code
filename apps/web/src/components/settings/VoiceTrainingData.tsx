import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deleteEnvironmentSpeechRecordings,
  exportEnvironmentSpeechRecordings,
  getEnvironmentSpeechRecordingAudio,
  listEnvironmentSpeechRecordings,
  updateEnvironmentSpeechRecording,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentSpeechRecordings,
  SpeechRecording,
  SpeechRecordingsSummary,
} from "@t3tools/contracts/speech";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Option from "effect/Option";
import { CopyIcon, PauseIcon, PlayIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { plural, part, T, useGT, useMessages, Var } from "gt-react";

import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { formatBytes } from "../../lib/formatBytes";
import { ensureLocalApi } from "../../localApi";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useAdvancedSettingsOpen } from "./AdvancedSettings";
import { SettingsRow } from "./settingsLayout";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const TRAINING_GUIDE_URL =
  "https://github.com/MattPChoy/t3code/blob/feat/voice-training-recordings/scripts/speech-finetune/README.md";
const PAGE_SIZE = 20;

/**
 * The environment whose recordings the settings scope is about. "All environments" means the one
 * dictation transcribes on. Null when there is nothing to show.
 */
export function useTrainingDataEnvironment(destination: {
  readonly environmentId: EnvironmentId | null;
  readonly localDefaultEnvironmentId?: EnvironmentId | null;
}): { readonly environment: EnvironmentPresentation | null; readonly allScope: boolean } | null {
  const context = useOptionalSettingsScope();
  const { environments } = useEnvironments();
  const allScope = context === null || context.scope.kind === "all";
  const environmentId = allScope
    ? (destination.environmentId ?? destination.localDefaultEnvironmentId ?? null)
    : (context.environment?.environmentId ?? null);
  const supports = (environment: EnvironmentPresentation) =>
    environment.serverConfig?.environment.capabilities.voiceTrainingRecordings === true;
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  if (environment) return supports(environment) ? { environment, allScope } : null;
  return allScope && environments.some(supports) ? { environment: null, allScope } : null;
}

export function VoiceTrainingData({
  target,
}: {
  target: NonNullable<ReturnType<typeof useTrainingDataEnvironment>>;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  if (!target.environment)
    return (
      <SettingsRow
        {...setting("speech-save-recordings")}
        title={gt`Save recordings for training`}
        description={gt`Choose where your speech is transcribed to save recordings for training.`}
      />
    );
  return (
    <EnvironmentTrainingData
      key={target.environment.environmentId}
      environment={target.environment}
      allScope={target.allScope}
    />
  );
}

function EnvironmentTrainingData({
  environment,
  allScope,
}: {
  environment: EnvironmentPresentation;
  allScope: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { environmentId, label } = environment;
  const saving = useEnvironmentSettings(environmentId, (settings) => settings.speechSaveRecordings);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  return (
    <>
      <SettingsRow
        {...setting("speech-save-recordings")}
        // Under "All environments" this row is about one environment, so the scope's targets
        // must not drive its mixed state or reset.
        serverScoped={!allScope}
        settingKeys={allScope ? [] : ["speechSaveRecordings"]}
        title={gt`Save recordings for training`}
        description={gt`Keeps each dictation’s audio and transcript on ${{ environment: label }} so you can correct them and train a model on your voice. Includes dictation from every device that uses this environment.`}
        control={
          <Switch
            aria-label={gt`Save recordings for training`}
            checked={saving}
            disabled={!canWrite || !prepared}
            onCheckedChange={(checked) => updateSettings({ speechSaveRecordings: checked })}
          />
        }
      />
      {prepared && canRead ? (
        <SavedRecordings environment={environment} prepared={prepared} canWrite={canWrite} />
      ) : null}
    </>
  );
}

function useReportError() {
  const m = useMessages();
  return useStableCallback((title: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description:
        error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error),
    });
  });
}

function SavedRecordings({
  environment,
  prepared,
  canWrite,
}: {
  environment: EnvironmentPresentation;
  prepared: PreparedConnection;
  canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const reportError = useReportError();
  const advancedOpen = useAdvancedSettingsOpen();
  const [data, setData] = useState<EnvironmentSpeechRecordings | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [shown, setShown] = useState(PAGE_SIZE);
  const [busy, setBusy] = useState(false);
  const [exported, setExported] = useState<{ path?: string; count: number } | null>(null);
  const playing = useRef<HTMLAudioElement | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const openInEditor = useOpenInPreferredEditor(
    environment.environmentId,
    environment.serverConfig?.availableEditors ?? [],
  );
  const canOpenFolder = (environment.serverConfig?.availableEditors.length ?? 0) > 0;

  const refresh = useStableCallback(
    async (connection: PreparedConnection, signal?: AbortSignal) => {
      try {
        const next = await runEnvironmentSpeech(
          listEnvironmentSpeechRecordings(connection),
          signal ? { signal } : undefined,
        );
        setData(next);
        setLoadFailed(false);
      } catch (error) {
        if (signal?.aborted) return;
        setLoadFailed(true);
        reportError(gt`Could not load recordings`, error);
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the environment's recordings whenever they come into view, since any device may have added some
  useEffect(() => {
    if (!advancedOpen) return;
    const controller = new AbortController();
    void refresh(prepared, controller.signal);
    return () => controller.abort();
  }, [advancedOpen, prepared, refresh]);

  const recordings = data?.recordings ?? [];
  const count = recordings.length;
  const reviewedCount = recordings.filter((recording) => recording.reviewed).length;
  const summary =
    data === null
      ? loadFailed
        ? gt`Could not load recordings`
        : gt`Loading…`
      : count === 0
        ? gt`No recordings yet.`
        : [
            gt`${plural({ count }, { one: part`${{ count }} recording`, other: part`${{ count }} recordings` })}`,
            formatDuration(data.summary.totalSeconds * 1_000, m),
            gt`${plural({ reviewedCount }, { one: part`${{ reviewedCount }} reviewed`, other: part`${{ reviewedCount }} reviewed` })}`,
            formatBytes(data.summary.totalBytes),
          ].join(" · ");

  const replace = (next: SpeechRecording) =>
    setData(
      (current) =>
        current && {
          ...current,
          recordings: current.recordings.map((entry) => (entry.id === next.id ? next : entry)),
        },
    );
  const forget = (ids: ReadonlySet<string>, nextSummary: SpeechRecordingsSummary) =>
    setData(
      (current) =>
        current && {
          summary: nextSummary,
          recordings: current.recordings.filter((entry) => !ids.has(entry.id)),
        },
    );

  const soloPlayer = (audio: HTMLAudioElement) => {
    if (playing.current !== audio) playing.current?.pause();
    playing.current = audio;
  };

  const exportDataset = async () => {
    setBusy(true);
    try {
      setExported(await runEnvironmentSpeech(exportEnvironmentSpeechRecordings(prepared)));
    } catch (error) {
      reportError(gt`Could not export the dataset`, error);
    }
    setBusy(false);
  };

  const deleteAll = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Delete all recordings on ${{ environment: environment.label }}? Copies you already exported are kept.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setBusy(true);
    try {
      const next = await runEnvironmentSpeech(
        deleteEnvironmentSpeechRecordings(prepared, { all: true }),
      );
      forget(new Set(recordings.map((entry) => entry.id)), next);
    } catch (error) {
      reportError(gt`Could not delete the recordings`, error);
    }
    setBusy(false);
  };

  const openFolder = async (path: string) => {
    const result = await openInEditor(path);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      reportError(gt`Unable to open the folder`, squashAtomCommandFailure(result));
  };

  const exportedCount = exported?.count ?? 0;
  const exportedPath = exported?.path;

  return (
    <SettingsRow
      title={gt`Saved recordings`}
      description={<span aria-live="polite">{summary}</span>}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={!canWrite || busy || count === 0}
          onClick={() => void exportDataset()}
        >
          <T>Export dataset</T>
        </Button>
      }
    >
      <div className="mt-2 flex flex-col items-start gap-2 pb-2">
        {exported ? (
          <div className="flex w-full flex-wrap items-center gap-2 text-sm" role="status">
            <span className="min-w-0 break-all">
              {exportedPath
                ? gt`${plural({ exportedCount }, { one: part`Exported ${{ exportedCount }} recording to ${{ path: exportedPath }}`, other: part`Exported ${{ exportedCount }} recordings to ${{ path: exportedPath }}` })}`
                : gt`${plural({ exportedCount }, { one: part`Exported ${{ exportedCount }} recording on ${{ environment: environment.label }}`, other: part`Exported ${{ exportedCount }} recordings on ${{ environment: environment.label }}` })}`}
            </span>
            {exportedPath ? (
              <>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => copyToClipboard(exportedPath, undefined)}
                >
                  <CopyIcon />
                  {isCopied ? gt`Copied` : gt`Copy path`}
                </Button>
                {canOpenFolder ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => void openFolder(exportedPath)}
                  >
                    <T>Open folder</T>
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        <a
          className="text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground"
          href={TRAINING_GUIDE_URL}
          target="_blank"
          rel="noreferrer"
        >
          <T>Train a model with these recordings</T>
        </a>
        {count > 0 ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              aria-expanded={reviewing}
              onClick={() => {
                if (!reviewing) void refresh(prepared);
                setReviewing(!reviewing);
              }}
            >
              {reviewing ? <T>Hide recordings</T> : <T>Review recordings</T>}
            </Button>
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={!canWrite || busy}
              onClick={() => void deleteAll()}
            >
              <T>Delete all recordings</T>
            </Button>
          </div>
        ) : null}
        {reviewing && count > 0 ? (
          <>
            <ul
              className="w-full divide-y divide-border/60 rounded-lg border border-border/60"
              aria-label={gt`Saved recordings`}
            >
              {recordings.slice(0, shown).map((recording) => (
                <RecordingItem
                  key={recording.id}
                  recording={recording}
                  prepared={prepared}
                  canWrite={canWrite}
                  onPlay={soloPlayer}
                  onSaved={replace}
                  onDeleted={(next) => forget(new Set([recording.id]), next)}
                />
              ))}
            </ul>
            {count > shown ? (
              <Button size="sm" variant="ghost-muted" onClick={() => setShown(shown + PAGE_SIZE)}>
                <T>Show more</T>
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function RecordingItem({
  recording,
  prepared,
  canWrite,
  onPlay,
  onSaved,
  onDeleted,
}: {
  recording: SpeechRecording;
  prepared: PreparedConnection;
  canWrite: boolean;
  /** Pauses whichever other recording is sounding. */
  onPlay: (audio: HTMLAudioElement) => void;
  onSaved: (next: SpeechRecording) => void;
  onDeleted: (summary: SpeechRecordingsSummary) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const reportError = useReportError();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [draft, setDraft] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const player = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the audio element and frees its blob URL with the row
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      player.current?.audio.pause();
      if (player.current) URL.revokeObjectURL(player.current.url);
      player.current = null;
    };
  }, []);

  const togglePlayback = async () => {
    if (isPlaying) {
      player.current?.audio.pause();
      return;
    }
    try {
      if (!player.current) {
        setLoading(true);
        const bytes = await runEnvironmentSpeech(
          getEnvironmentSpeechRecordingAudio(prepared, recording.id),
        );
        if (!mounted.current) return;
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "audio/wav" }));
        const audio = new Audio(url);
        audio.onplay = () => setIsPlaying(true);
        audio.onpause = () => setIsPlaying(false);
        player.current = { audio, url };
      }
      setLoading(false);
      onPlay(player.current.audio);
      await player.current.audio.play();
    } catch (error) {
      setLoading(false);
      reportError(gt`Could not play the recording`, error);
    }
  };

  const save = async (change: { text?: string; reviewed?: boolean }) => {
    try {
      onSaved(
        await runEnvironmentSpeech(
          updateEnvironmentSpeechRecording(prepared, { id: recording.id, ...change }),
        ),
      );
      // Anything typed while this saved stays in the field.
      setDraft((current) => (current === change.text ? null : current));
    } catch (error) {
      reportError(gt`Could not save the recording`, error);
    }
  };

  const commitDraft = () => {
    if (draft === null) return;
    if (draft === recording.text) setDraft(null);
    else void save({ text: draft, reviewed: true });
  };

  const remove = async () => {
    setDeleting(true);
    try {
      onDeleted(
        await runEnvironmentSpeech(
          deleteEnvironmentSpeechRecordings(prepared, { ids: [recording.id] }),
        ),
      );
    } catch (error) {
      reportError(gt`Could not delete the recording`, error);
      setDeleting(false);
    }
  };

  const date = formatDateTimeTimestamp(recording.createdAt, timestampFormat);
  const label = draft ?? recording.text;
  return (
    <li className="flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="icon-sm"
          variant="outline"
          disabled={loading}
          aria-label={isPlaying ? gt`Pause` : gt`Play`}
          onClick={() => void togglePlayback()}
        >
          {isPlaying ? <PauseIcon /> : <PlayIcon />}
        </Button>
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">
          {date} · {formatDuration(recording.durationSeconds * 1_000, m)}
        </span>
        <label className="flex items-center gap-1.5 text-xs">
          <Checkbox
            checked={recording.reviewed}
            disabled={!canWrite}
            onCheckedChange={(checked) => void save({ reviewed: checked === true })}
          />
          <T>Reviewed</T>
        </label>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={!canWrite || deleting}
          aria-label={gt`Delete recording`}
          onClick={() => void remove()}
        >
          <Trash2Icon />
        </Button>
      </div>
      <Textarea
        aria-label={gt`Transcript label`}
        rows={1}
        maxLength={100_000}
        readOnly={!canWrite}
        value={label}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          commitDraft();
        }}
      />
      {label === recording.transcript ? null : (
        <p className="text-xs break-words text-muted-foreground">
          <T>
            Original: <Var>{recording.transcript}</Var>
          </T>
        </p>
      )}
    </li>
  );
}
