import { sameAudioDestination, type AudioDestination } from "@t3tools/client-runtime/voice-input";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CLOUD_SPEECH_LABELS, CloudSpeechProvider } from "@t3tools/contracts/speech";
import { T, useGT, Var } from "gt-react";
import { KeyRoundIcon, LaptopIcon, MonitorIcon, PlusIcon } from "lucide-react";

import {
  useVoiceTranscriptionDestination,
  type VoiceDestinationStatus,
} from "../../speech/useEnvironmentSpeechInput";
import {
  addAudioDestination,
  moveAudioDestination,
  removeAudioDestination,
} from "../../speech/voiceConsent";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { InUseBadge, SortableOrderList, SortableOrderRow } from "./SortableOrderList";
import { SpeechProviderIcon } from "./SpeechProviderIcon";

type Entries = ReturnType<typeof useVoiceTranscriptionDestination>["entries"];
type Environments = ReadonlyArray<
  Pick<EnvironmentPresentation, "environmentId" | "label" | "serverConfig">
>;
export type CloudChoice = {
  readonly provider: CloudSpeechProvider;
  readonly environmentId: EnvironmentId;
};

export function useVoiceDestinationName(environments: Environments) {
  const gt = useGT();
  return (destination: AudioDestination) => {
    if (destination.kind === "device") return gt`On this Mac`;
    const environment =
      environments.find((candidate) => candidate.environmentId === destination.environmentId)
        ?.label ?? gt`Unavailable environment`;
    return destination.kind === "cloud"
      ? gt`${{ provider: CLOUD_SPEECH_LABELS[destination.provider] }} via ${{ environment }}`
      : environment;
  };
}

export function isCloudChoiceListed(entries: Entries, choice: CloudChoice) {
  return entries.some(
    ({ grant: { destination } }) =>
      destination.kind === "cloud" &&
      destination.provider === choice.provider &&
      destination.environmentId === choice.environmentId,
  );
}

function StatusBadge({ status }: { status: VoiceDestinationStatus }) {
  const gt = useGT();
  if (status === "in-use")
    return (
      <InUseBadge>
        <T>In use</T>
      </InUseBadge>
    );
  const labels = {
    available: gt({ context: "dictation destination status" })`Available`,
    offline: gt({ context: "dictation destination status" })`Offline`,
    unsupported: gt({ context: "dictation destination status" })`Not supported`,
    "no-access": gt({ context: "dictation destination status" })`No access`,
  };
  return <span className="text-2xs text-muted-foreground">{labels[status]}</span>;
}

function ManageKeyButton({ choice, onClick }: { choice: CloudChoice; onClick: () => void }) {
  const gt = useGT();
  const canManage = useEnvironmentScope(choice.environmentId, AuthSettingsWriteScope);
  if (!canManage) return null;
  const label = gt`Manage key`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label={label}
          onClick={onClick}
        >
          <KeyRoundIcon aria-hidden />
        </Button>
      }
      label={label}
    />
  );
}

/** The destinations dictation may use, best first. */
export function VoiceDestinationList(props: {
  readonly entries: Entries;
  readonly environments: Environments;
  readonly onManageKey: (choice: CloudChoice) => void;
}) {
  const gt = useGT();
  const destinationName = useVoiceDestinationName(props.environments);
  const ids = props.entries.map((entry) => entry.grant.id);
  const move = (id: string, steps: number) => moveAudioDestination(id, ids.indexOf(id) + steps);

  return (
    <SortableOrderList label={gt`Dictation destinations, preferred first`} ids={ids} onMove={move}>
      {props.entries.map(({ grant: { id, destination }, status }, index) => {
        const name = destinationName(destination);
        const cloud =
          destination.kind === "cloud" &&
          props.environments.some((env) => env.environmentId === destination.environmentId)
            ? destination
            : null;
        return (
          <SortableOrderRow
            key={id}
            id={id}
            name={name}
            position={index + 1}
            count={ids.length}
            badge={<StatusBadge status={status} />}
            onMove={(steps) => move(id, steps)}
            action={
              cloud ? (
                <ManageKeyButton choice={cloud} onClick={() => props.onManageKey(cloud)} />
              ) : null
            }
            remove={{
              label: gt`Remove ${{ name }}`,
              onRemove: () => removeAudioDestination(id),
            }}
          />
        );
      })}
    </SortableOrderList>
  );
}

