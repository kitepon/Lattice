import { spawn, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sensorNodeRuntimeFlags } from './sensor-node-runtime.mjs';

// The sensor CLI re-launches itself once without this flag (about 45 ms per call), so pass it as the bundled launcher does.
const WASM_LIFTOFF_FLAG = '--liftoff-only';

export const LATTICE_SENSOR_CLI = fileURLToPath(
  new URL('../sensor/dist/bin/lattice-sensor.js', import.meta.url),
);

export class SensorRuntimeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SensorRuntimeError';
    this.code = 'LATTICE_SENSOR_UNAVAILABLE';
  }
}

function assertBundledSensor() {
  try {
    const info = lstatSync(LATTICE_SENSOR_CLI);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('not a regular file');
  } catch (error) {
    throw new SensorRuntimeError(`bundled sensor is unavailable: ${error.message}`);
  }
}

export function sensorCliInvocation(args) {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw new TypeError('sensor args must be an array of strings');
  }
  assertBundledSensor();
  return Object.freeze({
    command: process.execPath,
    args: Object.freeze([WASM_LIFTOFF_FLAG, ...sensorNodeRuntimeFlags(), LATTICE_SENSOR_CLI, ...args]),
  });
}

export function invokeSensorCli(run, args, options) {
  if (typeof run !== 'function') throw new TypeError('run must be a function');
  const invocation = sensorCliInvocation(args);
  return run(invocation.command, invocation.args, options);
}

export function spawnSensorCli(args, options = {}) {
  const invocation = sensorCliInvocation(args);
  return spawn(invocation.command, invocation.args, { ...options, shell: false });
}

export function spawnSensorCliSync(args, options = {}) {
  const invocation = sensorCliInvocation(args);
  return spawnSync(invocation.command, invocation.args, { ...options, shell: false });
}
