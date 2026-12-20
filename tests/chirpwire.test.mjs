import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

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
    'burst-damage-repair',
    'clean-retro-chirp',
    'clipped-mic-recovery',
    'echo-hallway-multipath',
    'near-ultrasonic-whisper',
    'noisy-cafe-8db-fec',
    'unrecoverable-jamming-limit'
  ].sort(), 'exactly seven curated preset keys');
  const index = readFileSync(join(projectRoot, 'index.html'), 'utf8');
  truthy(index.includes('src/chirpwire_engine.js'), 'browser loads local engine');
  truthy(index.includes('src/app.js'), 'browser loads local studio script');
  truthy(index.includes('Spectrogram Waterfall'), 'spectrogram UI exists');
  truthy(index.includes('Channel Impairment Lab'), 'impairment lab UI exists');
  countAssertion(() => JSON.parse(readFileSync(join(projectRoot, 'manifest.webmanifest'), 'utf8')));
});

test('favicon assets and accessible receive markup regress cleanly', () => {
  const index = readFileSync(join(projectRoot, 'index.html'), 'utf8');
  const head = index.slice(index.indexOf('<head>'), index.indexOf('</head>'));
  truthy(/<link\s+rel="icon"\s+href="favicon\.ico"\s+sizes="64x64">/.test(head), 'legacy favicon is linked locally');
  truthy(/<link\s+rel="icon"\s+href="icon\.svg"\s+type="image\/svg\+xml">/.test(head), 'SVG favicon is linked locally');
  truthy(/<link\s+rel="apple-touch-icon"\s+href="icon-192\.png">/.test(head), 'PNG touch icon is linked locally');

  const ico = readFileSync(join(projectRoot, 'favicon.ico'));
  eq(ico.readUInt16LE(0), 0, 'ICO reserved header');
  eq(ico.readUInt16LE(2), 1, 'ICO image type');
  eq(ico.readUInt16LE(4), 1, 'ICO image count');
  eq(ico[6], 64, 'ICO width');
  eq(ico[7], 64, 'ICO height');

  const png = readFileSync(join(projectRoot, 'icon-192.png'));
  eq(png[0], 0x89, 'PNG signature byte');
  eq(png.slice(1, 4).toString('latin1'), 'PNG', 'PNG signature text');
  eq(png.readUInt32BE(16), 192, 'PNG icon width');
  eq(png.readUInt32BE(20), 192, 'PNG icon height');

  const svg = readFileSync(join(projectRoot, 'icon.svg'), 'utf8');
  truthy(svg.includes('viewBox="0 0 64 64"'), 'SVG icon has its deterministic viewBox');
  truthy(svg.includes('#41e8ff'), 'SVG icon uses the ChirpWire waveform color');

  const manifest = JSON.parse(readFileSync(join(projectRoot, 'manifest.webmanifest'), 'utf8'));
  deepEq(manifest.icons.map(icon => icon.src), ['icon-192.png', 'icon.svg'], 'manifest uses only local icons');
  deepEq(manifest.icons.map(icon => icon.type), ['image/png', 'image/svg+xml'], 'manifest icon MIME types');

  const inputTags = index.match(/<input\b[^>]*\bid="wavFile"[^>]*>/g) || [];
  eq(inputTags.length, 1, 'exactly one WAV file input');
  const labels = [...index.matchAll(/<label\b[^>]*\bfor="wavFile"[^>]*>([\s\S]*?)<\/label>/g)];
  eq(labels.length, 1, 'exactly one explicit label is associated with the WAV file input');
  truthy(labels[0][1].includes('Decode an external ChirpWire WAV file'), 'visible file-input instructions are the programmatic label');

  const byteMapTags = index.match(/<div\b[^>]*\bid="byteMap"[^>]*>/g) || [];
  eq(byteMapTags.length, 1, 'exactly one byte map element');
  truthy(/\brole="img"/.test(byteMapTags[0]), 'byte map has a role that permits its accessible name');
  truthy(/\baria-label="Reed-Solomon repaired byte positions"/.test(byteMapTags[0]), 'byte map keeps its accessible description');
});