/** Appends a destination. A cloud provider is only listed once its setup dialog confirms it. */
export function AddVoiceDestination(props: {
  readonly entries: Entries;
  readonly environments: Environments;
  /** Set where this device can transcribe by itself. */
  readonly appleSpeechLabel: string | null;
  readonly onAddCloud: (choice: CloudChoice) => void;
}) {
  const gt = useGT();
  const listed = (destination: AudioDestination) =>
    props.entries.some((entry) => sameAudioDestination(entry.grant.destination, destination));
  const local = props.environments.map((environment) => ({
    environment,
    value: JSON.stringify(["environment", environment.environmentId]),
    destination: { kind: "environment", environmentId: environment.environmentId } as const,
  }));
  const cloudGroups = props.environments
    .filter(
      (environment) => environment.serverConfig?.environment.capabilities.cloudVoiceTranscription,
    )
    .map((environment) => ({
      environment,
      choices: CloudSpeechProvider.literals.map((provider) => ({
        provider,
        environmentId: environment.environmentId,
        value: JSON.stringify(["cloud", environment.environmentId, provider]),
      })),
    }));

  return (
    <Select
      value={null}
      onValueChange={(value: string | null) => {
        if (value === "device") return addAudioDestination({ kind: "device" });
        const environment = local.find((choice) => choice.value === value);
        if (environment) return addAudioDestination(environment.destination);
        const cloud = cloudGroups
          .flatMap((group) => group.choices)
          .find((choice) => choice.value === value);
        if (cloud)
          props.onAddCloud({ provider: cloud.provider, environmentId: cloud.environmentId });
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Add destination`} className="w-auto">
        <SelectValue>
          <span className="flex items-center gap-2">
            <PlusIcon aria-hidden className="size-4" />
            <T>Add destination</T>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {props.appleSpeechLabel !== null && (
          <SelectGroup>
            <SelectGroupLabel>
              <T>On this Mac</T>
            </SelectGroupLabel>
            <SelectItem value="device" disabled={listed({ kind: "device" })}>
              <span className="flex items-center gap-2">
                <LaptopIcon aria-hidden className="size-4" />
                {props.appleSpeechLabel}
              </span>
            </SelectItem>
          </SelectGroup>
        )}
        {local.length > 0 && (
          <SelectGroup>
            <SelectGroupLabel>
              <T>On an environment</T>
            </SelectGroupLabel>
            {local.map(({ environment, value, destination }) => (
              <SelectItem key={value} value={value} disabled={listed(destination)}>
                <span className="flex items-center gap-2">
                  <MonitorIcon aria-hidden className="size-4" />
                  {environment.label}
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        )}
        {cloudGroups.map(({ environment, choices }) => (
          <SelectGroup key={environment.environmentId}>
            <SelectGroupLabel>
              <T>
                Cloud via <Var>{environment.label}</Var>
              </T>
            </SelectGroupLabel>
            {choices.map((choice) => (
              <SelectItem
                key={choice.value}
                value={choice.value}
                disabled={isCloudChoiceListed(props.entries, choice)}
                aria-label={gt`${{ provider: CLOUD_SPEECH_LABELS[choice.provider] }} via ${{ environment: environment.label }}`}
              >
                <span className="flex items-center gap-2">
                  <SpeechProviderIcon provider={choice.provider} />
                  {CLOUD_SPEECH_LABELS[choice.provider]}
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}
