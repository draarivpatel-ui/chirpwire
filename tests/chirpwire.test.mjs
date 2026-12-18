import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const engine = require('../src/chirpwire_engine.js');

let assertionCount = 0;
function eq(actual, expected, message) {
  assertionCount++;
  assert.equal(actual, expected, message);
}
function deepEq(actual, expected, message) {
  assertionCount++;
  assert.deepEqual(actual, expected, message);
}
function truthy(value, message) {
  assertionCount++;
  assert.ok(value, message);
}
function falsey(value, message) {
  assertionCount++;
  assert.ok(!value, message);
}
function throwsExact(fn, pattern, message) {
  assertionCount++;
  assert.throws(fn, pattern, message);
}
function countAssertion(fn) {
  assertionCount++;
  fn();
}
after(() => {
  console.log(`EXACT_ASSERTION_COUNT ${assertionCount}`);
});

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
function randomBytes(random, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(random() * 256);
  return out;
}
function sameBytes(a, b, message) {
  eq(a.length, b.length, `${message}: byte length`);
  for (let i = 0; i < a.length; i++) eq(a[i], b[i], `${message}: byte ${i}`);
}

test('GF(256) arithmetic uses primitive polynomial 0x11D consistently', () => {
  eq(engine.gfExp.length, 255, 'reduced exponent table length');
  eq(engine.gfLog.length, 256, 'log table length');
  eq(engine.gfExp[0], 1, 'generator identity');
  eq(engine.gfExp[1], 2, 'primitive element');
  eq(engine.gfMul(0, 0), 0, 'zero multiplication');
  eq(engine.gfMul(1, 1), 1, 'identity multiplication');
  eq(engine.gfMul(2, 128), 0x1D, 'primitive reduction smoke value');
  for (const x of [1, 2, 3, 19, 87, 128, 255]) {
    eq(engine.gfMul(x, engine.gfInverse(x)), 1, `inverse law for ${x}`);
  }
  for (const [x, y] of [[3, 7], [83, 202], [255, 17]]) {
    eq(engine.gfDiv(engine.gfMul(x, y), y), x, `division reverses multiplication for ${x}/${y}`);
  }
});

test('CRC-32 exactly matches the IEEE 802.3 reference vector', () => {
  eq(engine.crc32(engine.utf8Encode('123456789')), 0xCBF43926, 'canonical CRC-32 vector');
  eq(engine.crc32(new Uint8Array()), 0, 'empty input CRC');
  eq(engine.crc32(new Uint8Array([0])), 0xD202EF8D, 'single zero byte CRC vector');
});

test('Reed-Solomon encoder is systematic and corrects exactly up to t byte errors', () => {
  const random = lcg(0xC0DE2026);
  for (const nsym of [8, 16, 32]) {
    const message = randomBytes(random, 57);
    const parity = engine.rsEncode(message, nsym);
    eq(parity.length, nsym, `parity length for nsym ${nsym}`);
    eq(engine.rsGeneratorPoly(nsym).length, nsym + 1, `generator degree for nsym ${nsym}`);
    const codeword = new Uint8Array(message.length + nsym);
    codeword.set(message);
    codeword.set(parity, message.length);
    deepEq(Array.from(engine.rsSyndromes(codeword, nsym)), new Array(nsym).fill(0), `all syndromes zero for nsym ${nsym}`);

    const corrupted = new Uint8Array(codeword);
    const positions = new Set();
    while (positions.size < nsym / 2) positions.add(Math.floor(random() * corrupted.length));
    const expectedPositions = Array.from(positions).sort((a, b) => a - b);
    for (const position of positions) corrupted[position] ^= 1 + Math.floor(random() * 255);
    const corrected = engine.rsCorrect(corrupted, nsym);
    falsey(corrected.uncorrectable, `correctable at t=${nsym / 2}`);
    eq(corrected.correctedBytes, nsym / 2, `exact corrected byte count at t=${nsym / 2}`);
    deepEq(corrected.positions, expectedPositions, `exact corrected positions at t=${nsym / 2}`);
    sameBytes(corrected.codeword, codeword, `bit-exact RS recovery at t=${nsym / 2}`);
  }
});