test('impairment sliders, canvas instruments and result regions carry programmatic labels', () => {
  const index = readFileSync(join(projectRoot, 'index.html'), 'utf8');
  const labelBlocks = [...index.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)];
  const tagsFor = (element, id) => index.match(new RegExp(`<${element}\\b[^>]*\\bid="${id}"[^>]*>`, 'g')) || [];

  for (const [id, outId, name] of [
    ['damage', 'damageOut', 'Burst / Symbol Damage'],
    ['snr', 'snrOut', 'AWGN noise'],
    ['echo', 'echoOut', 'Room echo / multipath'],
    ['clip', 'clipOut', 'Hard microphone clipping'],
    ['offset', 'offsetOut', 'Leading silence offset']
  ]) {
    const inputs = tagsFor('input', id);
    eq(inputs.length, 1, `${id}: exactly one slider input`);
    truthy(/\btype="range"/.test(inputs[0]), `${id}: input is a range slider`);
    const names = labelBlocks.filter(([, attrs]) => new RegExp(`\\bfor="${id}"`).test(attrs));
    eq(names.length, 1, `${id}: exactly one label points at the slider`);
    eq(names[0][2].trim(), name, `${id}: programmatic name is the visible name`);
    const wrapped = labelBlocks.some(([, attrs, inner]) => !/\bfor=/.test(attrs) && new RegExp(`<input\\b[^>]*\\bid="${id}"`).test(inner));
    falsey(wrapped, `${id}: slider is not wrapped by an implicit label`);
    const readouts = tagsFor('output', outId);
    eq(readouts.length, 1, `${outId}: exactly one value readout`);
    truthy(new RegExp(`\\bfor="${id}"`).test(readouts[0]), `${outId}: readout names its slider`);
    truthy(new RegExp(`\\baria-describedby="${outId}"`).test(inputs[0]), `${id}: slider describes itself with its readout`);
    truthy(/\baria-live="off"/.test(readouts[0]), `${outId}: readout does not repeat what the slider announces`);
  }

  /* A readout is labelable too, so an implicit label that wrapped one used to name the readout instead of its slider. */
  for (const [, attrs, inner] of labelBlocks) {
    if (/\bfor=/.test(attrs)) continue;
    const controls = inner.match(/<(?:input|select|textarea|output|button|meter|progress)\b/g) || [];
    eq(controls.length, 1, `implicit label wraps exactly one control: ${inner.trim().replace(/\s+/g, ' ').slice(0, 48)}`);
    falsey(/<output\b/.test(inner), 'no implicit label wraps a value readout');
  }

  const bandLabels = labelBlocks.filter(([, attrs]) => /\bfor="band"/.test(attrs));
  eq(bandLabels.length, 1, 'acoustic band picker has exactly one explicit label');
  eq(bandLabels[0][2].trim(), 'Acoustic band', 'acoustic band label carries its visible name');
  const bandSelect = index.match(/<select\b[^>]*\bid="band"[^>]*>/)[0];
  truthy(/\baria-describedby="bandRange"/.test(bandSelect), 'acoustic band picker points at its tone range');
  truthy(index.includes(`>Tones from ${engine.BANDS.audible.minHz} to ${engine.BANDS.audible.maxHz} Hz</p>`), 'default tone range is visible text under the picker');
  for (const [value, key] of [['audible', 'audible'], ['ultrasonic', 'ultrasonic']]) {
    const option = index.match(new RegExp(`<option\\b[^>]*\\bvalue="${value}"[^>]*>([^<]*)<\\/option>`)) || [];
    eq(option[1], engine.BANDS[key].name, `${value} option shows the documented band name on its own`);
  }

  for (const [id, name] of [['scope', 'Oscilloscope'], ['spectrogram', 'Spectrogram'], ['energy', 'Goertzel tone energy']]) {
    const opening = index.match(new RegExp(`<canvas\\b[^>]*\\bid="${id}"[^>]*>`)) || [];
    const fallback = index.match(new RegExp(`<canvas\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</canvas>`)) || [];
    eq(opening.length, 1, `${id}: one canvas`);
    truthy(/\brole="img"/.test(opening[0]), `${id}: canvas is exposed as an image`);
    truthy(new RegExp(`\\baria-label="${name}: [^"]+"`).test(opening[0]), `${id}: canvas has a descriptive accessible name`);
    truthy(fallback[1].trim().length >= 40, `${id}: canvas keeps fallback text for browsers without canvas support`);
  }
  const audible = `${engine.BANDS.audible.minHz} to ${engine.BANDS.audible.maxHz} Hz`;
  truthy(index.includes(`aria-label="Spectrogram: tone energy over time across the ${audible} band"`), 'spectrogram name states the default acoustic band');
  truthy(/<p\s+id="spectroCaption"\s+class="canvas-caption"\s+aria-hidden="true"><\/p>/.test(index), 'visible frequency caption is one element whose facts the canvas name already carries');

  for (const id of ['txStatus', 'telemetry']) {
    const region = index.match(new RegExp(`<(?:p|pre)\\b[^>]*\\bid="${id}"[^>]*>`)) || [];
    eq(region.length, 1, `${id}: one result region`);
    truthy(/\brole="status"/.test(region[0]), `${id}: is a status region`);
    truthy(/\baria-live="polite"/.test(region[0]), `${id}: announces changes politely`);
  }
  truthy(/<meta\s+name="description"\s+content="[^"]{50,}?">/.test(index), 'page declares a description for search engines');
});

