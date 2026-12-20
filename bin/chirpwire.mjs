#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const engine = require('../src/chirpwire_engine.js');

function usage() {
  return `ChirpWire: zero-dependency acoustic data-over-sound modem

Usage:
  node bin/chirpwire.mjs encode <message> --out hello.wav [--band audible|ultrasonic] [--ecc 8|16|32] [--order 4|8]
  node bin/chirpwire.mjs encode --in payload.bin --out payload.wav [options]
  node bin/chirpwire.mjs decode hello.wav [--band audible|ultrasonic] [--ecc 8|16|32] [--order 4|8] [--out recovered.bin] [--json]
  node bin/chirpwire.mjs roundtrip <message> [--snr dB] [--echo gain] [--clip level] [--offset samples] [--damage bytes] [options]

decode accepts 16-bit PCM WAV, mono or stereo, at 8000 to 192000 Hz and resamples it to 44100 Hz.

Options:
  --snr <dB>       channel noise level, -60 to 120 (roundtrip, default clean)
  --echo <gain>    echo strength, 0 to 1 (roundtrip, default 0)
  --echoDelay <n>  echo delay in samples, 0 to ${engine.MAX_ECHO_DELAY_SAMPLES} (roundtrip, default 1312)
  --clip <level>   hard clipping level, 0 to 1, where 0 is off (roundtrip, default 0)
  --offset <n>     leading silence in samples, 0 to ${engine.MAX_OFFSET_SAMPLES} (roundtrip, default 0)
  --damage <n>     corrupt n transmitted bytes, 0 to half of --ecc (roundtrip, default 0)
  --seed <n>       deterministic channel seed, 0 to 4294967295 (roundtrip)
  --random-offset  use seeded random leading silence up to 8000 samples (roundtrip)
  --ecc <n>        Reed-Solomon parity bytes: 8, 16, or 32 (default 16)
  --band <name>    audible or ultrasonic (default audible)
  --order <n>      FSK order: 4 or 8 (default 4)
`;
}

const FLAGS = new Set(['json', 'help', 'random-offset']);
const VALUES = new Set(['in', 'out', 'band', 'ecc', 'order', 'snr', 'echo', 'echoDelay', 'clip', 'offset', 'damage', 'seed']);

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (FLAGS.has(key)) {
      opts[key] = true;
    } else if (VALUES.has(key)) {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      opts[key] = argv[++i];
    } else {
      throw new Error(`Unknown option ${arg}`);
    }
  }
  return { positional, opts };
}

function numberOption(opts, key, fallback, min, max, whole) {
  if (opts[key] == null) return fallback;
  const value = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(opts[key]) ? Number(opts[key]) : NaN;
  if (!(value >= min && value <= max) || (whole && !Number.isInteger(value))) {
    throw new Error(`--${key} must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}, got ${JSON.stringify(opts[key])}`);
  }
  return value;
}

function choiceOption(opts, key, fallback, choices) {
  if (opts[key] == null) return fallback;
  const match = choices.find(choice => String(choice) === opts[key]);
  if (match == null) throw new Error(`--${key} must be one of ${choices.join(', ')}, got ${JSON.stringify(opts[key])}`);
  return match;
}

function modemOptions(opts) {
  return {
    band: choiceOption(opts, 'band', 'audible', Object.keys(engine.BANDS)),
    ecc: choiceOption(opts, 'ecc', 16, [8, 16, 32]),
    order: choiceOption(opts, 'order', 4, [4, 8])
  };
}

function channelOptions(opts, ecc) {
  return {
    snr: numberOption(opts, 'snr', null, -60, 120),
    echo: numberOption(opts, 'echo', 0, 0, 1),
    clip: numberOption(opts, 'clip', 0, 0, 1),
    offset: numberOption(opts, 'offset', 0, 0, engine.MAX_OFFSET_SAMPLES, true),
    damage: numberOption(opts, 'damage', 0, 0, ecc / 2, true),
    seed: numberOption(opts, 'seed', 0xC0DE2026, 0, 0xFFFFFFFF, true),
    echoDelaySamples: numberOption(opts, 'echoDelay', 1312, 0, engine.MAX_ECHO_DELAY_SAMPLES, true),
    randomOffset: Boolean(opts['random-offset'])
  };
}