test('Reed-Solomon honestly reports corruption beyond its correction radius', () => {
  const random = lcg(99127);
  const message = randomBytes(random, 42);
  const nsym = 8;
  const parity = engine.rsEncode(message, nsym);
  const codeword = new Uint8Array([...message, ...parity]);
  const positions = new Set();
  while (positions.size < nsym / 2 + 4) positions.add(Math.floor(random() * codeword.length));
  for (const position of positions) codeword[position] ^= 1 + Math.floor(random() * 255);
  const result = engine.rsCorrect(codeword, nsym);
  truthy(result.uncorrectable, 'severe corruption is uncorrectable');
  eq(result.correctedBytes, 0, 'no false correction telemetry is reported');
});

test('RIFF/WAVE encoder and parser perform exact 16-bit PCM round trips', () => {
  const samples = new Float32Array(2048);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i / 8) * 0.61;
  const wav = engine.encodeWav(samples, engine.SAMPLE_RATE);
  eq(String.fromCharCode(...wav.slice(0, 4)), 'RIFF', 'RIFF magic');
  eq(String.fromCharCode(...wav.slice(8, 12)), 'WAVE', 'WAVE magic');
  eq(wav.length, 44 + samples.length * 2, 'exact WAV byte count');
  const parsed = engine.parseWav(wav);
  eq(parsed.sampleRate, engine.SAMPLE_RATE, 'sample rate round trip');
  eq(parsed.channels, 1, 'mono channel count');
  eq(parsed.samples.length, samples.length, 'PCM sample count round trip');
  let maxError = 0;
  for (let i = 0; i < samples.length; i++) maxError = Math.max(maxError, Math.abs(parsed.samples[i] - samples[i]));
  truthy(maxError < 2 / 32768 + 1e-7, '16-bit quantization error is within one quantization interval');
  throwsExact(() => engine.parseWav(new Uint8Array(20)), /INVALID_WAV/, 'short WAV rejected');
  const bad = new Uint8Array(wav);
  bad[0] = 88;
  throwsExact(() => engine.parseWav(bad), /RIFF\/WAVE magic/, 'bad WAV magic rejected');
});

function acousticRoundTrip(payload, options) {
  const tx = engine.modulate(payload, options);
  const wav = engine.encodeWav(tx.samples, tx.sampleRate);
  const parsed = engine.parseWav(wav);
  return {
    tx,
    result: engine.demodulate(parsed.samples, { ...options, sampleRate: parsed.sampleRate })
  };
}

test('clean acoustic WAV round trips succeed in both bands and both FSK orders', () => {
  for (const band of ['audible', 'ultrasonic']) {
    for (const order of [4, 8]) {
      const payload = engine.utf8Encode(`clean ${band} ${order}-FSK πόλη ✓`);
      const { tx, result } = acousticRoundTrip(payload, { band, order, ecc: 16 });
      truthy(result.ok, `${band} ${order}-FSK decode succeeds`);
      truthy(result.crcOk, `${band} ${order}-FSK CRC passes`);
      sameBytes(result.payload, payload, `${band} ${order}-FSK payload`);
      eq(Math.round(result.bitRateBps * 10), Math.round(tx.bitRateBps * 10), `${band} ${order}-FSK bit-rate telemetry`);
      eq(result.correctedBytes, 0, `${band} ${order}-FSK clean correction count`);
    }
  }
});

test('preamble correlation achieves exact sample-accurate locking across arbitrary leading silence', () => {
  const payload = engine.utf8Encode('offset lock');
  const tx = engine.modulate(payload, { band: 'audible', order: 4, ecc: 16 });
  for (const offset of [0, 1, 17, 1000, 4000, 7911]) {
    let samples = tx.samples;
    if (offset) {
      const shifted = new Float32Array(samples.length + offset);
      shifted.set(samples, offset);
      samples = shifted;
    }
    const result = engine.demodulate(samples, { band: 'audible', order: 4, ecc: 16 });
    truthy(result.ok, `decode succeeds at offset ${offset}`);
    eq(result.frameOffsetSamples, offset, `exact frame-start sample at offset ${offset}`);
    sameBytes(result.payload, payload, `payload at offset ${offset}`);
  }
});

