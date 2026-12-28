import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RealtimeVoiceStream,
  type RealtimeSocket,
} from "../apps/server/src/voice-stream.ts";

type Listener = (event: { data?: unknown; error?: { message?: string } }) => void;

class FakeSocket implements RealtimeSocket {
  readonly sent: Record<string, unknown>[] = [];
  readonly listeners = new Map<string, Listener[]>();
  closed = false;
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", {});
  }
  emit(type: string, event: { data?: unknown; error?: { message?: string } }) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  message(payload: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

async function readEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
): Promise<Record<string, unknown>> {
  let text = "";
  while (!text.includes("\n\n")) {
    const part = await reader.read();
    if (part.done) break;
    text += decoder.decode(part.value, { stream: true });
  }
  const line = text.split("\n").find((item) => item.startsWith("data: "));
  assert.ok(line, `expected an SSE data line, got ${JSON.stringify(text)}`);
  return JSON.parse(line.slice(6)) as Record<string, unknown>;
}

test("realtime voice stream configures DashScope, forwards PCM and streams partials", async () => {
  let socket: FakeSocket | undefined;
  let clock = 1_000;
  const stream = new RealtimeVoiceStream({
    apiKey: "test-dashscope-key",
    realtimeUrl: "wss://example.test/realtime",
    createSocket: (url, headers) => {
      assert.equal(url, "wss://example.test/realtime");
      assert.equal(headers.Authorization, "Bearer test-dashscope-key");
      socket = new FakeSocket();
      return socket;
    },
    now: () => clock,
  });
  assert.equal(stream.available, true);
  const start = stream.start("owner", { billingOwner: "billing-owner", language: "zh" });
  assert.ok(socket);
  const current = socket;
  current.emit("open", {});
  assert.equal(current.sent[0]?.type, "session.update");
  const config = current.sent[0]?.session as Record<string, unknown>;
  assert.equal(config.input_audio_format, "pcm");
  assert.equal(config.sample_rate, 16_000);
  assert.deepEqual(config.input_audio_transcription, { language: "zh" });
  assert.equal((config.turn_detection as Record<string, unknown>).type, "server_vad");
  current.message({ type: "session.updated" });
  const { id, sampleRate } = await start;
  assert.equal(sampleRate, 16_000);

  const controller = new AbortController();
  const response = stream.subscribe("owner", id, controller.signal);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  clock += 1_000;
  const audio = new Uint8Array(16_000);
  audio[0] = 1;
  audio[1] = 2;
  stream.append("owner", id, audio);
  const appendEvent = current.sent.at(-1);
  assert.equal(appendEvent?.type, "input_audio_buffer.append");
  assert.equal(appendEvent?.audio, Buffer.from(audio).toString("base64"));

  current.message({
    type: "conversation.item.input_audio_transcription.text",
    text: "你好",
    stash: "世界",
  });
  assert.deepEqual(await readEvent(reader, decoder), { text: "你好世界" });
  current.message({ type: "conversation.item.input_audio_transcription.completed", transcript: "你好世界" });
  assert.deepEqual(await readEvent(reader, decoder), { text: "你好世界" });

  current.message({
    type: "conversation.item.input_audio_transcription.text",
    text: "",
    stash: "第二句",
  });
  assert.deepEqual(await readEvent(reader, decoder), { text: "你好世界 第二句" });
  current.message({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "第二句",
  });
  assert.deepEqual(await readEvent(reader, decoder), { text: "你好世界 第二句" });

  const finish = stream.finish("owner", id);
  assert.equal(current.sent.at(-1)?.type, "session.finish");
  current.message({ type: "session.finished" });
  assert.deepEqual(await readEvent(reader, decoder), {
    text: "你好世界 第二句",
    final: true,
  });
  const result = await finish;
  assert.equal(result.text, "你好世界 第二句");
  assert.equal(result.billingOwner, "billing-owner");
  assert.equal(result.seconds, 0.5);
  assert.equal(current.closed, true);
  await reader.cancel().catch(() => {});
});

test("realtime voice stream isolates owners and reports upstream errors", async () => {
  let socket: FakeSocket | undefined;
  const stream = new RealtimeVoiceStream({
    apiKey: "test-key",
    createSocket: () => {
      socket = new FakeSocket();
      return socket;
    },
  });
  const start = stream.start("owner");
  const current = socket!;
  current.emit("open", {});
  current.message({ type: "session.updated" });
  const { id } = await start;
  assert.throws(() => stream.append("stranger", id, new Uint8Array([1])), { status: 404 });
  assert.throws(() => stream.subscribe("stranger", id), { status: 404 });
  stream.cancel("stranger", id);
  assert.equal(current.closed, false);

  current.message({
    type: "error",
    error: { code: "InvalidParameter", message: "secret upstream detail must not leak" },
  });
  assert.throws(() => stream.append("owner", id, new Uint8Array([1])), {
    status: 502,
    message: "Voice streaming failed. Tap the microphone to try again.",
  });
  await assert.rejects(stream.finish("owner", id), { status: 502 });
  assert.equal(current.closed, true);
});

test("realtime voice stream rejects start errors and is unavailable without a key", async () => {
  const unavailable = new RealtimeVoiceStream({ apiKey: "" });
  assert.equal(unavailable.available, false);
  await assert.rejects(unavailable.start("owner"), { status: 503 });

  let socket: FakeSocket | undefined;
  const stream = new RealtimeVoiceStream({
    apiKey: "test-key",
    createSocket: () => {
      socket = new FakeSocket();
      return socket;
    },
  });
  const start = stream.start("owner");
  const current = socket!;
  current.emit("open", {});
  current.message({ type: "error", error: { code: "BadKey" } });
  await assert.rejects(start, { status: 502 });
  assert.equal(current.closed, true);
});
