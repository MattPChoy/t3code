import { T, useGT } from "gt-react";

import { type BrowserMicrophone, updateMicrophoneOrder } from "../../speech/browserMicrophones";
import {
  type MicrophoneEntry,
  forgetMicrophone,
  microphoneEntryKey,
  moveMicrophone,
  preferredMicrophone,
} from "../../speech/microphoneOrder";
import { InUseBadge, SortableOrderList, SortableOrderRow } from "./SortableOrderList";

/** The saved microphone order. */
export function MicrophoneOrderList(props: {
  readonly order: ReadonlyArray<MicrophoneEntry>;
  readonly devices: ReadonlyArray<BrowserMicrophone>;
}) {
  const gt = useGT();
  const { order, devices } = props;
  const keys = order.map(microphoneEntryKey);
  const inUse = microphoneEntryKey(preferredMicrophone(order, devices));
  // Device ids stay hidden until microphone permission, so connection is unknown before it.
  const devicesKnown = devices.some((device) => device.deviceId);
  const move = (key: string, steps: number) =>
    updateMicrophoneOrder((current) => moveMicrophone(current, key, steps));

  return (
    <SortableOrderList label={gt`Microphones, preferred first`} ids={keys} onMove={move}>
      {order.map((entry, index) => {
        const key = microphoneEntryKey(entry);
        const device =
          entry.kind === "device"
            ? devices.find((candidate) => candidate.deviceId === entry.deviceId)
            : undefined;
        const name =
          entry.kind === "default"
            ? gt`System default`
            : entry.label || device?.label || gt`Saved microphone`;
        return (
          <SortableOrderRow
            key={key}
            id={key}
            name={name}
            position={index + 1}
            count={order.length}
            badge={
              key === inUse ? (
                <InUseBadge>
                  <T>In use</T>
                </InUseBadge>
              ) : entry.kind === "device" && devicesKnown && !device ? (
                <span className="text-2xs text-muted-foreground">
                  <T>Not connected</T>
                </span>
              ) : null
            }
            onMove={(steps) => move(key, steps)}
            remove={
              entry.kind === "device"
                ? {
                    label: gt`Forget ${{ name }}`,
                    onRemove: () =>
                      updateMicrophoneOrder((current) => forgetMicrophone(current, key)),
                  }
                : undefined
            }
          />
        );
      })}
    </SortableOrderList>
  );
}
