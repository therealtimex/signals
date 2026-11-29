#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  SIGNALS_NODE_MODULE_ABI,
  SIGNALS_NODE_VERSION_WITH_PREFIX,
  assertSignalsNodeRuntime,
  assertSignalsNodeRuntimeCompatibility,
} from "./node-runtime-contract.mjs";

assert.equal(SIGNALS_NODE_VERSION_WITH_PREFIX, "v24.22.2");
assert.equal(SIGNALS_NODE_MODULE_ABI, "137");

assert.doesNotThrow(() => assertSignalsNodeRuntime());
assert.throws(
  () =>
    assertSignalsNodeRuntime({
      version: "v24.23.0",
      moduleAbi: SIGNALS_NODE_MODULE_ABI,
    }),
  /Node 24\.22\.2/,
);

const warnings = [];
assert.doesNotThrow(() =>
  assertSignalsNodeRuntimeCompatibility({
    version: "v24.23.0",
    moduleAbi: SIGNALS_NODE_MODULE_ABI,
    warn: (message) => warnings.push(message),
  }),
);
assert.equal(warnings.length, 1);
assert.match(warnings[0], /compatible module ABI 137/);

// #580 hard cutover: the previous runtime (Node 22.16.0, ABI 127) is rejected
// at build time and at installed-runtime startup.
assert.throws(
  () => assertSignalsNodeRuntime({ version: "v22.16.0", moduleAbi: "127" }),
  /requires Node 24\.22\.2 \(received v22\.16\.0\) and module ABI 137 \(received 127\)/,
);
assert.throws(
  () =>
    assertSignalsNodeRuntimeCompatibility({
      version: "v22.16.0",
      moduleAbi: "127",
      warn: () => {},
    }),
  /requires module ABI 137 for native dependencies; received Node v22\.16\.0 with ABI 127/,
);

assert.throws(
  () =>
    assertSignalsNodeRuntimeCompatibility({
      version: SIGNALS_NODE_VERSION_WITH_PREFIX,
      moduleAbi: "115",
      warn: () => {},
    }),
  /requires module ABI 137/,
);

console.log("OK: exact build contract and ABI-compatible runtime contract verified");
