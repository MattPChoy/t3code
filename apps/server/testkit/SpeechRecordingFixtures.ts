import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../src/config.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as SpeechRecordingStore from "../src/speech/SpeechRecordingStore.ts";

/** The real store over a temporary directory, with recording off as it is by default. */
export const layer = SpeechRecordingStore.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-speech-recordings-" })),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(NodeCrypto.layerSecureRandom),
  Layer.provide(NodeServices.layer),
  Layer.orDie,
);