test('hostile deterministic channel recovery repairs real byte errors bit-for-bit', () => {
  const payload = engine.utf8Encode('hostile channel recovery test payload');
  const options = { band: 'audible', order: 4, ecc: 32 };
  const tx = engine.modulate(payload, options);
  const impaired = engine.impairSignal(tx.samples, {
    snr: -8,
    echo: 0.45,
    clip: 0.45,
    offset: 4000,
    seed: 1
  });
  const result = engine.demodulate(impaired, options);
  truthy(result.ok, 'hostile channel decode succeeds');
  truthy(result.correctedBytes > 0, 'Reed-Solomon actually corrected corrupted bytes');
  truthy(result.crcOk, 'hostile channel CRC passes after correction');
  eq(result.frameOffsetSamples, 4000, 'hostile channel frame lock remains sample accurate');
  sameBytes(result.payload, payload, 'hostile channel payload');
});

test('jamming beyond the design envelope fails honestly with a machine-readable error', () => {
  const payload = engine.utf8Encode('hostile channel recovery test payload');
  const options = { band: 'audible', order: 4, ecc: 32 };
  const tx = engine.modulate(payload, options);
  const impaired = engine.impairSignal(tx.samples, {
    snr: -8,
    echo: 0.45,
    clip: 0.45,
    offset: 4000,
    seed: 2
  });
  const result = engine.demodulate(impaired, options);
  falsey(result.ok, 'jamming case must not claim success');
  truthy(['RS_UNCORRECTABLE', 'CRC_MISMATCH', 'PREAMBLE_NOT_FOUND', 'BAD_LENGTH_HEADER'].includes(result.error), 'honest failure code');
  falsey(result.crcOk, 'failed frame does not claim CRC success');
});

test('60 deterministic randomized payloads round-trip bit-exactly through acoustic WAV', () => {
  const random = lcg(424242);
  for (let iteration = 0; iteration < 60; iteration++) {
    const length = 1 + Math.floor(random() * 80);
    const payload = randomBytes(random, length);
    const band = iteration % 3 === 0 ? 'ultrasonic' : 'audible';
    const order = iteration % 4 === 0 ? 8 : 4;
    const ecc = [8, 16, 32][iteration % 3];
    const { result } = acousticRoundTrip(payload, { band, order, ecc });
    truthy(result.ok, `randomized iteration ${iteration} decodes`);
    truthy(result.crcOk, `randomized iteration ${iteration} CRC passes`);
    sameBytes(result.payload, payload, `randomized iteration ${iteration} payload`);
  }
});

test('binary payloads including NUL and high bytes survive exactly', () => {
  const payload = new Uint8Array([0, 1, 2, 3, 0, 255, 254, 253, 128, 127, 0, 90]);
  const { result } = acousticRoundTrip(payload, { band: 'audible', order: 4, ecc: 16 });
  truthy(result.ok, 'binary frame decodes');
  sameBytes(result.payload, payload, 'binary payload bytes');
});

test('multi-block Reed-Solomon framing supports payloads beyond one 255-byte GF codeword', () => {
  const random = lcg(0xB10C);
  const payload = randomBytes(random, 700);
  const { tx, result } = acousticRoundTrip(payload, { band: 'audible', order: 4, ecc: 32 });
  truthy(tx.rsBlocks.length >= 3, 'payload is split into multiple legal RS codewords');
  truthy(tx.rsBlocks.every(block => block.dataLength + block.parityLength <= 255), 'every RS block obeys the GF(256) length limit');
  truthy(result.ok, 'multi-block frame decodes');
  sameBytes(result.payload, payload, 'multi-block payload bytes');
});

test('seeded random leading silence is deterministic and sample-accurately recovered', () => {
  const payload = engine.utf8Encode('random offset');
  const options = { band: 'audible', order: 4, ecc: 16 };
  const tx = engine.modulate(payload, options);
  const first = engine.impairSignal(tx.samples, { snr: 8, randomOffset: true, seed: 12345 });
  const second = engine.impairSignal(tx.samples, { snr: 8, randomOffset: true, seed: 12345 });
  eq(first.appliedOffset, second.appliedOffset, 'same seed produces same random offset');
  truthy(first.appliedOffset >= 0 && first.appliedOffset < 8000, 'random offset is in the documented range');
  const result = engine.demodulate(first, options);
  truthy(result.ok, 'random-offset frame decodes');
  eq(result.frameOffsetSamples, first.appliedOffset, 'random offset is recovered exactly');
  sameBytes(result.payload, payload, 'random-offset payload');
});