/* Synthesize a frame directly at another rate, the way a phone's own converter would capture it.
   Nothing here uses the engine's resampler, so an inverted or drifting ratio cannot cancel out. */
function synthesizeAt(tx, rate, leadSeconds) {
  const lead = Math.round(leadSeconds * rate);
  const symbolSeconds = engine.SYMBOL_SAMPLES / engine.SAMPLE_RATE;
  const taperSeconds = 24 / engine.SAMPLE_RATE;
  const length = Math.floor(tx.symbols.length * symbolSeconds * rate);
  const out = new Float32Array(lead + length);
  for (let n = 0; n < length; n++) {
    const time = n / rate;
    const index = Math.min(tx.symbols.length - 1, Math.floor(time / symbolSeconds));
    const into = time - index * symbolSeconds;
    const edge = Math.min(1, Math.max(0, into) / taperSeconds, Math.max(0, symbolSeconds - into) / taperSeconds);
    const envelope = 0.5 - 0.5 * Math.cos(Math.PI * edge);
    out[lead + n] = 0.6 * envelope * Math.cos(2 * Math.PI * tx.frequencies[tx.symbols[index]] * time);
  }
  return out;
}

function stereoWav(samples, rate) {
  const bytes = Buffer.alloc(44 + samples.length * 4);
  bytes.write('RIFF', 0, 'latin1');
  bytes.writeUInt32LE(36 + samples.length * 4, 4);
  bytes.write('WAVEfmt ', 8, 'latin1');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'latin1');
  bytes.writeUInt32LE(samples.length * 4, 40);
  samples.forEach((x, i) => {
    bytes.writeInt16LE(Math.round(x * 32767), 44 + i * 4);
    bytes.writeInt16LE(Math.round(x * 0.5 * 32767), 46 + i * 4);
  });
  return new Uint8Array(bytes);
}

test('WAV recordings captured at 48, 32, 24 and 16 kHz decode in mono and stereo', () => {
  const payload = engine.utf8Encode('phone recording, 48 kHz and friends');
  const cases = [
    [48000, 'audible', 4], [48000, 'audible', 8], [48000, 'ultrasonic', 4], [48000, 'ultrasonic', 8],
    [32000, 'audible', 4], [24000, 'audible', 4], [16000, 'audible', 4], [16000, 'audible', 8]
  ];
  for (const [rate, band, order] of cases) {
    const options = { band, order, ecc: 16 };
    const tx = engine.modulate(payload, options);
    const captured = synthesizeAt(tx, rate, 0.1);
    const nativeLock = engine.demodulate(synthesizeAt(tx, engine.SAMPLE_RATE, 0.1), options).frameOffsetSamples;
    for (const [layout, wav] of [['mono', engine.encodeWav(captured, rate)], ['stereo', stereoWav(captured, rate)]]) {
      const label = `${rate} Hz ${band} ${order}-FSK ${layout}`;
      const parsed = engine.parseWav(wav);
      eq(parsed.sampleRate, rate, `${label}: header rate`);
      const result = engine.demodulate(parsed.samples, { ...options, sampleRate: parsed.sampleRate });
      truthy(result.ok, `${label}: decodes`);
      eq(result.correctedBytes, 0, `${label}: needs no repair`);
      eq(result.text, 'phone recording, 48 kHz and friends', `${label}: payload`);
      truthy(Math.abs(result.frameOffsetSamples - nativeLock) <= 2, `${label}: frame lock ${result.frameOffsetSamples} matches the 44.1 kHz lock ${nativeLock}`);
    }
  }
});

