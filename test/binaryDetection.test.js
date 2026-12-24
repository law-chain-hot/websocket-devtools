import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.readyState = FakeWebSocket.OPEN;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener() {}

  send() {}

  close() {}

  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener.call(this, event);
    }
  }
}

async function loadInjectedScript() {
  const injectedSource = await readFile(
    new URL("../src/content/injected.js", import.meta.url),
    "utf8",
  );
  const postedMessages = [];
  const pendingTimers = [];
  const fakeWindow = {
    WebSocket: FakeWebSocket,
    location: { href: "https://example.com/app" },
    addEventListener() {},
    postMessage(message) {
      postedMessages.push(message);
    },
  };
  fakeWindow.top = fakeWindow;

  const context = vm.createContext({
    ArrayBuffer,
    Blob,
    Date,
    JSON,
    Map,
    Math,
    TextDecoder,
    URL,
    Uint8Array,
    atob,
    btoa,
    clearInterval() {},
    clearTimeout() {},
    console,
    history: { pushState() {}, replaceState() {} },
    queueMicrotask(callback) {
      callback();
    },
    setInterval() {
      return 1;
    },
    setTimeout(callback) {
      pendingTimers.push(callback);
      return pendingTimers.length;
    },
    window: fakeWindow,
  });

  vm.runInContext(injectedSource, context);

  const flushTimers = () => {
    while (pendingTimers.length > 0) {
      const callback = pendingTimers.shift();
      callback();
    }
  };

  return { fakeWindow, postedMessages, flushTimers };
}

function captureMessageEvents(fakeWindow, postedMessages, flushTimers, payloads) {
  const socket = new fakeWindow.WebSocket("wss://example.com/socket");
  socket.emit("open", {});
  for (const data of payloads) {
    socket.emit("message", { data });
  }
  flushTimers();

  const events = [];
  for (const message of postedMessages) {
    if (message.type !== "websocket-event-batch") continue;
    for (const item of message.payload) {
      if (item.type === "message") {
        events.push(item);
      }
    }
  }
  return events;
}

test("keeps plain text protocol frames like ping/pong as text instead of binary", async () => {
  const { fakeWindow, postedMessages, flushTimers } = await loadInjectedScript();
  const textPayloads = [
    "ping",
    "pong",
    "test",
    "data",
    "echo",
    "true",
    "null",
    "1234",
    "1234567890123456",
    "cafe",
    "deadbeef",
    "WebSocketConnect",
  ];

  const events = captureMessageEvents(fakeWindow, postedMessages, flushTimers, textPayloads);
  assert.equal(events.length, textPayloads.length);

  for (let i = 0; i < textPayloads.length; i += 1) {
    assert.equal(
      events[i].isProtobuf,
      false,
      `expected "${textPayloads[i]}" to stay plain text`,
    );
    assert.equal(events[i].data, textPayloads[i]);
  }
});

test("still detects genuine base64 and hex binary payloads", async () => {
  const { fakeWindow, postedMessages, flushTimers } = await loadInjectedScript();
  const binaryPayloads = [
    "AQ==",
    "CgkKA2ZvbxgCEAE=",
    "0x0801120568656c6c6f",
    "0801120568656c6c6f",
  ];

  const events = captureMessageEvents(fakeWindow, postedMessages, flushTimers, binaryPayloads);
  assert.equal(events.length, binaryPayloads.length);

  for (let i = 0; i < binaryPayloads.length; i += 1) {
    assert.equal(
      events[i].isProtobuf,
      true,
      `expected "${binaryPayloads[i]}" to be detected as binary`,
    );
  }
});
