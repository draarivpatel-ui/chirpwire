/* ChirpWire zero-dependency acoustic data engine. Dual CommonJS/browser-global build. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChirpWireEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SAMPLE_RATE = 44100;
  const SYMBOL_SAMPLES = 256;
  const MAX_PAYLOAD_BYTES = 2048;
  const MAX_OFFSET_SAMPLES = SAMPLE_RATE * 10;
  const MAX_ECHO_DELAY_SAMPLES = SAMPLE_RATE;
  const MIN_INPUT_RATE = 8000;
  const MAX_INPUT_RATE = 192000;
  const LENGTH_HEADER_BYTES = 6;
  const BARKER13 = [1, 1, 1, 1, 1, 0, 0, 1, 1, 0, 1, 0, 1];
  const BANDS = Object.freeze({
    audible: Object.freeze({ name: 'Audible Retro Modem', minHz: 1200, maxHz: 3200 }),
    ultrasonic: Object.freeze({ name: 'High-Pitch Near-Ultrasonic', minHz: 14500, maxHz: 17500 })
  });

  function assertBytes(value, name) {
    if (!(value instanceof Uint8Array)) throw new TypeError(name + ' must be a Uint8Array');
  }

  function utf8Encode(text) {
    return new TextEncoder().encode(String(text));
  }

  function utf8Decode(bytes) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  function concatBytes() {
    let total = 0;
    for (const part of arguments) total += part.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of arguments) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /* ---------- IEEE 802.3 CRC-32 (reflected, polynomial 0xEDB88320) ---------- */
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }

  function crc32(bytes) {
    assertBytes(bytes, 'bytes');
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function u32be(value) {
    return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
  }

  /* ---------- GF(256), primitive polynomial x^8+x^4+x^3+x^2+1 (0x11D) ---------- */
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  (function initGf() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      gfExp[i] = x;
      gfLog[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
  })();

  function gfAdd(x, y) { return x ^ y; }
  function gfMul(x, y) {
    if (!x || !y) return 0;
    return gfExp[gfLog[x] + gfLog[y]];
  }
  function gfDiv(x, y) {
    if (!y) throw new Error('GF division by zero');
    if (!x) return 0;
    return gfExp[(gfLog[x] + 255 - gfLog[y]) % 255];
  }
  function gfPow(x, power) {
    if (power === 0) return 1;
    if (!x) return 0;
    return gfExp[(gfLog[x] * power) % 255];
  }
  function gfInverse(x) {
    if (!x) throw new Error('GF inverse of zero');
    return gfExp[255 - gfLog[x]];
  }

  function polyEvalHigh(poly, x) {
    let y = 0;
    for (let i = 0; i < poly.length; i++) y = gfMul(y, x) ^ poly[i];
    return y;
  }

  function rsGeneratorPoly(nsym) {
    if (!Number.isInteger(nsym) || nsym < 2 || nsym > 128 || nsym % 2) {
      throw new Error('RS parity must be an even integer between 2 and 128');
    }
    let gen = [1];
    for (let i = 0; i < nsym; i++) {
      const next = new Array(gen.length + 1).fill(0);
      const root = gfPow(2, i);
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= gfMul(gen[j], root);
      }
      gen = next;
    }
    return gen;
  }

  function rsEncode(message, nsym) {
    assertBytes(message, 'message');
    const gen = rsGeneratorPoly(nsym);
    const out = new Uint8Array(message.length + nsym);
    out.set(message);
    for (let i = 0; i < message.length; i++) {
      const coef = out[i];
      if (coef) {
        for (let j = 0; j < gen.length; j++) out[i + j] ^= gfMul(gen[j], coef);
      }
    }
    out.set(message, 0);
    return out.slice(message.length);
  }

  function rsSyndromes(codeword, nsym) {
    const synd = new Array(nsym);
    for (let i = 0; i < nsym; i++) synd[i] = polyEvalHigh(codeword, gfPow(2, i));
    return synd;
  }

  function berlekampMassey(syndromes) {
    let c = [1];
    let b = [1];
    let l = 0;
    let m = 1;
    let bb = 1;
    for (let n = 0; n < syndromes.length; n++) {
      let d = syndromes[n];
      for (let i = 1; i <= l; i++) d ^= gfMul(c[i] || 0, syndromes[n - i]);
      if (d === 0) {
        m++;
      } else {
        const t = c.slice();
        const scale = gfDiv(d, bb);
        while (c.length < b.length + m) c.push(0);
        for (let i = 0; i < b.length; i++) c[i + m] ^= gfMul(scale, b[i]);
        if (2 * l <= n) {
          l = n + 1 - l;
          b = t;
          bb = d;
          m = 1;
        } else {
          m++;
        }
      }
    }
    return { locator: c, degree: l };
  }

  function rsCorrect(codewordInput, nsym) {
    assertBytes(codewordInput, 'codeword');
    const codeword = new Uint8Array(codewordInput);
    const synd = rsSyndromes(codeword, nsym);
    if (synd.every(x => x === 0)) {
      return { codeword, correctedBytes: 0, positions: [], magnitudes: [], uncorrectable: false, syndromeNonZero: false };
    }
    const bm = berlekampMassey(synd);
    if (bm.degree <= 0 || bm.degree * 2 > nsym) {
      return { codeword, correctedBytes: 0, positions: [], magnitudes: [], uncorrectable: true, syndromeNonZero: true };
    }

    const positions = [];
    const xs = [];
    for (let invLog = 0; invLog < 255 && positions.length < bm.degree; invLog++) {
      const z = gfPow(2, invLog);
      let evalAsc = 0;
      for (let i = bm.locator.length - 1; i >= 0; i--) evalAsc = gfMul(evalAsc, z) ^ (bm.locator[i] || 0);
      if (evalAsc === 0) {
        const x = gfInverse(z);
        const xLog = gfLog[x];
        const pos = (codeword.length - 1 - xLog) % 255;
        if (pos >= 0 && pos < codeword.length && !positions.includes(pos)) {
          positions.push(pos);
          xs.push(x);
        }
      }
    }

    if (positions.length !== bm.degree) {
      return { codeword, correctedBytes: 0, positions: [], magnitudes: [], uncorrectable: true, syndromeNonZero: true };
    }

    const locator = bm.locator.slice(0, bm.degree + 1);
    while (locator.length < bm.degree + 1) locator.push(0);
    const omega = new Array(Math.max(1, bm.degree)).fill(0);
    for (let k = 0; k < omega.length; k++) {
      let acc = 0;
      for (let i = 0; i <= k; i++) acc ^= gfMul(synd[k - i] || 0, locator[i] || 0);
      omega[k] = acc;
    }
    const derivative = new Array(Math.max(1, bm.degree)).fill(0);
    for (let i = 1; i < locator.length; i++) {
      if (i & 1) derivative[i - 1] = locator[i];
    }
    const evalAscending = (poly, z) => {
      let y = 0;
      for (let i = poly.length - 1; i >= 0; i--) y = gfMul(y, z) ^ (poly[i] || 0);
      return y;
    };

    let magnitudes;
    try {
      magnitudes = xs.map((x, index) => {
        const z = gfInverse(x);
        const numerator = evalAscending(omega, z);
        const denominator = evalAscending(derivative, z);
        if (!denominator) throw new Error('singular Forney denominator');
        return gfMul(x, gfDiv(numerator, denominator));
      });
    } catch (_) {
      return { codeword, correctedBytes: 0, positions: [], magnitudes: [], uncorrectable: true, syndromeNonZero: true };
    }

    const sorted = positions.map((p, i) => ({ p, m: magnitudes[i] })).sort((a, b) => a.p - b.p);
    for (const err of sorted) codeword[err.p] ^= err.m;
    const check = rsSyndromes(codeword, nsym);
    const fixed = check.every(x => x === 0);
    return {
      codeword,
      correctedBytes: fixed ? sorted.length : 0,
      positions: fixed ? sorted.map(x => x.p) : [],
      magnitudes: fixed ? sorted.map(x => x.m) : [],
      uncorrectable: !fixed,
      syndromeNonZero: true
    };
  }

  /* ---------- RIFF/WAVE 16-bit signed PCM ---------- */
  function encodeWav(samplesInput, sampleRate) {
    sampleRate = sampleRate || SAMPLE_RATE;
    const samples = samplesInput instanceof Float32Array ? samplesInput : Float32Array.from(samplesInput);
    const dataSize = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeAscii = (offset, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataSize, true);
    for (let i = 0; i < samples.length; i++) {
      const x = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, Math.round(x * 32767), true);
    }
    return new Uint8Array(buffer);
  }

  function parseWav(bytesInput) {
    const bytes = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput);
    if (bytes.length < 44) throw new Error('INVALID_WAV: file too short');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ascii = (offset, len) => {
      let s = '';
      for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[offset + i]);
      return s;
    };
    if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') throw new Error('INVALID_WAV: missing RIFF/WAVE magic');
    let offset = 12;
    let fmt = null;
    let dataStart = -1;
    let dataSize = 0;
    while (offset + 8 <= bytes.length) {
      const id = ascii(offset, 4);
      const size = view.getUint32(offset + 4, true);
      const body = offset + 8;
      if (body + size > bytes.length) throw new Error('INVALID_WAV: chunk overruns file');
      if (id === 'fmt ') {
        if (size < 16) throw new Error('INVALID_WAV: malformed fmt chunk');
        fmt = {
          audioFormat: view.getUint16(body, true),
          channels: view.getUint16(body + 2, true),
          sampleRate: view.getUint32(body + 4, true),
          bitsPerSample: view.getUint16(body + 14, true)
        };
      } else if (id === 'data') {
        dataStart = body;
        dataSize = size;
      }
      offset = body + size + (size & 1);
    }
    if (!fmt || dataStart < 0) throw new Error('INVALID_WAV: missing fmt or data chunk');
    if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) throw new Error('INVALID_WAV: only uncompressed 16-bit PCM is supported');
    if (!fmt.channels || fmt.channels > 8) throw new Error('INVALID_WAV: unsupported channel count');
    const frameCount = Math.floor(dataSize / (2 * fmt.channels));
    const samples = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      for (let ch = 0; ch < fmt.channels; ch++) sum += view.getInt16(dataStart + (i * fmt.channels + ch) * 2, true);
      samples[i] = sum / (fmt.channels * 32768);
    }
    return { samples, sampleRate: fmt.sampleRate, channels: fmt.channels };
  }

  /* ---------- Deterministic sample-rate conversion (Kaiser-windowed sinc, polyphase) ---------- */
  function besselI0(x) {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 40; k++) {
      term *= (x / (2 * k)) * (x / (2 * k));
      sum += term;
      if (term < sum * 1e-12) break;
    }
    return sum;
  }

  function gcd(a, b) {
    while (b) [a, b] = [b, a % b];
    return a;
  }

  function assertInputRate(rate) {
    if (!Number.isInteger(rate) || rate < MIN_INPUT_RATE || rate > MAX_INPUT_RATE) {
      throw new Error('UNSUPPORTED_SAMPLE_RATE: expected ' + MIN_INPUT_RATE + ' to ' + MAX_INPUT_RATE + ' Hz, got ' + rate);
    }
  }

  function resample(samplesInput, fromRate, toRate) {
    const input = samplesInput instanceof Float32Array ? samplesInput : Float32Array.from(samplesInput);
    assertInputRate(fromRate);
    assertInputRate(toRate);
    if (fromRate === toRate) return input;
    const divisor = gcd(fromRate, toRate);
    const up = toRate / divisor;
    const down = fromRate / divisor;
    /* Below 1 only when downsampling, so the same filter also removes aliases. */
    const cutoff = Math.min(1, toRate / fromRate);
    const half = Math.ceil(24 / cutoff);
    const beta = 8;
    const norm = besselI0(beta);
    const phases = new Array(up);

    function kernel(phase) {
      const taps = new Float64Array(half * 2);
      const frac = phase / up;
      let sum = 0;
      for (let t = 0; t < taps.length; t++) {
        const x = t - half + 1 - frac;
        const edge = x / half;
        const window = Math.abs(edge) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - edge * edge)) / norm;
        const arg = Math.PI * cutoff * x;
        taps[t] = window * (Math.abs(arg) < 1e-12 ? 1 : Math.sin(arg) / arg);
        sum += taps[t];
      }
      for (let t = 0; t < taps.length; t++) taps[t] /= sum;
      return taps;
    }

    const out = new Float32Array(Math.ceil(input.length * up / down));
    for (let i = 0; i < out.length; i++) {
      /* Integer source position: no error accumulates over a long recording. */
      const position = i * down;
      const phase = position % up;
      const first = (position - phase) / up - half + 1;
      const taps = phases[phase] || (phases[phase] = kernel(phase));
      const lo = Math.max(0, -first);
      const hi = Math.min(taps.length, input.length - first);
      let acc = 0;
      for (let t = lo; t < hi; t++) acc += taps[t] * input[first + t];
      out[i] = acc;
    }
    return out;
  }

  /* Bring a recording to the modem clock, refusing rates too low to carry the chosen band. */
  function toModemRate(samples, sampleRate, options) {
    const rate = sampleRate == null ? SAMPLE_RATE : Number(sampleRate);
    assertInputRate(rate);
    if (rate === SAMPLE_RATE) return samples;
    const cfg = normalizeOptions(options);
    const highest = Math.max(...frequencyPlan(cfg.band, cfg.order));
    if (highest > rate * 0.45) {
      throw new Error('SAMPLE_RATE_TOO_LOW: a ' + rate + ' Hz recording cannot carry the ' + cfg.band +
        ' band, whose highest tone is ' + Math.round(highest) + ' Hz');
    }
    return resample(samples, rate, SAMPLE_RATE);
  }

  /* ---------- FSK acoustic modulation ---------- */
  function frequencyPlan(bandName, order) {
    const band = BANDS[bandName] || BANDS.audible;
    const m = order === 8 ? 8 : 4;
    const binHz = SAMPLE_RATE / SYMBOL_SAMPLES;
    const lo = Math.ceil(band.minHz / binHz);
    const hi = Math.floor(band.maxHz / binHz);
    if (hi - lo + 1 < m) throw new Error('Selected acoustic band cannot fit orthogonal tones');
    const bins = [];
    for (let i = 0; i < m; i++) bins.push(Math.round(lo + i * (hi - lo) / (m - 1)));
    for (let i = 1; i < bins.length; i++) if (bins[i] <= bins[i - 1]) bins[i] = bins[i - 1] + 1;
    return bins.map(bin => bin * binHz);
  }

  function preambleSymbols(order) {
    const high = (order === 8 ? 8 : 4) - 1;
    const low = 0;
    const out = [];
    for (let i = 0; i < 16; i++) out.push(i % 2 ? low : high);
    for (const bit of BARKER13) out.push(bit ? high : low);
    return out;
  }

  function bytesToSymbols(bytes, bitsPerSymbol) {
    const mask = (1 << bitsPerSymbol) - 1;
    const bitCount = bytes.length * 8;
    const symbolCount = Math.ceil(bitCount / bitsPerSymbol);
    const symbols = new Array(symbolCount);
    for (let s = 0; s < symbolCount; s++) {
      let v = 0;
      for (let b = 0; b < bitsPerSymbol; b++) {
        const bitIndex = s * bitsPerSymbol + b;
        const bit = bitIndex < bitCount ? (bytes[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1 : 0;
        v = (v << 1) | bit;
      }
      symbols[s] = v & mask;
    }
    return symbols;
  }

  function symbolsToBytes(symbols, bitsPerSymbol, byteCount) {
    const out = new Uint8Array(byteCount);
    for (let s = 0; s < symbols.length; s++) {
      for (let b = 0; b < bitsPerSymbol; b++) {
        const bitIndex = s * bitsPerSymbol + b;
        if (bitIndex >= byteCount * 8) break;
        const bit = (symbols[s] >> (bitsPerSymbol - 1 - b)) & 1;
        if (bit) out[bitIndex >> 3] |= 1 << (7 - (bitIndex & 7));
      }
    }
    return out;
  }

  function normalizeOptions(options) {
    options = options || {};
    const band = options.band === 'ultrasonic' || options.band === 'near-ultrasonic' ? 'ultrasonic' : 'audible';
    const order = Number(options.order || options.fskOrder || 4) === 8 ? 8 : 4;
    const ecc = Number(options.ecc == null ? 16 : options.ecc);
    if (![8, 16, 32].includes(ecc)) throw new Error('ECC parity bytes must be one of 8, 16, or 32');
    return { band, order, ecc, bitsPerSymbol: order === 8 ? 3 : 2 };
  }

  function encodeFrame(payloadInput, options) {
    const payload = typeof payloadInput === 'string' ? utf8Encode(payloadInput) : new Uint8Array(payloadInput);
    if (!payload.length) throw new Error('Payload must not be empty');
    if (payload.length > MAX_PAYLOAD_BYTES) throw new Error('Payload exceeds ' + MAX_PAYLOAD_BYTES + ' bytes');
    const cfg = normalizeOptions(options);
    const lenHi = (payload.length >>> 8) & 255;
    const lenLo = payload.length & 255;
    const repeatedLength = new Uint8Array([lenHi, lenLo, lenHi, lenLo, lenHi, lenLo]);
    const crc = u32be(crc32(payload));
    const protectedBody = concatBytes(new Uint8Array([lenHi, lenLo]), payload, crc);
    const rsDataCapacity = 255 - cfg.ecc;
    const encodedParts = [];
    const parityParts = [];
    const rsBlocks = [];
    for (let offset = 0; offset < protectedBody.length; offset += rsDataCapacity) {
      const chunk = protectedBody.slice(offset, offset + rsDataCapacity);
      const parity = rsEncode(chunk, cfg.ecc);
      encodedParts.push(chunk, parity);
      parityParts.push(parity);
      rsBlocks.push({ offset, dataLength: chunk.length, parityLength: parity.length });
    }
    const parity = concatBytes(...parityParts);
    const frameBytes = concatBytes(repeatedLength, ...encodedParts);
    const symbols = bytesToSymbols(frameBytes, cfg.bitsPerSymbol);
    return { payload, frameBytes, protectedBody, parity, rsBlocks, symbols, config: cfg };
  }

  function synthesizeSymbols(allSymbols, freqs) {
    const out = new Float32Array(allSymbols.length * SYMBOL_SAMPLES);
    const taper = Math.min(24, SYMBOL_SAMPLES >> 3);
    for (let si = 0; si < allSymbols.length; si++) {
      const freq = freqs[allSymbols[si]];
      const omega = 2 * Math.PI * freq / SAMPLE_RATE;
      const base = si * SYMBOL_SAMPLES;
      for (let n = 0; n < SYMBOL_SAMPLES; n++) {
        let envelope = 1;
        if (n < taper) envelope = 0.5 - 0.5 * Math.cos(Math.PI * n / taper);
        if (n >= SYMBOL_SAMPLES - taper) envelope = Math.min(envelope, 0.5 - 0.5 * Math.cos(Math.PI * (SYMBOL_SAMPLES - n) / taper));
        out[base + n] = 0.72 * envelope * Math.cos(omega * (base + n));
      }
    }
    return out;
  }

  function modulate(payloadInput, options) {
    const frame = encodeFrame(payloadInput, options);
    const cfg = frame.config;
    const freqs = frequencyPlan(cfg.band, cfg.order);
    const preamble = preambleSymbols(cfg.order);
    const allSymbols = preamble.concat(frame.symbols);
    return {
      samples: synthesizeSymbols(allSymbols, freqs),
      sampleRate: SAMPLE_RATE,
      payload: frame.payload,
      frameBytes: frame.frameBytes,
      rsBlocks: frame.rsBlocks,
      symbols: allSymbols,
      dataSymbolCount: frame.symbols.length,
      preambleSymbolCount: preamble.length,
      frequencies: freqs,
      samplesPerSymbol: SYMBOL_SAMPLES,
      band: cfg.band,
      order: cfg.order,
      ecc: cfg.ecc,
      bitRateBps: cfg.bitsPerSymbol * SAMPLE_RATE / SYMBOL_SAMPLES
    };
  }

  /*
   * Overwrite a burst of `count` bytes in the first Reed-Solomon codeword, then re-synthesize the
   * waveform, so the receiver hears wrong symbols and has to repair them. The length header sits
   * outside the codeword and is left alone. Positions match demodulate()'s correctedPositions.
   */
  function damageFrame(tx, count, seed) {
    const limit = tx.ecc / 2;
    if (!Number.isInteger(count) || count < 0 || count > limit) {
      throw new RangeError('Burst damage must be a whole number from 0 to ' + limit + ' bytes at ' + tx.ecc + ' parity bytes');
    }
    if (count === 0) return { ...tx, damagedPositions: [] };
    const random = lcg(seed);
    const block = tx.rsBlocks[0];
    const start = Math.floor(random() * (block.dataLength + block.parityLength - count + 1));
    const frameBytes = new Uint8Array(tx.frameBytes);
    const damagedPositions = [];
    for (let i = 0; i < count; i++) {
      frameBytes[LENGTH_HEADER_BYTES + start + i] ^= 1 + Math.floor(random() * 255);
      damagedPositions.push(start + i);
    }
    const symbols = preambleSymbols(tx.order).concat(bytesToSymbols(frameBytes, tx.order === 8 ? 3 : 2));
    return { ...tx, frameBytes, symbols, samples: synthesizeSymbols(symbols, tx.frequencies), damagedPositions };
  }

  function goertzelPower(samples, start, length, frequency, sampleRate) {
    if (start < 0 || start + length > samples.length) return 0;
    const omega = 2 * Math.PI * frequency / sampleRate;
    const coeff = 2 * Math.cos(omega);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < length; i++) {
      s0 = samples[start + i] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return Math.max(0, (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (length * length));
  }

  function tonePowers(samples, start, freqs, sampleRate) {
    const out = new Array(freqs.length);
    for (let i = 0; i < freqs.length; i++) out[i] = goertzelPower(samples, start, SYMBOL_SAMPLES, freqs[i], sampleRate);
    return out;
  }

  function detectNarrowbandStart(samples, freqs, sampleRate) {
    const hop = 32;
    const count = Math.floor((samples.length - SYMBOL_SAMPLES) / hop) + 1;
    if (count <= 0) return 0;
    const metrics = new Float64Array(count);
    let max = 0;
    let maxIndex = 0;
    for (let wi = 0; wi < count; wi++) {
      const start = wi * hop;
      let broadband = 1e-12;
      for (let i = 0; i < SYMBOL_SAMPLES; i += 4) {
        const x = samples[start + i];
        broadband += x * x;
      }
      let bestTone = 0;
      for (const f of freqs) bestTone = Math.max(bestTone, goertzelPower(samples, start, SYMBOL_SAMPLES, f, sampleRate));
      const normalizedBroadband = broadband / Math.ceil(SYMBOL_SAMPLES / 4);
      metrics[wi] = bestTone / (normalizedBroadband + 1e-9);
      if (metrics[wi] > max) {
        max = metrics[wi];
        maxIndex = wi;
      }
    }
    const sorted = Array.from(metrics).sort((a, b) => a - b);
    const baseline = sorted[Math.floor(sorted.length * 0.25)] || 0;
    const threshold = baseline + (max - baseline) * 0.22;
    let first = 0;
    for (let i = 0; i < count; i++) {
      if (metrics[i] >= threshold && metrics[Math.min(count - 1, i + 1)] >= threshold * 0.82) {
        first = i;
        break;
      }
    }
    if (max <= baseline * 1.2 + 1e-9) first = Math.max(0, maxIndex - 2);
    return { approximate: Math.max(0, first * hop - 64), metrics: Array.from(metrics), baseline, peak: max, hop };
  }

  function scorePreambleAt(samples, pos, freqs, preamble, sampleRate) {
    if (pos < 0 || pos + preamble.length * SYMBOL_SAMPLES > samples.length) return -Infinity;
    let score = 0;
    let exactHits = 0;
    for (let j = 0; j < preamble.length; j++) {
      const powers = tonePowers(samples, pos + j * SYMBOL_SAMPLES, freqs, sampleRate);
      const expected = preamble[j];
      let bestOther = 0;
      let bestIndex = 0;
      for (let k = 0; k < powers.length; k++) {
        if (powers[k] > powers[bestIndex]) bestIndex = k;
        if (k !== expected) bestOther = Math.max(bestOther, powers[k]);
      }
      if (bestIndex === expected) exactHits++;
      score += Math.log((powers[expected] + 1e-9) / (bestOther + 1e-9));
    }
    return score / preamble.length + exactHits / preamble.length;
  }

  function refinePreamblePosition(samples, center, radius, step, freqs, preamble, sampleRate) {
    let best = { score: -Infinity, position: Math.max(0, center) };
    const lo = Math.max(0, center - radius);
    const hi = Math.min(samples.length - preamble.length * SYMBOL_SAMPLES, center + radius);
    for (let pos = lo; pos <= hi; pos += step) {
      const score = scorePreambleAt(samples, pos, freqs, preamble, sampleRate);
      if (score > best.score) best = { score, position: pos };
    }
    return best;
  }

  function makePreambleTemplate(freqs, preamble, sampleRate) {
    const out = new Float32Array(preamble.length * SYMBOL_SAMPLES);
    const taper = Math.min(24, SYMBOL_SAMPLES >> 3);
    for (let si = 0; si < preamble.length; si++) {
      const freq = freqs[preamble[si]];
      const omega = 2 * Math.PI * freq / sampleRate;
      const base = si * SYMBOL_SAMPLES;
      for (let n = 0; n < SYMBOL_SAMPLES; n++) {
        let envelope = 1;
        if (n < taper) envelope = 0.5 - 0.5 * Math.cos(Math.PI * n / taper);
        if (n >= SYMBOL_SAMPLES - taper) envelope = Math.min(envelope, 0.5 - 0.5 * Math.cos(Math.PI * (SYMBOL_SAMPLES - n) / taper));
        out[base + n] = 0.72 * envelope * Math.cos(omega * (base + n));
      }
    }
    return out;
  }

  function templateCorrelation(samples, pos, template) {
    if (pos < 0 || pos + template.length > samples.length) return -1;
    let dot = 0;
    let receivedEnergy = 0;
    let templateEnergy = 0;
    for (let i = 0; i < template.length; i++) {
      const x = samples[pos + i];
      const y = template[i];
      dot += x * y;
      receivedEnergy += x * x;
      templateEnergy += y * y;
    }
    if (receivedEnergy <= 1e-12 || templateEnergy <= 1e-12) return -1;
    return dot / Math.sqrt(receivedEnergy * templateEnergy);
  }

  function refineWithMatchedTemplate(samples, spectralPosition, freqs, preamble, sampleRate) {
    const template = makePreambleTemplate(freqs, preamble, sampleRate);
    let best = { position: spectralPosition, correlation: -1 };
    const lo = Math.max(0, spectralPosition - 18);
    const hi = Math.min(samples.length - template.length, spectralPosition + 18);
    for (let pos = lo; pos <= hi; pos++) {
      const correlation = templateCorrelation(samples, pos, template);
      if (correlation > best.correlation) best = { position: pos, correlation };
    }
    return best;
  }

  function findPreamble(samples, freqs, order, sampleRate, detector, searchAll) {
    const preamble = preambleSymbols(order);
    let best = refinePreamblePosition(samples, detector.approximate + 128, SYMBOL_SAMPLES * 2, 4, freqs, preamble, sampleRate);
    best = refinePreamblePosition(samples, best.position, 5, 1, freqs, preamble, sampleRate);

    if (searchAll || !(best.score > 0.9)) {
      const coarseStep = 32;
      const last = samples.length - preamble.length * SYMBOL_SAMPLES;
      const candidates = [];
      for (let pos = 0; pos <= last; pos += coarseStep) {
        candidates.push({ score: scorePreambleAt(samples, pos, freqs, preamble, sampleRate), position: pos });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const candidate of candidates.slice(0, 4)) {
        let local = refinePreamblePosition(samples, candidate.position, 40, 2, freqs, preamble, sampleRate);
        local = refinePreamblePosition(samples, local.position, 3, 1, freqs, preamble, sampleRate);
        if (local.score > best.score) best = local;
      }
    }

    const matched = refineWithMatchedTemplate(samples, best.position, freqs, preamble, sampleRate);
    if (matched.correlation > 0.18) {
      best.position = matched.position;
      best.matchedCorrelation = matched.correlation;
    }
    return best;
  }

  function majorityByte(a, b, c) {
    if (a === b || a === c) return a;
    if (b === c) return b;
    let out = 0;
    for (let bit = 0; bit < 8; bit++) {
      const votes = ((a >> bit) & 1) + ((b >> bit) & 1) + ((c >> bit) & 1);
      if (votes >= 2) out |= 1 << bit;
    }
    return out;
  }

  function decodeLength(bytes) {
    if (bytes.length < 6) return -1;
    const hi = majorityByte(bytes[0], bytes[2], bytes[4]);
    const lo = majorityByte(bytes[1], bytes[3], bytes[5]);
    return (hi << 8) | lo;
  }

  function demodulate(samplesInput, options) {
    const cfg = normalizeOptions(options || {});
    const rawSamples = samplesInput instanceof Float32Array ? samplesInput : Float32Array.from(samplesInput || []);
    /* Everything below, including reported frame offsets, is in 44.1 kHz modem samples. */
    const inputSamples = toModemRate(rawSamples, options && options.sampleRate, cfg);
    const sampleRate = SAMPLE_RATE;
    const samples = new Float32Array(inputSamples.length + SYMBOL_SAMPLES * 2);
    samples.set(inputSamples);
    const freqs = frequencyPlan(cfg.band, cfg.order);
    const preamble = preambleSymbols(cfg.order);
    const detector = detectNarrowbandStart(samples, freqs, sampleRate);
    const lock = findPreamble(samples, freqs, cfg.order, sampleRate, detector);
    const first = decodeFrameAt(samples, lock, cfg, freqs, preamble, sampleRate);
    if (first.ok || !startsInSilence(samples, lock.position, preamble.length)) return first;
    /* The repeating preamble locked a few symbols early, inside leading silence, and the frame did
       not decode: search the whole recording once for the real start. */
    const better = findPreamble(samples, freqs, cfg.order, sampleRate, detector, true);
    if (better.position === lock.position) return first;
    const second = decodeFrameAt(samples, better, cfg, freqs, preamble, sampleRate);
    return second.ok ? second : first;
  }

  /* A real preamble is equally loud throughout; an early lock opens at least 20 dB quieter than it ends. */
  function startsInSilence(samples, position, symbolCount) {
    const power = symbol => {
      const start = position + symbol * SYMBOL_SAMPLES;
      let sum = 0;
      for (let i = start; i < start + SYMBOL_SAMPLES; i++) sum += samples[i] * samples[i];
      return sum;
    };
    return power(0) < power(symbolCount - 1) * 0.01;
  }

  function decodeFrameAt(samples, lock, cfg, freqs, preamble, sampleRate) {
    if (!(lock.score > 0.55)) {
      return { ok: false, error: 'PREAMBLE_NOT_FOUND', frameOffsetSamples: lock.position, lockScore: lock.score };
    }

    const dataStart = lock.position + preamble.length * SYMBOL_SAMPLES;
    const lengthSymbols = Math.ceil(48 / cfg.bitsPerSymbol);
    if (dataStart + lengthSymbols * SYMBOL_SAMPLES > samples.length) {
      return { ok: false, error: 'TRUNCATED_FRAME', frameOffsetSamples: lock.position, lockScore: lock.score };
    }

    function decodeSymbolRange(start, count) {
      const symbols = new Array(count);
      let peakSum = 0;
      let nextSum = 0;
      let snrSum = 0;
      for (let s = 0; s < count; s++) {
        const symbolStart = start + s * SYMBOL_SAMPLES;
        const powers = tonePowers(samples, symbolStart, freqs, sampleRate);
        let best = 0;
        let second = 0;
        let bestIndex = 0;
        for (let k = 0; k < powers.length; k++) {
          if (powers[k] > best) {
            second = best;
            best = powers[k];
            bestIndex = k;
          } else if (powers[k] > second) {
            second = powers[k];
          }
        }
        let broadband = 0;
        for (let n = 0; n < SYMBOL_SAMPLES; n++) {
          const x = samples[symbolStart + n];
          broadband += x * x;
        }
        broadband /= SYMBOL_SAMPLES;
        const tonePower = 2 * best;
        const residualNoise = Math.max(1e-12, broadband - tonePower);
        snrSum += 10 * Math.log10((tonePower + 1e-12) / residualNoise);
        symbols[s] = bestIndex;
        peakSum += best;
        nextSum += second;
      }
      return {
        symbols,
        snrDb: snrSum / Math.max(1, count),
        toneMarginDb: 10 * Math.log10((peakSum + 1e-12) / (nextSum + 1e-12))
      };
    }

    const lengthDecoded = decodeSymbolRange(dataStart, lengthSymbols);
    const lengthBytes = symbolsToBytes(lengthDecoded.symbols, cfg.bitsPerSymbol, 6);
    let payloadLength = decodeLength(lengthBytes);
    if (payloadLength <= 0 || payloadLength > MAX_PAYLOAD_BYTES) {
      return { ok: false, error: 'BAD_LENGTH_HEADER', frameOffsetSamples: lock.position, lockScore: lock.score, payloadLength };
    }

    const messageLength = 2 + payloadLength + 4;
    const rsDataCapacity = 255 - cfg.ecc;
    const rsBlockCount = Math.ceil(messageLength / rsDataCapacity);
    const totalFrameBytes = 6 + messageLength + rsBlockCount * cfg.ecc;
    const totalBits = totalFrameBytes * 8;
    const totalSymbols = Math.ceil(totalBits / cfg.bitsPerSymbol);
    if (dataStart + totalSymbols * SYMBOL_SAMPLES > samples.length) {
      return { ok: false, error: 'TRUNCATED_FRAME', frameOffsetSamples: lock.position, lockScore: lock.score, payloadLength };
    }

    const decoded = decodeSymbolRange(dataStart, totalSymbols);
    const frameBytes = symbolsToBytes(decoded.symbols, cfg.bitsPerSymbol, totalFrameBytes);
    const corrected = new Uint8Array(messageLength);
    let correctedBytes = 0;
    const correctedPositions = [];
    let readAt = 6;
    let writeAt = 0;
    for (let blockIndex = 0; blockIndex < rsBlockCount; blockIndex++) {
      const dataLength = Math.min(rsDataCapacity, messageLength - writeAt);
      const blockLength = dataLength + cfg.ecc;
      const correction = rsCorrect(frameBytes.slice(readAt, readAt + blockLength), cfg.ecc);
      if (correction.uncorrectable) {
        return {
          ok: false,
          error: 'RS_UNCORRECTABLE',
          crcOk: false,
          correctedBytes: 0,
          frameOffsetSamples: lock.position,
          lockScore: lock.score,
          snrDb: decoded.snrDb,
          toneMarginDb: decoded.toneMarginDb,
          bitRateBps: cfg.bitsPerSymbol * sampleRate / SYMBOL_SAMPLES
        };
      }
      corrected.set(correction.codeword.slice(0, dataLength), writeAt);
      correctedBytes += correction.correctedBytes;
      for (const position of correction.positions) correctedPositions.push((readAt - 6) + position);
      readAt += blockLength;
      writeAt += dataLength;
    }

    const canonicalLength = (corrected[0] << 8) | corrected[1];
    const payload = corrected.slice(2, 2 + payloadLength);
    const crcExpected = ((corrected[2 + payloadLength] << 24) |
      (corrected[3 + payloadLength] << 16) |
      (corrected[4 + payloadLength] << 8) |
      corrected[5 + payloadLength]) >>> 0;
    const crcActual = crc32(payload);
    const crcOk = canonicalLength === payloadLength && crcExpected === crcActual;
    if (!crcOk) {
      return {
        ok: false,
        error: 'CRC_MISMATCH',
        crcOk: false,
        correctedBytes,
        correctedPositions,
        frameOffsetSamples: lock.position,
        lockScore: lock.score,
        snrDb: decoded.snrDb,
        toneMarginDb: decoded.toneMarginDb,
        bitRateBps: cfg.bitsPerSymbol * sampleRate / SYMBOL_SAMPLES
      };
    }

    return {
      ok: true,
      payload,
      text: utf8Decode(payload),
      crcOk: true,
      correctedBytes,
      correctedPositions,
      frameOffsetSamples: lock.position,
      lockScore: lock.score,
      snrDb: decoded.snrDb,
      toneMarginDb: decoded.toneMarginDb,
      bitRateBps: cfg.bitsPerSymbol * sampleRate / SYMBOL_SAMPLES,
      payloadLength,
      band: cfg.band,
      order: cfg.order,
      ecc: cfg.ecc,
      frequencies: freqs,
      preambleLock: lock.score
    };
  }

  /* ---------- Deterministic acoustic channel simulator ---------- */
  function lcg(seed) {
    let state = (seed == null ? 0xC0DE2026 : seed) >>> 0;
    return function () {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  function gaussianPair(random) {
    const u = Math.max(random(), 1e-12);
    const v = random();
    const radius = Math.sqrt(-2 * Math.log(u));
    return [radius * Math.cos(2 * Math.PI * v), radius * Math.sin(2 * Math.PI * v)];
  }

  function impairSignal(samplesInput, options) {
    options = options || {};
    const input = samplesInput instanceof Float32Array ? samplesInput : Float32Array.from(samplesInput);
    const random = lcg(options.seed);
    const echoDelay = Math.max(0, Math.round(Number(options.echoDelaySamples == null ? 1312 : options.echoDelaySamples)));
    const echo = Math.max(0, Number(options.echo || 0));
    const clip = Number(options.clip || 0);
    let offset = Math.max(0, Math.round(Number(options.offset || 0)));
    if (options.randomOffset) offset = Math.floor(random() * Math.max(1, Number(options.maxOffset || 8000)));
    const snr = options.snr == null ? null : Number(options.snr);
    if (snr != null && !Number.isFinite(snr)) throw new RangeError('SNR must be a finite number of dB');
    if (!(offset <= MAX_OFFSET_SAMPLES)) throw new RangeError('Leading silence must be at most ' + MAX_OFFSET_SAMPLES + ' samples');
    if (!(echoDelay <= MAX_ECHO_DELAY_SAMPLES)) throw new RangeError('Echo delay must be at most ' + MAX_ECHO_DELAY_SAMPLES + ' samples');

    const echoed = new Float32Array(input.length + echoDelay);
    for (let i = 0; i < input.length; i++) echoed[i] += input[i];
    if (echo > 0) {
      for (let i = 0; i < input.length; i++) echoed[i + echoDelay] += input[i] * echo;
    }

    let signalPower = 0;
    for (let i = 0; i < input.length; i++) signalPower += input[i] * input[i];
    signalPower /= Math.max(1, input.length);
    const noisePower = snr == null ? 0 : signalPower / Math.pow(10, snr / 10);
    const sigma = Math.sqrt(noisePower);

    const out = new Float32Array(echoed.length + offset);
    let spare = null;
    for (let i = 0; i < echoed.length; i++) {
      let noise = 0;
      if (sigma > 0) {
        if (spare == null) {
          const pair = gaussianPair(random);
          noise = pair[0] * sigma;
          spare = pair[1] * sigma;
        } else {
          noise = spare;
          spare = null;
        }
      }
      let y = echoed[i] + noise;
      if (clip > 0) y = Math.max(-clip, Math.min(clip, y));
      out[offset + i] = y;
    }
    if (sigma > 0) {
      for (let i = 0; i < offset; i++) {
        const pair = gaussianPair(random);
        out[i] = pair[0] * sigma;
      }
    }
    Object.defineProperty(out, 'appliedOffset', { value: offset, enumerable: false });
    return out;
  }

  const PRESETS = Object.freeze({
    'burst-damage-repair': Object.freeze({ band: 'audible', ecc: 16, order: 4, snr: null, echo: 0, clip: 0, offset: 0, damage: 6, label: 'Burst Damage Repair' }),
    'clean-retro-chirp': Object.freeze({ band: 'audible', ecc: 16, order: 4, snr: null, echo: 0, clip: 0, offset: 0, label: 'Clean Retro Chirp' }),
    'noisy-cafe-8db-fec': Object.freeze({ band: 'audible', ecc: 32, order: 4, snr: 8, echo: 0.08, clip: 0, offset: 900, label: 'Noisy Cafe 8 dB FEC' }),
    'echo-hallway-multipath': Object.freeze({ band: 'audible', ecc: 16, order: 4, snr: 18, echo: 0.3, echoDelaySamples: 1750, clip: 0, offset: 1400, label: 'Echo Hallway Multipath' }),
    'clipped-mic-recovery': Object.freeze({ band: 'audible', ecc: 32, order: 4, snr: 14, echo: 0.05, clip: 0.55, offset: 700, label: 'Clipped Mic Recovery' }),
    'near-ultrasonic-whisper': Object.freeze({ band: 'ultrasonic', ecc: 16, order: 4, snr: 12, echo: 0.04, clip: 0, offset: 1200, label: 'Near-Ultrasonic Whisper' }),
    'unrecoverable-jamming-limit': Object.freeze({ band: 'audible', ecc: 8, order: 4, snr: -10, echo: 0.45, clip: 0.45, offset: 500, label: 'Unrecoverable Jamming Limit' })
  });

  return {
    SAMPLE_RATE,
    SYMBOL_SAMPLES,
    MAX_PAYLOAD_BYTES,
    MAX_OFFSET_SAMPLES,
    MAX_ECHO_DELAY_SAMPLES,
    BARKER13,
    BANDS,
    PRESETS,
    gfExp: Array.from(gfExp.slice(0, 255)),
    gfLog: Array.from(gfLog),
    gfAdd,
    gfMul,
    gfDiv,
    gfPow,
    gfInverse,
    crc32,
    rsGeneratorPoly,
    rsEncode,
    rsSyndromes,
    rsCorrect,
    encodeWav,
    parseWav,
    frequencyPlan,
    preambleSymbols,
    bytesToSymbols,
    symbolsToBytes,
    encodeFrame,
    modulate,
    damageFrame,
    resample,
    toModemRate,
    demodulate,
    impairSignal,
    utf8Encode,
    utf8Decode,
    concatBytes
  };
});