test('recordings that open with silence decode at every supported rate', () => {
  const text = 'native 11025';
  for (const [band, order, rates] of [
    ['audible', 4, [8000, 11025, 22050, 44100, 48000, 96000, 192000]],
    ['ultrasonic', 8, [44100, 48000, 192000]]
  ]) {
    const options = { band, order, ecc: 16 };
    const tx = engine.modulate(engine.utf8Encode(text), options);
    for (const rate of rates) {
      for (const lead of [0.05, 0.1]) {
        const result = engine.demodulate(synthesizeAt(tx, rate, lead), { ...options, sampleRate: rate });
        eq(result.text, text, `${rate} Hz ${band} ${order}-FSK after ${lead} s of silence: ${result.error}`);
      }
    }
  }
});

test('resampler matches an ideal sine, is deterministic, and refuses unusable rates', () => {
  for (const [from, hz] of [[48000, 1000], [48000, 17500], [32000, 3000], [16000, 3000], [96000, 3000]]) {
    const input = Float32Array.from({ length: Math.floor(from / 4) }, (_, i) => Math.sin(2 * Math.PI * hz * i / from));
    const output = engine.resample(input, from, 44100);
    eq(output.length, Math.ceil(input.length * 44100 / from), `${from} Hz output length`);
    let worst = 0;
    for (let i = 500; i < output.length - 500; i++) {
      worst = Math.max(worst, Math.abs(output[i] - Math.sin(2 * Math.PI * hz * i / 44100)));
    }
    truthy(worst < 0.001, `${hz} Hz from ${from} Hz stays within 0.001 of ideal, worst ${worst}`);
    deepEq(engine.resample(input, from, 44100), output, `${from} Hz conversion repeats exactly`);
  }
  const alias = Float32Array.from({ length: 24000 }, (_, i) => Math.sin(2 * Math.PI * 30000 * i / 96000));
  truthy(engine.resample(alias, 96000, 44100).slice(500, -500).every(x => Math.abs(x) < 0.001), 'tones above the new Nyquist limit are removed');
  const native = new Float32Array([0.1, -0.2, 0.3]);
  eq(engine.resample(native, 44100, 44100), native, '44.1 kHz input passes through untouched');
  throwsExact(() => engine.demodulate(new Float32Array(9000), { band: 'ultrasonic', sampleRate: 32000 }), /SAMPLE_RATE_TOO_LOW/, '32 kHz cannot carry the near-ultrasonic band');
  for (const rate of [0, 1, 7999, 192001, 44100.5, NaN]) {
    throwsExact(() => engine.demodulate(new Float32Array(9000), { sampleRate: rate }), /UNSUPPORTED_SAMPLE_RATE/, `rate ${rate} is refused`);
  }
});

test('burst damage of N bytes is repaired exactly, up to the correction limit', () => {
  const payload = engine.utf8Encode('Hello Code Olympics 2026!');
  for (const order of [4, 8]) {
    for (const ecc of [8, 16, 32]) {
      const options = { band: 'audible', order, ecc };
      const tx = engine.modulate(payload, options);
      for (let count = 0; count <= ecc / 2; count++) {
        const label = `${order}-FSK ecc ${ecc} damage ${count}`;
        const damaged = engine.damageFrame(tx, count, 7);
        eq(damaged.damagedPositions.length, count, `${label}: injected count`);
        const result = engine.demodulate(damaged.samples, options);
        truthy(result.ok && result.crcOk, `${label}: decodes`);
        eq(result.correctedBytes, count, `${label}: repaired count equals damaged count`);
        deepEq(result.correctedPositions, damaged.damagedPositions, `${label}: repaired positions equal damaged positions`);
        deepEq(result.payload, payload, `${label}: payload`);
      }
      deepEq(engine.damageFrame(tx, 3, 7).samples, engine.damageFrame(tx, 3, 7).samples, `${order}-FSK ecc ${ecc}: same seed gives the same waveform`);
      for (const count of [ecc / 2 + 1, -1, 1.5, NaN]) {
        throwsExact(() => engine.damageFrame(tx, count, 7), /Burst damage must be/, `${order}-FSK ecc ${ecc}: damage ${count} refused`);
      }
    }
  }
  const long = engine.modulate(new Uint8Array(700).fill(65), { ecc: 16 });
  const longResult = engine.demodulate(engine.damageFrame(long, 8, 7).samples, { ecc: 16 });
  eq(longResult.correctedBytes, 8, 'a multi-block frame repairs a full burst in its first block');

  const preset = engine.PRESETS['burst-damage-repair'];
  const presetFrame = engine.damageFrame(engine.modulate(payload, preset), preset.damage, 0xC0DE2026);
  const presetResult = engine.demodulate(engine.impairSignal(presetFrame.samples, preset), preset);
  eq(presetResult.correctedBytes, 6, 'the burst preset repairs six bytes');
  eq(Object.keys(engine.PRESETS)[0], 'burst-damage-repair', 'the burst preset is selected first');
});

