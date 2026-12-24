import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  activeAudioPriority,
  addAudioGrant,
  type AudioGrant,
  moveAudioGrant,
  pickAudioGrant,
} from "./destination.ts";

const environmentId = EnvironmentId.make("env");
const routed = (id: string, model: string): AudioGrant => ({
  id,
  destination: { kind: "cloud", provider: "openrouter", environmentId, model },
});
const device: AudioGrant = { id: "device", destination: { kind: "device" } };
const first = routed("first", "a/one");

describe("audio destination priority", () => {
  it("lists a destination once, telling OpenRouter models apart", () => {
    const list = addAudioGrant([first], routed("again", "a/one"));
    expect(list).toEqual([first]);
    expect(addAudioGrant(list, routed("other", "a/two"))).toHaveLength(2);
  });

  it("reorders, and picks the first usable entry in rank order", () => {
    const list = moveAudioGrant([first, device], "device", "up");
    expect(list).toEqual([device, first]);
    expect(moveAudioGrant(list, "device", 5)).toEqual([first, device]);
    expect(pickAudioGrant(list, () => true)).toEqual({ grant: device, index: 0 });
    expect(pickAudioGrant(list, (grant) => grant === first)).toEqual({ grant: first, index: 1 });
    expect(pickAudioGrant(list, () => false)).toBeNull();
  });

  it("lists a pending cloud entry only once its key is saved", () => {
    const pending = { pending: first, previous: [device], replace: false };
    expect(activeAudioPriority(pending, null)).toEqual([device]);
    expect(activeAudioPriority(pending, "true")).toEqual([device, first]);
    expect(activeAudioPriority({ ...pending, replace: true }, "true")).toEqual([first]);
    // An unreadable marker sends audio nowhere.
    expect(activeAudioPriority(pending, undefined)).toEqual([]);
  });
});
