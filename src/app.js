(function () {
  'use strict';

  const engine = window.ChirpWireEngine;
  const $ = id => document.getElementById(id);
  const message = $('message');
  const band = $('band');
  const ecc = $('ecc');
  const order = $('order');
  const snr = $('snr');
  const echo = $('echo');
  const clip = $('clip');
  const offset = $('offset');
  const damage = $('damage');
  const preset = $('preset');
  const txStatus = $('txStatus');
  const telemetry = $('telemetry');
  const byteMap = $('byteMap');
  const messageError = $('messageError');

  let tx = null;
  let txKey = '';
  let shownSamples = null;
  let lastResult = null;
  let echoDelaySamples = 1312;

  function modemOptions() {
    return { band: band.value, ecc: Number(ecc.value), order: Number(order.value) };
  }

  function channelOptions() {
    const snrValue = Number(snr.value);
    return {
      snr: snrValue >= 30 ? null : snrValue,
      echo: Number(echo.value),
      clip: Number(clip.value),
      offset: Number(offset.value),
      seed: 0xC0DE2026,
      echoDelaySamples
    };
  }

  function updateSliderLabels() {
    $('snrOut').textContent = Number(snr.value) >= 30 ? 'clean' : `${snr.value} dB`;
    $('echoOut').textContent = Number(echo.value).toFixed(2);
    $('clipOut').textContent = Number(clip.value) <= 0 ? 'off' : Number(clip.value).toFixed(2);
    $('offsetOut').textContent = `${offset.value} samples`;
    $('damageOut').textContent = `${damage.value} of ${damage.max} repairable bytes`;
    /* The name stays constant ("AWGN noise"); the live value rides along as the value text. */
    snr.setAttribute('aria-valuetext', $('snrOut').textContent);
    echo.setAttribute('aria-valuetext', $('echoOut').textContent);
    clip.setAttribute('aria-valuetext', $('clipOut').textContent);
    offset.setAttribute('aria-valuetext', $('offsetOut').textContent);
    damage.setAttribute('aria-valuetext', $('damageOut').textContent);
  }

  function syncDamageLimit() {
    damage.max = String(Number(ecc.value) / 2);
    updateSliderLabels();
  }

  function setStatus(text) {
    txStatus.textContent = text;
  }

  function fitCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    const width = Math.max(320, Math.floor(rect.width * ratio));
    /* Setting canvas.height rewrites the height attribute, so keep the design height separately. */
    if (!canvas.dataset.logicalHeight) canvas.dataset.logicalHeight = canvas.getAttribute('height');
    const height = Math.floor(Number(canvas.dataset.logicalHeight) * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return { ctx: canvas.getContext('2d'), width: canvas.width, height: canvas.height, ratio };
  }

  function drawGrid(ctx, width, height) {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#020914';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(90, 160, 210, 0.12)';
    ctx.lineWidth = 1;
    for (let x = 0; x < width; x += width / 12) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
    }
    for (let y = 0; y < height; y += height / 6) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
    }
  }

  function drawWave(samples) {
    const { ctx, width, height } = fitCanvas($('scope'));
    drawGrid(ctx, width, height);
    if (!samples || !samples.length) return;
    const mid = height / 2;
    const grad = ctx.createLinearGradient(0, 0, width, 0);
    grad.addColorStop(0, '#41e8ff');
    grad.addColorStop(0.55, '#67f7a8');
    grad.addColorStop(1, '#a987ff');
    ctx.strokeStyle = grad;
    ctx.lineWidth = Math.max(1.4, width / 600);
    ctx.beginPath();
    const stride = Math.max(1, Math.floor(samples.length / width));
    for (let x = 0; x < width; x++) {
      const at = Math.min(samples.length - 1, Math.floor(x * samples.length / width));
      let peak = 0;
      for (let j = 0; j < stride && at + j < samples.length; j++) peak = Math.max(peak, Math.abs(samples[at + j]));
      const sign = samples[at] >= 0 ? 1 : -1;
      const y = mid - sign * peak * mid * 0.86;
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    if (lastResult && Number.isFinite(lastResult.frameOffsetSamples)) {
      const x = lastResult.frameOffsetSamples / samples.length * width;
      ctx.strokeStyle = 'rgba(255,191,71,.9)';
      ctx.setLineDash([7, 6]);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffbf47';
      ctx.font = `${Math.max(11, width / 70)}px ui-monospace, monospace`;
      ctx.fillText('preamble lock', Math.min(width - 130, x + 8), 18);
    }
  }

  function goertzel(samples, start, length, frequency, sampleRate) {
    const omega = 2 * Math.PI * frequency / sampleRate;
    const coeff = 2 * Math.cos(omega);
    let s0 = 0, s1 = 0, s2 = 0;
    for (let i = 0; i < length; i++) {
      s0 = samples[start + i] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return Math.max(0, (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (length * length));
  }

  function drawSpectrogram(samples, opts) {
    const { ctx, width, height } = fitCanvas($('spectrogram'));
    drawGrid(ctx, width, height);
    if (!samples || !samples.length) return;
    const cfg = opts || modemOptions();
    const bandInfo = engine.BANDS[cfg.band === 'ultrasonic' ? 'ultrasonic' : 'audible'];
    const cols = Math.min(180, Math.max(70, Math.floor(width / 7)));
    const rows = Math.min(110, Math.max(56, Math.floor(height / 5)));
    const win = 256;
    const usable = Math.max(1, samples.length - win);
    const cellW = width / cols;
    const cellH = height / rows;
    let maxPower = 1e-9;
    const powers = new Float64Array(cols * rows);
    for (let c = 0; c < cols; c++) {
      const start = Math.floor(c / cols * usable);
      for (let r = 0; r < rows; r++) {
        const frac = 1 - r / (rows - 1);
        const hz = bandInfo.minHz + frac * (bandInfo.maxHz - bandInfo.minHz);
        const p = goertzel(samples, start, win, hz, engine.SAMPLE_RATE);
        powers[c * rows + r] = p;
        if (p > maxPower) maxPower = p;
      }
    }
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        const v = Math.log10(1 + 9000 * powers[c * rows + r] / maxPower) / Math.log10(9001);
        const hue = 220 - v * 175;
        ctx.fillStyle = `hsl(${hue} 95% ${8 + v * 58}%)`;
        ctx.fillRect(c * cellW, r * cellH, Math.ceil(cellW), Math.ceil(cellH));
      }
    }
  }

  /* The caption and canvas labels describe the frame on screen now, so a screen reader is never told about a frame that was replaced. */
  function describeInstruments(opts) {
    const cfg = opts || modemOptions();
    const bandInfo = engine.BANDS[cfg.band === 'ultrasonic' ? 'ultrasonic' : 'audible'];
    const drawn = Boolean(shownSamples && shownSamples.length);
    const mark = lastResult && Number.isFinite(lastResult.frameOffsetSamples) && lastResult.frameOffsetSamples >= 0
      ? `, ${lastResult.ok ? 'preamble locked' : 'frame-start candidate'} at sample ${lastResult.frameOffsetSamples}`
      : '';
    $('spectroCaption').textContent = drawn ? `${bandInfo.minHz} to ${bandInfo.maxHz} Hz · preamble chirp and FSK symbols` : '';
    $('bandRange').textContent = `Tones from ${bandInfo.minHz} to ${bandInfo.maxHz} Hz`;
    $('scope').setAttribute('aria-label', drawn ? `Oscilloscope: acoustic waveform of the current frame${mark}` : 'Oscilloscope: no frame on screen');
    $('spectrogram').setAttribute('aria-label', drawn ? `Spectrogram: tone energy over time across the ${bandInfo.minHz} to ${bandInfo.maxHz} Hz band` : 'Spectrogram: no frame on screen');
    $('energy').setAttribute('aria-label', drawn ? 'Goertzel tone energy: detector output at each carrier frequency for the first data symbol' : 'Goertzel tone energy: no frame on screen');
  }

  function drawEnergy(samples, opts) {
    const { ctx, width, height } = fitCanvas($('energy'));
    drawGrid(ctx, width, height);
    const cfg = opts || modemOptions();
    const freqs = engine.frequencyPlan(cfg.band, Number(cfg.order || 4));
    if (!samples || samples.length < engine.SYMBOL_SAMPLES) return;
    const start = lastResult && lastResult.frameOffsetSamples >= 0
      ? Math.min(Math.max(0, samples.length - engine.SYMBOL_SAMPLES - 1), lastResult.frameOffsetSamples + engine.preambleSymbols(Number(cfg.order || 4)).length * engine.SYMBOL_SAMPLES)
      : 0;
    const values = freqs.map(f => goertzel(samples, start, engine.SYMBOL_SAMPLES, f, engine.SAMPLE_RATE));
    const max = Math.max(...values, 1e-9);
    const gap = width * 0.035;
    const barW = (width - gap * (values.length + 1)) / values.length;
    values.forEach((v, i) => {
      const h = Math.pow(v / max, 0.42) * height * 0.74;
      const x = gap + i * (barW + gap);
      const y = height - h - 34;
      const grad = ctx.createLinearGradient(0, y, 0, height);
      grad.addColorStop(0, i % 2 ? '#67f7a8' : '#41e8ff');
      grad.addColorStop(1, 'rgba(65,232,255,.08)');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, barW, h);
      ctx.fillStyle = '#e9f4ff';
      ctx.font = `${Math.max(10, width / 82)}px ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.fillText(`${Math.round(freqs[i])}`, x + barW / 2, height - 12);
    });
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(233,244,255,.86)';
    ctx.fillText('first data-symbol Goertzel bank, Hz', 12, 21);
  }

  function renderAll(samples, opts) {
    shownSamples = samples;
    drawWave(samples);
    drawSpectrogram(samples, opts);
    drawEnergy(samples, opts);
    describeInstruments(opts);
  }

  function messageProblem(payload) {
    if (!payload.length) return 'Enter a message to transmit.';
    if (payload.length > engine.MAX_PAYLOAD_BYTES) {
      return `This message is ${payload.length} bytes. The limit is ${engine.MAX_PAYLOAD_BYTES} bytes.`;
    }
    return '';
  }

  function showMessageProblem(problem) {
    if (messageError.textContent !== problem) messageError.textContent = problem;
    messageError.hidden = !problem;
    message.setAttribute('aria-invalid', String(Boolean(problem)));
  }

  function currentKey() {
    return JSON.stringify([message.value, modemOptions()]);
  }

  /* Returns null, with the reason shown beside the message, when there is nothing valid to send. */
  function synthesize() {
    const payload = engine.utf8Encode(message.value);
    const problem = messageProblem(payload);
    showMessageProblem(problem);
    lastResult = null;
    byteMap.innerHTML = '';
    if (problem) {
      tx = null;
      setStatus('Nothing was synthesized.');
      telemetry.textContent = 'No frame decoded yet.';
      renderAll(null);
      return null;
    }
    tx = engine.modulate(payload, modemOptions());
    txKey = currentKey();
    renderAll(tx.samples);
    setStatus(`Synthesized ${payload.length} bytes as ${(tx.samples.length / tx.sampleRate).toFixed(2)} seconds of phase-continuous ${tx.order}-FSK at ${tx.bitRateBps.toFixed(1)} bit/s.`);
    telemetry.textContent = 'Clean waveform synthesized. Use Play, Download WAV, or Impair & Decode.';
    return tx;
  }

  /* The frame for what is in the form right now, re-encoded whenever the message or modem changed. */
  function ensureTx() {
    return tx && txKey === currentKey() ? tx : synthesize();
  }

  function impair(current) {
    const damaged = engine.damageFrame(current, Number(damage.value), 0xC0DE2026);
    return { samples: engine.impairSignal(damaged.samples, channelOptions()), damagedPositions: damaged.damagedPositions };
  }

  async function playSamples(samples) {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) {
      setStatus('Web Audio API is not available in this browser.');
      return;
    }
    const audio = new AudioCtor({ sampleRate: engine.SAMPLE_RATE });
    const buffer = audio.createBuffer(1, samples.length, engine.SAMPLE_RATE);
    buffer.copyToChannel(Float32Array.from(samples), 0);
    const source = audio.createBufferSource();
    const gain = audio.createGain();
    gain.gain.value = 0.82;
    source.buffer = buffer;
    source.connect(gain).connect(audio.destination);
    source.onended = () => audio.close();
    source.start();
    setStatus('Playing acoustic frame through the local speaker output…');
  }

  function downloadSamples(samples, name) {
    const wav = engine.encodeWav(samples, engine.SAMPLE_RATE);
    const blob = new Blob([wav], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderResult(result, samples, inputText, damagedPositions) {
    lastResult = result;
    const lines = [];
    const injected = damagedPositions && damagedPositions.length
      ? `burst damage injected: ${damagedPositions.length} byte(s) at codeword positions ${damagedPositions.join(', ')}`
      : '';
    if (result.ok) {
      lines.push('DECODE: SUCCESS');
      lines.push(`payload: ${JSON.stringify(result.text)}`);
      lines.push(`bit-exact versus studio input: ${result.text === inputText}`);
      lines.push(`CRC-32: ${result.crcOk ? 'PASS' : 'FAIL'}`);
      if (injected) lines.push(injected);
      lines.push(`Reed-Solomon repaired bytes: ${result.correctedBytes}`);
      lines.push(`repaired codeword positions: ${(result.correctedPositions || []).join(', ') || 'none'}`);
      lines.push(`residual-noise SNR estimate: ${result.snrDb.toFixed(2)} dB`);
      lines.push(`tone-margin estimate: ${result.toneMarginDb.toFixed(2)} dB`);
      lines.push(`bit rate: ${result.bitRateBps.toFixed(1)} bit/s`);
      lines.push(`frame-start lock: sample ${result.frameOffsetSamples}`);
      lines.push(`preamble lock score: ${result.lockScore.toFixed(3)}`);
    } else {
      lines.push('DECODE: HONEST FAILURE');
      lines.push(`error: ${result.error}`);
      if (injected) lines.push(injected);
      lines.push(`frame-start candidate: sample ${result.frameOffsetSamples}`);
      lines.push(`preamble lock score: ${(result.lockScore || 0).toFixed(3)}`);
      /* snrDb is residual noise after equalization; toneMarginDb is the winning-tone lead. They are different measurements. */
      if (Number.isFinite(result.snrDb)) lines.push(`residual-noise SNR estimate: ${result.snrDb.toFixed(2)} dB`);
      if (Number.isFinite(result.toneMarginDb)) lines.push(`tone-margin estimate: ${result.toneMarginDb.toFixed(2)} dB`);
    }
    telemetry.textContent = lines.join('\n');

    byteMap.innerHTML = '';
    if (result.ok) {
      const count = Math.min(255, result.payloadLength + 6 + result.ecc);
      const bad = new Set((result.correctedPositions || []).filter(p => p < count));
      for (let i = 0; i < count; i++) {
        const cell = document.createElement('span');
        if (bad.has(i)) cell.className = 'bad';
        cell.title = bad.has(i) ? `repaired byte ${i}` : `byte ${i}`;
        byteMap.appendChild(cell);
      }
    }
    renderAll(samples);
  }

  function impairAndDecode() {
    const current = ensureTx();
    if (!current) return;
    const { samples, damagedPositions } = impair(current);
    const result = engine.demodulate(samples, modemOptions());
    renderResult(result, samples, message.value, damagedPositions);
    if (result.ok) {
      setStatus(result.correctedBytes
        ? `Recovered bit-for-bit after the hostile channel; Reed-Solomon repaired ${result.correctedBytes} corrupted byte(s).`
        : 'Recovered bit-for-bit. This channel was inside the raw FSK noise margin, so no byte correction was necessary.');
    } else {
      setStatus(`The channel exceeded the correction envelope: ${result.error}. This failure is reported honestly rather than hidden.`);
    }
  }

  function fillPresets() {
    for (const [key, value] of Object.entries(engine.PRESETS)) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = value.label;
      preset.appendChild(option);
    }
  }

  function applyPreset() {
    const p = engine.PRESETS[preset.value];
    if (!p) return;
    band.value = p.band;
    ecc.value = String(p.ecc);
    order.value = String(p.order);
    snr.value = p.snr == null ? 30 : p.snr;
    echo.value = p.echo;
    clip.value = p.clip;
    offset.value = p.offset;
    echoDelaySamples = p.echoDelaySamples || 1312;
    syncDamageLimit();
    damage.value = p.damage || 0;
    updateSliderLabels();
    synthesize();
    impairAndDecode();
  }

  function decodeUploadedFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => { telemetry.textContent = 'Could not read the selected file.'; };
    reader.onload = () => {
      try {
        const wav = engine.parseWav(new Uint8Array(reader.result));
        const samples = engine.toModemRate(wav.samples, wav.sampleRate, modemOptions());
        const result = engine.demodulate(samples, modemOptions());
        renderResult(result, samples, message.value);
        const source = wav.sampleRate === engine.SAMPLE_RATE ? '' : `, resampled from ${wav.sampleRate} Hz`;
        setStatus(result.ok ? `Decoded uploaded WAV: ${file.name}${source}` : `Uploaded WAV failed decode: ${result.error}`);
      } catch (error) {
        byteMap.innerHTML = '';
        setStatus(`Could not decode ${file.name}.`);
        telemetry.textContent = error.message;
      }
    };
    reader.readAsArrayBuffer(file);
  }

  fillPresets();
  syncDamageLimit();
  synthesize();

  $('synthesize').addEventListener('click', synthesize);
  $('play').addEventListener('click', () => {
    const current = ensureTx();
    if (current) playSamples(current.samples);
  });
  $('download').addEventListener('click', () => {
    const current = ensureTx();
    if (current) downloadSamples(current.samples, 'chirpwire-frame.wav');
  });
  $('impairDecode').addEventListener('click', impairAndDecode);
  $('downloadImpaired').addEventListener('click', () => {
    const current = ensureTx();
    if (current) downloadSamples(impair(current).samples, 'chirpwire-impaired-frame.wav');
  });
  message.addEventListener('input', () => showMessageProblem(messageProblem(engine.utf8Encode(message.value))));
  $('applyPreset').addEventListener('click', applyPreset);
  $('wavFile').addEventListener('change', event => decodeUploadedFile(event.target.files[0]));
  for (const input of [snr, echo, clip, offset, damage]) input.addEventListener('input', updateSliderLabels);
  ecc.addEventListener('change', syncDamageLimit);
  for (const input of [band, ecc, order]) input.addEventListener('change', synthesize);
  window.addEventListener('resize', () => renderAll(shownSamples));

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