test('CLI rejects invalid flags quickly with a named error', () => {
  const cli = join(projectRoot, 'bin', 'chirpwire.mjs');
  const cases = [
    [['--snr', 'abc'], '--snr'], [['--snr', 'NaN'], '--snr'], [['--snr', 'Infinity'], '--snr'], [['--snr', ''], '--snr'], [['--snr', '1e999'], '--snr'],
    [['--band', 'fm'], '--band'], [['--band', 'constructor'], '--band'],
    [['--offset', '99999999999999'], '--offset'], [['--offset', '1e308'], '--offset'], [['--offset', '441001'], '--offset'], [['--offset', '-1'], '--offset'], [['--offset', '1.5'], '--offset'],
    [['--echoDelay', '99999999999'], '--echoDelay'], [['--echo', 'loud'], '--echo'], [['--clip', '2'], '--clip'], [['--seed', 'x'], '--seed'],
    [['--ecc', '9'], '--ecc'], [['--order', '5'], '--order'], [['--damage', '9'], '--damage'], [['--damage', '5', '--ecc', '8'], '--damage'],
    [['--snrr', '8'], '--snrr']
  ];
  for (const [flags, name] of cases) {
    const run = spawnSync(process.execPath, [cli, 'roundtrip', 'x', ...flags], { encoding: 'utf8', timeout: 20000 });
    eq(run.status, 1, `${flags.join(' ')} exits 1`);
    truthy(run.stderr.startsWith('chirpwire: ') && run.stderr.includes(name), `${flags.join(' ')} names the flag: ${run.stderr}`);
    eq(run.stdout, '', `${flags.join(' ')} prints no result`);
  }
  const edge = spawnSync(process.execPath, [cli, 'roundtrip', 'x', '--offset', '441000', '--damage', '8'], { encoding: 'utf8', timeout: 60000 });
  eq(edge.status, 0, `largest allowed offset still works: ${edge.stderr}`);
  truthy(edge.stdout.includes('correctedBytes=8'), 'CLI reports the repaired bytes');
  throwsExact(() => engine.impairSignal(new Float32Array(4), { offset: 1e12 }), RangeError, 'engine bounds the offset too');
  throwsExact(() => engine.impairSignal(new Float32Array(4), { snr: NaN }), RangeError, 'engine refuses a NaN SNR');
});

