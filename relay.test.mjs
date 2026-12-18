import test from "node:test";
import assert from "node:assert/strict";
import { RelayClient } from "./src/relay-client.mjs";

test("stalled handshake and missing pong recover even without close event", t => {
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    close() {}
    send() {}
  };
  const client = new RelayClient(() => ({}));
  t.after(() => {client.stop(); globalThis.WebSocket = original;});
  client.relayUrl = "wss://example.invalid";
  const slot = client.slots[0];
  slot.connect();
  const first = slot.ws;
  t.mock.timers.tick(15000);
  t.mock.timers.tick(300);
  const second = slot.ws;
  assert.notEqual(first, second);
  second.dispatchEvent(new Event("open"));
  first.dispatchEvent(new Event("close"));
  assert.equal(client.getConnectedCount(), 1);
  t.mock.timers.tick(6000);
  t.mock.timers.tick(5000);
  t.mock.timers.tick(300);
  assert.ok(slot.ws && slot.ws !== second);
});

test("wake after stale heartbeat replaces socket and stop cancels pending reconnect", t => {
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const original = globalThis.WebSocket;
  let opens = 0;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN=1;
    readyState=1;
    constructor(){super();opens++;}
    close(){}
    send(){}
  };
  const client = new RelayClient(() => ({}));
  t.after(() => {client.stop(); globalThis.WebSocket=original;});
  client.relayUrl="wss://example.invalid";
  const slot=client.slots[0];
  slot.connect();
  slot.ws.dispatchEvent(new Event("open"));
  slot.lastPongAt=Date.now()-60000;
  t.mock.timers.tick(6000);
  assert.equal(client.getConnectedCount(),0);
  t.mock.timers.tick(300);
  assert.equal(opens,2);
  slot.ws.dispatchEvent(new Event("error"));
  client.stop();
  t.mock.timers.tick(60000);
  assert.equal(opens,2);
});
