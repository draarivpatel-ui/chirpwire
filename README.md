# ChirpWire

**Discipline: Freestyle** (Code Olympics Winter Championship 2026)

ChirpWire is an idea nobody asked for, taken too seriously: a complete acoustic data modem that turns arbitrary UTF-8 text or binary bytes into real playable 16-bit PCM sound, then recovers those bytes bit-for-bit after noise, multipath echo, hard microphone clipping, and arbitrary leading silence.

It is not a mockup, a visualization of someone else's modem, or a network-dependent demo. The finite-field arithmetic, Reed-Solomon encoder/decoder, CRC-32, waveform synthesizer, WAV parser, frame synchronizer, Goertzel demodulator, deterministic impairment channel, CLI, tests, and offline browser studio are all implemented in this repository with **zero runtime dependencies and zero development dependencies**.

**Live demo:** https://aariv.xyz/chirpwire/

## Why ChirpWire exists

Sound is a hostile, lossy, strangely beautiful data medium. Speakers resonate, rooms echo, microphones clip, automatic gain control lies, and yet modems once moved the world through far worse channels. ChirpWire exists to make that invisible negotiation tangible: you can type a message, hear it become frequency-shifted chirps, deliberately corrupt the acoustic signal, and watch algebraic error correction repair the damage byte by byte.

The Freestyle brief rewards originality and depth of execution. ChirpWire chooses depth in a small but complete system: physical-layer modulation, synchronization, information theory, error correction, honest failure behavior, deterministic verification, and a polished offline instrument for inspecting all of it.

## One-command quickstart

Requires Node.js 18 or newer. There is nothing to install.

```sh
node bin/chirpwire.mjs encode "Hello Code Olympics 2026!" --out hello.wav --band audible --ecc 16
```

Decode it:

```sh
node bin/chirpwire.mjs decode hello.wav --band audible --ecc 16
```

Stress the complete pipeline in one command:

```sh
node bin/chirpwire.mjs roundtrip "Secret payload" --snr 8 --echo 0.25 --clip 0.7 --offset 4000
```

The roundtrip command encodes, injects deterministic channel damage, decodes, checks bit-exact equality, and prints CRC, Reed-Solomon correction, tone-margin, bit-rate, and frame-offset telemetry.

Useful variations, starting with a small binary file to send:

```sh
node -e "require('fs').writeFileSync('payload.bin', Buffer.from([0, 255, 1, 254, 67, 87]))"
node bin/chirpwire.mjs encode --in payload.bin --out payload.wav --band ultrasonic --ecc 32 --order 8
node bin/chirpwire.mjs decode payload.wav --band ultrasonic --ecc 32 --order 8 --out recovered.bin
node bin/chirpwire.mjs roundtrip "binary-safe too" --snr 6 --echo 0.2 --clip 0.5 --offset 4000 --ecc 32 --damage 12
```

The last command corrupts 12 transmitted bytes on top of the noise, echo and clipping. It prints `correctedBytes=12` and `bitExact=true` because Reed-Solomon repaired every one of them. `--damage` accepts up to half of `--ecc`, which is the most the code can repair in one block.

`decode` also reads recordings made elsewhere: 16-bit PCM WAV, mono or stereo, at 8 to 192 kHz, including the usual 48 kHz. Flags are checked before any work starts, so a mistyped number, band or option name stops with a clear message and a nonzero exit code.

## One-command verification

```sh
npm test
```

This invokes only the built-in Node test runner:

```sh
node --test tests/chirpwire.test.mjs
```

The suite covers GF(256) arithmetic, exact Reed-Solomon recovery at the full correction radius, the canonical CRC-32 vector, RIFF/WAVE structure and PCM behavior, clean audible and near-ultrasonic round trips, sample-accurate frame locking at arbitrary offsets, decoding of signals synthesized natively at 48, 32, 24 and 16 kHz, hostile-channel correction, exact repair of deliberately damaged bytes, honest jamming failure, 60 deterministic randomized binary payloads, CLI subprocesses and invalid-flag rejection, every CLI command in this README, browser-studio wiring, service-worker cache isolation, and strict dependency/external-URL hygiene. It prints an explicit `EXACT_ASSERTION_COUNT` line.

Syntax verification is also one command:

```sh
npm run check
```

## Offline Web Audio Studio