test('the unrecoverable jamming preset is genuinely beyond the correction envelope', () => {
  const preset = engine.PRESETS['unrecoverable-jamming-limit'];
  const payload = engine.utf8Encode('default studio message');
  const tx = engine.modulate(payload, preset);
  const impaired = engine.impairSignal(tx.samples, { ...preset, seed: 0xC0DE2026 });
  const result = engine.demodulate(impaired, preset);
  falsey(result.ok, 'jamming preset does not falsely succeed');
  truthy(['RS_UNCORRECTABLE', 'CRC_MISMATCH', 'PREAMBLE_NOT_FOUND', 'BAD_LENGTH_HEADER'].includes(result.error), 'jamming preset failure code');
});

test('CLI encode, decode, and roundtrip commands work as subprocesses', () => {
  const temp = mkdtempSync(join(tmpdir(), 'chirpwire-test-'));
  const wavPath = join(temp, 'hello.wav');
  const node = process.execPath;
  const cli = join(projectRoot, 'bin', 'chirpwire.mjs');

  const encode = spawnSync(node, [cli, 'encode', 'Hello Code Olympics 2026!', '--out', wavPath, '--band', 'audible', '--ecc', '16'], { encoding: 'utf8' });
  eq(encode.status, 0, `encode exits cleanly: ${encode.stderr}`);
  truthy(encode.stdout.includes('ENCODED'), 'encode prints summary');

  const decode = spawnSync(node, [cli, 'decode', wavPath, '--band', 'audible', '--ecc', '16'], { encoding: 'utf8' });
  eq(decode.status, 0, `decode exits cleanly: ${decode.stderr}`);
  truthy(decode.stdout.includes('Hello Code Olympics 2026!'), 'decode prints payload text');
  truthy(decode.stdout.includes('crcOk=true'), 'decode prints CRC telemetry');
  truthy(decode.stdout.includes('correctedBytes='), 'decode prints RS telemetry');

  const roundtrip = spawnSync(node, [cli, 'roundtrip', 'Secret payload', '--snr', '8', '--echo', '0.25', '--clip', '0.7', '--offset', '4000'], { encoding: 'utf8' });
  eq(roundtrip.status, 0, `roundtrip exits cleanly: ${roundtrip.stderr}`);
  truthy(roundtrip.stdout.includes('ROUNDTRIP bitExact=true'), 'roundtrip verifies bit-exact recovery');
});

test('zero-dependency and zero-external-URL hygiene is strict', () => {
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  deepEq(pkg.dependencies, {}, 'runtime dependencies are empty');
  deepEq(pkg.devDependencies, {}, 'development dependencies are empty');
  eq(pkg.scripts.test, 'node --test tests/chirpwire.test.mjs', 'one-command test script');

  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (/\.(js|mjs|html|css|json|webmanifest)$/.test(entry)) files.push(path);
    }
  }
  walk(projectRoot);
  truthy(files.length >= 8, 'hygiene scan covers project files');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    falsey(/https?:\/\//i.test(text), `no external URL in ${file}`);
    falsey(/(?:^|\n)\s*import\s+[^('"].*from\s+['"](?!node:)/.test(text), `no non-node package import in ${file}`);
  }
});

test('browser studio exposes curated presets and offline shell files', () => {
  deepEq(Object.keys(engine.PRESETS).sort(), [
    'clean-retro-chirp',
    'clipped-mic-recovery',
    'echo-hallway-multipath',
    'near-ultrasonic-whisper',
    'noisy-cafe-8db-fec',
    'unrecoverable-jamming-limit'
  ].sort(), 'exactly six curated preset keys');
  const index = readFileSync(join(projectRoot, 'index.html'), 'utf8');
  truthy(index.includes('src/chirpwire_engine.js'), 'browser loads local engine');
  truthy(index.includes('src/app.js'), 'browser loads local studio script');
  truthy(index.includes('Spectrogram Waterfall'), 'spectrogram UI exists');
  truthy(index.includes('Channel Impairment Lab'), 'impairment lab UI exists');
  countAssertion(() => JSON.parse(readFileSync(join(projectRoot, 'manifest.webmanifest'), 'utf8')));
});