test('every CLI command documented in the README exits 0', () => {
  const temp = mkdtempSync(join(tmpdir(), 'chirpwire-readme-'));
  try {
    const commands = readFileSync(join(projectRoot, 'README.md'), 'utf8').split(/\r?\n/).filter(line => /^node (bin|-e)/.test(line));
    eq(commands.length, 7, 'README command count');
    for (const command of commands) {
      const line = command.replace(/^node/, JSON.stringify(process.execPath)).replace('bin/chirpwire.mjs', JSON.stringify(join(projectRoot, 'bin', 'chirpwire.mjs')));
      const run = spawnSync(line, { cwd: temp, shell: true, encoding: 'utf8', timeout: 60000 });
      eq(run.status, 0, `${command}: ${run.stderr}`);
      if (command.includes('--damage 12')) truthy(run.stdout.includes('bitExact=true') && run.stdout.includes('correctedBytes=12'), 'damage example prints what the README says');
    }
    deepEq(readFileSync(join(temp, 'recovered.bin')), readFileSync(join(temp, 'payload.bin')), 'README binary example recovers its input');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('service worker only reads, writes and deletes its own caches', async () => {
  const stores = new Map();
  const open = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    return {
      addAll: async requests => requests.forEach(request => store.set(request.url, `installed ${request.url}`)),
      match: async request => store.get(request.url),
      put: async (request, response) => store.set(request.url, response)
    };
  };
  const listeners = {};
  const navigated = [];
  const fetched = [];
  const context = {
    caches: {
      open: async name => open(name),
      keys: async () => [...stores.keys()],
      delete: async name => stores.delete(name),
      match: async () => { throw new Error('origin-wide cache lookup'); }
    },
    Request: class { constructor(url, init) { this.url = url; this.cache = init.cache; } },
    fetch: async request => { fetched.push(request.url); return { ok: request.url !== 'missing', body: request.url, clone() { return this; } }; },
    self: {
      addEventListener: (type, handler) => { listeners[type] = handler; },
      skipWaiting: () => {},
      clients: { claim: async () => {}, matchAll: async () => [{ url: 'page', navigate: async url => { navigated.push(url); } }] }
    }
  };
  vm.runInNewContext(readFileSync(join(projectRoot, 'sw.js'), 'utf8'), context);
  const fire = async (type, request) => {
    let pending;
    listeners[type]({ request, waitUntil: promise => { pending = promise; }, respondWith: promise => { pending = promise; } });
    return pending;
  };

  open('braillecraft-v3');
  open('my-chirpwire-notes');
  open('chirpwire-offline-v1');
  open('chirpwire-offline-v3');
  stores.get('braillecraft-v3').set('shared', 'sibling copy');
  const before = new Set(stores.keys());
  await fire('install');
  const current = [...stores.keys()].find(key => !before.has(key));
  eq(current, 'chirpwire-offline-v4', 'cache name is bumped');
  deepEq([...stores.get(current).keys()].sort(), [
    './',
    './favicon.ico',
    './icon-192.png',
    './icon.svg',
    './index.html',
    './manifest.webmanifest',
    './src/app.js',
    './src/chirpwire_engine.js',
    './styles.css'
  ].sort(), 'offline shell precaches the exact app and icon asset list');
  await fire('activate');
  deepEq([...stores.keys()].sort(), ['braillecraft-v3', 'chirpwire-offline-v4', 'my-chirpwire-notes'], 'only the old ChirpWire caches are deleted');
  deepEq(navigated, ['page'], 'open pages reload once after an upgrade');
  await fire('activate');
  eq(navigated.length, 1, 'no reload when there was nothing to upgrade');

  eq((await fire('fetch', { method: 'GET', url: 'shared' })).body, 'shared', 'a sibling cache entry is never served');
  eq(await fire('fetch', { method: 'GET', url: './index.html' }), 'installed ./index.html', 'own cached file is served');
  await fire('fetch', { method: 'GET', url: 'missing' });
  falsey(stores.get(current).has('missing'), 'failed responses are not cached');
  eq(await fire('fetch', { method: 'POST', url: 'x' }), undefined, 'non-GET requests are ignored');
  deepEq(fetched, ['shared', 'missing'], 'only uncached files reach the network');
});

/* Enough of a page to run src/app.js. Canvas follows the real rule that setting .height rewrites the attribute. */
function loadStudio() {
  const elements = {};
  const drawing = new Proxy({}, { get: (target, key) => key === 'createLinearGradient' ? () => ({ addColorStop() {} }) : (target[key] ?? (() => {})), set: (target, key, value) => { target[key] = value; return true; } });
  const make = () => {
    const attributes = {};
    const handlers = {};
    return {
      value: '', textContent: '', innerHTML: '', hidden: false, dataset: {}, children: [], handlers,
      addEventListener(type, handler) { (handlers[type] ||= []).push(handler); },
      fire(type) { for (const handler of handlers[type] || []) handler({ target: this }); },
      appendChild(child) { this.children.push(child); },
      setAttribute(name, value) { attributes[name] = String(value); },
      getAttribute: name => attributes[name] ?? null,
      getBoundingClientRect: () => ({ width: 600 }),
      getContext: () => drawing,
      get width() { return Number(attributes.width); }, set width(value) { attributes.width = String(value); },
      get height() { return Number(attributes.height); }, set height(value) { attributes.height = String(value); }
    };
  };
  const $ = id => elements[id] ||= make();
  for (const [id, height] of [['scope', 260], ['spectrogram', 340], ['energy', 340]]) $(id).height = height;
  Object.assign($('message'), { value: 'first message' });
  for (const [id, value] of Object.entries({ band: 'audible', ecc: '16', order: '4', snr: '30', echo: '0', clip: '0', offset: '0', damage: '6', preset: 'burst-damage-repair' })) $(id).value = value;
  const window = { ChirpWireEngine: engine, devicePixelRatio: 2, addEventListener() {} };
  vm.runInNewContext(readFileSync(join(projectRoot, 'src', 'app.js'), 'utf8'), {
    window, navigator: {}, location: { protocol: 'file:' }, document: { getElementById: $, createElement: make }
  });
  return $;
}

test('studio canvases keep their size across repeated Retina redraws', () => {
  const $ = loadStudio();
  for (let click = 0; click < 6; click++) $('impairDecode').fire('click');
  deepEq([$('scope').height, $('spectrogram').height, $('energy').height], [520, 680, 680], 'canvas heights stay at twice the design height');
});

test('studio always sends the message on screen and explains messages it cannot send', () => {
  const $ = loadStudio();
  $('impairDecode').fire('click');
  truthy($('telemetry').textContent.includes('payload: "first message"'), 'first message decodes');
  truthy($('telemetry').textContent.includes('Reed-Solomon repaired bytes: 6'), 'default settings show a visible repair');
  eq($('byteMap').children.filter(cell => cell.className === 'bad').length, 6, 'byte map marks six repaired bytes');

  $('message').value = 'second message';
  $('impairDecode').fire('click');
  truthy($('telemetry').textContent.includes('payload: "second message"'), 'edited message is re-encoded');
  truthy($('telemetry').textContent.includes('bit-exact versus studio input: true'), 'edited message matches the form');

  for (const [value, pattern] of [['', /Enter a message/], ['\u00e9'.repeat(1025), /2050 bytes.*2048/]]) {
    for (const button of ['synthesize', 'impairDecode', 'play', 'download', 'downloadImpaired']) {
      $('message').value = value;
      $(button).fire('click');
      falsey($('messageError').hidden, `${button}: error is visible`);
      truthy(pattern.test($('messageError').textContent), `${button}: ${$('messageError').textContent}`);
      eq($('telemetry').textContent, 'No frame decoded yet.', `${button}: no stale result stays on screen`);
    }
  }
  $('message').value = 'third message';
  $('message').fire('input');
  truthy($('messageError').hidden, 'fixing the message clears the error');
  $('impairDecode').fire('click');
  truthy($('telemetry').textContent.includes('payload: "third message"'), 'recovers after an error');

  $('ecc').value = '8';
  $('ecc').fire('change');
  eq($('damage').max, '4', 'damage range follows the parity setting');
});

test('studio keeps slider value text, instrument descriptions and failure telemetry truthful', () => {
  const $ = loadStudio();
  deepEq(
    Object.fromEntries(['damage', 'snr', 'echo', 'clip', 'offset'].map(id => [id, $(id).getAttribute('aria-valuetext')])),
    { damage: '6 of 8 repairable bytes', snr: 'clean', echo: '0.00', clip: 'off', offset: '0 samples' },
    'every slider starts with its visible value as accessible value text'
  );
  for (const [id, value, expected] of [
    ['snr', '8', '8 dB'], ['snr', '29', '29 dB'], ['snr', '30', 'clean'], ['snr', '-15', '-15 dB'],
    ['echo', '0.25', '0.25'], ['echo', '0.8', '0.80'],
    ['clip', '0.5', '0.50'], ['clip', '1', '1.00'], ['clip', '0', 'off'],
    ['offset', '700', '700 samples'], ['offset', '8000', '8000 samples'],
    ['damage', '3', '3 of 8 repairable bytes'], ['damage', '0', '0 of 8 repairable bytes']
  ]) {
    $(id).value = value;
    $(id).fire('input');
    eq($(id).getAttribute('aria-valuetext'), expected, `${id} at ${value}: accessible value text follows the slider`);
    eq($(`${id}Out`).textContent, expected, `${id} at ${value}: visible readout matches the accessible value`);
  }

  $('applyPreset').fire('click');
  truthy($('telemetry').textContent.includes('DECODE: SUCCESS'), 'burst preset decodes after the sliders were exercised');
  const lockAt = $('telemetry').textContent.match(/^frame-start lock: sample (\d+)$/m);
  truthy(lockAt, 'telemetry reports the frame start');
  eq($('scope').getAttribute('aria-label'), `Oscilloscope: acoustic waveform of the current frame, preamble locked at sample ${lockAt[1]}`, 'oscilloscope description names the lock it draws');
  const audible = `${engine.BANDS.audible.minHz} to ${engine.BANDS.audible.maxHz} Hz`;
  const ultrasonic = `${engine.BANDS.ultrasonic.minHz} to ${engine.BANDS.ultrasonic.maxHz} Hz`;
  eq($('spectrogram').getAttribute('aria-label'), `Spectrogram: tone energy over time across the ${audible} band`, 'spectrogram description names the audible band');
  eq($('spectroCaption').textContent, `${audible} · preamble chirp and FSK symbols`, 'spectrogram caption shows the same band');
  eq($('bandRange').textContent, `Tones from ${audible}`, 'tone range under the band picker names the audible band');
  eq($('energy').getAttribute('aria-label'), 'Goertzel tone energy: detector output at each carrier frequency for the first data symbol', 'tone-energy description names the measurement');

  $('band').value = 'ultrasonic';
  $('band').fire('change');
  eq($('spectrogram').getAttribute('aria-label'), `Spectrogram: tone energy over time across the ${ultrasonic} band`, 'spectrogram description follows the acoustic band');
  eq($('spectroCaption').textContent, `${ultrasonic} · preamble chirp and FSK symbols`, 'spectrogram caption follows the acoustic band');
  eq($('bandRange').textContent, `Tones from ${ultrasonic}`, 'tone range under the band picker follows the acoustic band');
  $('band').value = 'audible';
  $('band').fire('change');

  $('preset').value = 'unrecoverable-jamming-limit';
  $('applyPreset').fire('click');
  const preset = engine.PRESETS['unrecoverable-jamming-limit'];
  const jammedTx = engine.modulate(engine.utf8Encode('first message'), preset);
  const jammed = engine.demodulate(engine.impairSignal(engine.damageFrame(jammedTx, 0, 0xC0DE2026).samples, {
    snr: preset.snr, echo: preset.echo, clip: preset.clip, offset: preset.offset, seed: 0xC0DE2026
  }), preset);
  const lines = $('telemetry').textContent.split('\n');
  falsey(jammed.ok, 'jamming case fails in the engine as well');
  eq(lines[0], 'DECODE: HONEST FAILURE', 'jamming case reports failure');
  truthy(lines.includes(`error: ${jammed.error}`), 'telemetry names the engine error');
  truthy(Number.isFinite(jammed.snrDb), 'the failed decode still measured residual noise');
  truthy(lines.includes(`residual-noise SNR estimate: ${jammed.snrDb.toFixed(2)} dB`), 'failure telemetry labels the residual-noise estimate correctly');
  const margin = lines.find(line => line.startsWith('tone-margin estimate: '));
  if (Number.isFinite(jammed.toneMarginDb)) eq(margin, `tone-margin estimate: ${jammed.toneMarginDb.toFixed(2)} dB`, 'tone margin is printed under its own name');
  else eq(margin, undefined, 'no tone margin is invented when the decoder measured none');
  if (jammed.snrDb.toFixed(2) !== jammed.toneMarginDb.toFixed(2)) {
    falsey(lines.includes(`tone-margin estimate: ${jammed.snrDb.toFixed(2)} dB`), 'the residual-noise value is no longer printed as tone margin');
  }
  const candidate = 'frame-start candidate: sample ';
  const candidateAt = lines.find(line => line.startsWith(candidate));
  truthy(candidateAt, 'failure telemetry names a frame-start candidate');
  eq($('scope').getAttribute('aria-label'), `Oscilloscope: acoustic waveform of the current frame, frame-start candidate at sample ${candidateAt.slice(candidate.length)}`, 'oscilloscope calls an unlocked frame start a candidate');

  $('message').value = '';
  $('synthesize').fire('click');
  eq($('scope').getAttribute('aria-label'), 'Oscilloscope: no frame on screen', 'oscilloscope says when no frame is drawn');
  eq($('spectrogram').getAttribute('aria-label'), 'Spectrogram: no frame on screen', 'spectrogram says when no frame is drawn');
  eq($('energy').getAttribute('aria-label'), 'Goertzel tone energy: no frame on screen', 'tone-energy chart says when no frame is drawn');
  eq($('spectroCaption').textContent, '', 'frequency caption leaves with the frame');
  $('message').value = 'first message';
  $('synthesize').fire('click');
  truthy($('spectroCaption').textContent.startsWith(`${engine.BANDS.audible.minHz} to `), 'frequency caption returns with a valid frame');

  $('ecc').value = '32';
  $('ecc').fire('change');
  $('damage').value = '6';
  $('damage').fire('input');
  eq($('damage').getAttribute('aria-valuetext'), '6 of 16 repairable bytes', 'damage value text names the new repair limit');
});