Open `index.html` directly in a browser, or serve the directory with any local static file server. There are no CDNs, fonts, APIs, analytics, external images, or remote scripts.

The studio includes:

- a transmit panel for arbitrary text/JSON payloads;
- audible and near-ultrasonic acoustic bands;
- 4-FSK or 8-FSK modulation;
- Reed-Solomon parity strengths of 8, 16, or 32 bytes;
- live speaker playback through the Web Audio API;
- exact `.wav` download;
- a Burst / Symbol Damage control that corrupts an exact number of transmitted bytes;
- AWGN, echo/multipath, clipping, and leading-silence controls;
- immediate impaired-waveform decoding;
- corrected-byte telemetry and a visual repaired-byte map;
- a high-DPI oscilloscope;
- a spectrogram waterfall;
- a Goertzel tone-energy constellation/bar display;
- seven curated channel presets, including a deliberately unrecoverable jamming-limit case.

When served rather than opened as a file, `sw.js` caches only local project assets for offline reuse. Core studio operation does not depend on the service worker.

## How ChirpWire compares to ggwave and minimodem

Data over sound is not a new idea, and two open-source projects do it very well.

- **[ggwave](https://github.com/ggerganov/ggwave)** is a C/C++ library with Python, JavaScript and mobile bindings. It sends six tones at once, also uses Reed-Solomon, and runs on phones, browsers and microcontrollers.
- **[minimodem](https://github.com/kamalmostafa/minimodem)** is a command-line FSK modem that speaks real standards such as Bell 103, Bell 202 and RTTY, live or from audio files.

If you need to move data between real devices today, use one of those. ChirpWire is built to show how such a modem works and how it fails. Its choices follow from that:

- **Plain JavaScript with no dependencies.** One readable engine file runs unchanged in Node and in the browser, with no WebAssembly and no build step.
- **Visible error correction.** Every decode reports how many bytes Reed-Solomon repaired and exactly where, or names the reason it failed.
- **An impairment studio.** You can damage a known number of bytes, add noise, echo and clipping, and watch the same signal recover or break. Every run is seeded, so results repeat.

The costs are real. ChirpWire sends one tone at a time, has no live microphone receiver, follows no modem standard, and is not compatible with either project.

## Signal-processing architecture

### Frame format

Each transmitted frame contains:

1. a deterministic preamble;
2. three copies of the two-byte payload length for majority reconstruction;
3. a canonical two-byte payload length;
4. the payload bytes;
5. a four-byte IEEE 802.3 CRC-32;
6. systematic Reed-Solomon parity bytes.

The preamble combines alternating mark/space tones with the thirteen-symbol Barker sequence. A narrowband onset detector locates the approximate frame, a Goertzel preamble correlator finds the spectral lock, and a normalized time-domain matched-template refinement then locks the frame start to the exact sample in the deterministic test channels. Because data length is transmitted inside the frame, no out-of-band metadata is needed.

### Multi-tone FSK modulation

ChirpWire uses 44.1 kHz mono PCM and 256-sample symbols. Tone frequencies are constrained to integer cycles per symbol, making them orthogonal under the Goertzel receiver and naturally phase-aligned at symbol boundaries. Every symbol is cosine-tapered to avoid clicks and spectral splatter.

- 4-FSK carries 2 bits per symbol, approximately 344.5 bit/s before framing overhead.
- 8-FSK carries 3 bits per symbol, approximately 516.8 bit/s before framing overhead.

Two bands are provided:

- **Audible Retro Modem:** 1200 to 3200 Hz;
- **High-Pitch Near-Ultrasonic:** 14500 to 17500 Hz.

### Sample-rate conversion

Phones usually record at 48 kHz. A recording at any rate other than 44.1 kHz is converted with a Kaiser-windowed sinc filter before demodulation, and stereo is averaged to mono. Source positions are computed with whole numbers, so timing error does not build up over a long file. Reported frame offsets count 44.1 kHz samples.

A recording must be fast enough to hold the tones. The audible band decodes from 16, 24, 32, 44.1 and 48 kHz files. The near-ultrasonic band reaches 17.5 kHz, so 32 kHz and slower files are refused with `SAMPLE_RATE_TOO_LOW`.

### Reed-Solomon forward error correction

The implementation uses GF(256) with primitive polynomial `0x11D` and generator roots beginning at alpha^0. Longer payloads are split into sequential Reed-Solomon blocks so every codeword respects the 255-byte finite-field block-length limit; the frame format supports payloads up to 2048 bytes without pretending that an over-long single RS codeword is valid. It implements:

- systematic Reed-Solomon encoding;
- syndrome computation;
- Berlekamp-Massey error-locator synthesis;
- Chien search for error positions;
- the formal error evaluator and Forney magnitude calculation;
- post-correction syndrome verification.

Supported parity widths are 8, 16, and 32 bytes, correcting up to 4, 8, or 16 byte errors respectively when error positions are unknown. The decoder does not silently exaggerate success: failure surfaces as `RS_UNCORRECTABLE` or `CRC_MISMATCH`.

### CRC-32 integrity check

The exact reflected IEEE 802.3 CRC-32 is used. The test suite verifies the canonical vector:

```text
"123456789" -> 0xCBF43926
```

CRC validation happens after Reed-Solomon correction, providing an independent end-to-end integrity check.

### Goertzel demodulation and telemetry

A bank of Goertzel filters evaluates each symbol at the exact orthogonal tone frequencies. The receiver reports:

- corrected byte count;
- corrected codeword positions;
- CRC status;
- residual-noise SNR estimate in dB;
- strongest-tone margin in dB;
- nominal bit rate;
- frame-start offset in samples;
- preamble lock score.

The residual-noise estimate subtracts coherent winning-tone power from each symbol's broadband energy. Echo, clipping products, and interference are conservatively counted as residual noise, so the estimate can be lower than the simulator's nominal AWGN SNR. The separate tone-margin estimate compares the winning tone energy with the strongest competing in-band tone. Neither is claimed to be a laboratory-grade calibrated measurement.

### Deterministic impairment channel

`impairSignal` applies a seeded channel model:

- additive white Gaussian noise at a requested SNR;
- delayed echo/multipath with configurable amplitude;
- hard amplitude clipping;
- arbitrary leading silence;
- deterministic seeded randomness for reproducible tests and demos.

The same model drives the CLI roundtrip command, the browser lab, and the automated test suite.

## Honest limits

ChirpWire's recovery results are exact for the implemented software-defined channel. They are not a guarantee of arbitrary real-world speaker-to-microphone performance. A physical air gap introduces clock drift, unknown sample-rate conversion, automatic gain control, compressor/limiter behavior, speaker and microphone frequency-response nulls, nonlinear distortion, room reverberation with many reflections, Doppler motion, acoustic interference, and operating-system audio buffering. This implementation is single-clock and waveform-file oriented; it does not yet implement live microphone clock tracking, adaptive equalization, Doppler correction, or continuous streaming resynchronization. Decoding at 48 kHz and the other rates is verified on signals synthesized at those rates, not on recordings made with a physical microphone.

The near-ultrasonic band is especially hardware-dependent. Many laptop speakers, microphones, noise-suppression pipelines, and Bluetooth audio paths attenuate or aggressively process frequencies above 14 kHz. The audible band is the practical demo band; the ultrasonic band is included as an exploration of marginally perceptible data sound, not as a promise of invisibility.

The `unrecoverable-jamming-limit` preset is intentionally honest. Beyond the correction radius or synchronization margin, ChirpWire reports failure instead of inventing a payload.

## Project layout

```text
bin/chirpwire.mjs          command-line encoder/decoder/roundtrip harness
src/chirpwire_engine.js    zero-dependency DSP, FEC, WAV, channel, and modem engine
src/app.js                 browser studio controller and canvas renderers
index.html                 offline studio shell
styles.css                 studio presentation
sw.js                      optional offline cache for static-server use
manifest.webmanifest       local PWA metadata
tests/chirpwire.test.mjs   comprehensive deterministic verification suite
package.json               empty dependency manifest and one-command scripts
```

## AI disclosure

ChirpWire was built with AI coding assistance during the December 18 to 21, 2026 Code Olympics Winter Championship window. The implementation was not copied as a black box: the finite-field arithmetic, Reed-Solomon correction path, CRC vector, waveform framing, synchronization behavior, acoustic round trips, hostile-channel recovery, honest failure modes, CLI, tests, and dependency hygiene were reviewed and verified through executable assertions in this repository.