function payloadBytes(text, opts) {
  if (opts.in) return new Uint8Array(readFileSync(resolve(opts.in)));
  if (text == null || text === '') throw new Error('A message or --in payload file is required');
  return engine.utf8Encode(text);
}

function telemetryLine(result) {
  return `crcOk=${result.crcOk} correctedBytes=${result.correctedBytes} snrDb=${result.snrDb?.toFixed(2)} bitRateBps=${result.bitRateBps?.toFixed(1)} frameOffsetSamples=${result.frameOffsetSamples}`;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, opts } = parseArgs(rest);
  if (!command || opts.help || command === 'help') {
    console.log(usage());
    return;
  }
  const modem = modemOptions(opts);
  const channel = channelOptions(opts, modem.ecc);

  if (command === 'encode') {
    const payload = payloadBytes(positional[0], opts);
    if (!opts.out) throw new Error('encode requires --out <file.wav>');
    const tx = engine.modulate(payload, modem);
    writeFileSync(resolve(opts.out), engine.encodeWav(tx.samples, tx.sampleRate));
    console.log(`ENCODED bytes=${payload.length} wav=${resolve(opts.out)} durationSec=${(tx.samples.length / tx.sampleRate).toFixed(3)} band=${tx.band} order=${tx.order} ecc=${tx.ecc} bitRateBps=${tx.bitRateBps.toFixed(1)}`);
    return;
  }

  if (command === 'decode') {
    const file = positional[0];
    if (!file) throw new Error('decode requires a WAV file path');
    const wav = engine.parseWav(new Uint8Array(readFileSync(resolve(file))));
    const result = engine.demodulate(wav.samples, { ...modem, sampleRate: wav.sampleRate });
    if (opts.json) {
      console.log(JSON.stringify({ ...result, payload: result.payload ? Array.from(result.payload) : undefined }, null, 2));
    } else if (result.ok) {
      console.log(`DECODED text=${JSON.stringify(result.text)}`);
      console.log(telemetryLine(result));
    } else {
      console.error(`DECODE_FAILED error=${result.error} frameOffsetSamples=${result.frameOffsetSamples} lockScore=${result.lockScore?.toFixed?.(3) ?? result.lockScore}`);
    }
    if (result.ok && opts.out) writeFileSync(resolve(opts.out), Buffer.from(result.payload));
    if (!result.ok) process.exitCode = 2;
    return;
  }

  if (command === 'roundtrip') {
    const payload = payloadBytes(positional[0], opts);
    const tx = engine.damageFrame(engine.modulate(payload, modem), channel.damage, channel.seed);
    const impaired = engine.impairSignal(tx.samples, channel);
    if (opts.out) writeFileSync(resolve(opts.out), engine.encodeWav(impaired, tx.sampleRate));
    const result = engine.demodulate(impaired, modem);
    const bitExact = result.ok && result.payload.length === payload.length && result.payload.every((x, i) => x === payload[i]);
    console.log(`ROUNDTRIP bitExact=${bitExact} inputBytes=${payload.length} channel=${JSON.stringify(channel)}`);
    if (result.ok) {
      console.log(`DECODED text=${JSON.stringify(result.text)}`);
      console.log(telemetryLine(result));
    } else {
      console.log(`DECODE_FAILED error=${result.error} frameOffsetSamples=${result.frameOffsetSamples} lockScore=${result.lockScore?.toFixed?.(3) ?? result.lockScore}`);
    }
    if (!bitExact) process.exitCode = 3;
    return;
  }

  throw new Error(`Unknown command ${JSON.stringify(command)}\n\n${usage()}`);
}

main().catch(error => {
  console.error(`chirpwire: ${error.message}`);
  process.exitCode = 1;
});
