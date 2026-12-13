/**
 * Wake inference thread. Runs the three local ONNX models with the WebAssembly backend of
 * ONNX Runtime, one thread, no network. The parent sends 80 ms chunks of 48 kHz PCM and gets
 * one reply per chunk; it never sends more than a few chunks ahead. Nothing is logged.
 */
import { parentPort, workerData, type MessagePort } from "node:worker_threads";

import * as ort from "onnxruntime-web";

import { Downsampler, WAKE_CHUNK_SAMPLES, WAKE_SHAPES, WakeFeatures, type WakeModelRunner } from "./wake-features.js";
import { isWakeModelBytes, type WakeModelBytes, type WakeReply } from "./wake-protocol.js";

function requirePort(): MessagePort {
  if (parentPort === null) {
    throw new Error("wake worker must run as a worker thread");
  }
  return parentPort;
}
const port = requirePort();

const post = (reply: WakeReply): void => {
  port.postMessage(reply);
};

async function session(model: Uint8Array): Promise<{ run: (input: ort.Tensor) => Promise<ort.Tensor> }> {
  const created = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  const [input] = created.inputNames;
  const [output] = created.outputNames;
  if (input === undefined || output === undefined) {
    throw new Error("wake model has no input or output");
  }
  return {
    run: async (tensor) => {
      const result = await created.run({ [input]: tensor });
      const value = result[output];
      if (value?.type !== "float32") {
        throw new Error("wake model output is not float32");
      }
      return value;
    },
  };
}

const floats = (tensor: ort.Tensor): Float32Array => {
  const data = tensor.data;
  if (!(data instanceof Float32Array)) {
    throw new Error("wake model output is not float32");
  }
  return data;
};

async function start(models: WakeModelBytes): Promise<void> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = "fatal";
  const [mel, embedding, wake] = await Promise.all([session(models.mel), session(models.embedding), session(models.wake)]);
  const { melBins, melWindow, embeddingSize, featureWindow } = WAKE_SHAPES;
  const runner: WakeModelRunner = {
    melspectrogram: async (samples) => floats(await mel.run(new ort.Tensor("float32", samples.slice(), [1, samples.length]))),
    embedding: async (window) =>
      floats(await embedding.run(new ort.Tensor("float32", window.slice(), [1, melWindow, melBins, 1]))),
    score: async (features) => {
      const data = floats(await wake.run(new ort.Tensor("float32", features.slice(), [1, featureWindow, embeddingSize])));
      return data.length === 1 ? (data[0] ?? Number.NaN) : Number.NaN;
    },
  };
  const downsampler = new Downsampler();
  const features = new WakeFeatures(runner);

  // Chunks are scored strictly in arrival order.
  let queue = Promise.resolve();
  let failed = false;
  port.on("message", (chunk: unknown) => {
    queue = queue.then(async () => {
      if (failed) {
        return;
      }
      if (!(chunk instanceof Int16Array) || chunk.length !== WAKE_CHUNK_SAMPLES) {
        failed = true;
        post({ type: "failed" });
        return;
      }
      try {
        const score = await features.push(downsampler.process(chunk));
        chunk.fill(0);
        post(score === undefined ? { type: "warming" } : { type: "score", value: score });
      } catch {
        failed = true;
        post({ type: "failed" });
      }
    });
  });
  post({ type: "ready" });
}

const models: unknown = workerData;
if (isWakeModelBytes(models)) {
  start(models).catch(() => {
    post({ type: "failed" });
  });
} else {
  post({ type: "failed" });
}
