# Local native reader

The Rentak localhost server can run the existing English visual reader in an isolated Python environment. The full model and vocabulary stay under `.rentak/native/`. Live, Rehearsal and replay use the same browser CTC decoder for native and WebAssembly output. The hosted site and a machine without the optional runtime use WebAssembly.

## Setup

Run from the project directory with Python 3.11 or newer. To use an existing copy of the matching `lipread_ctc.int8.onnx` and `tokens.json`, run

```powershell
python scripts/setup-native-reader.py --files "C:\Models\Rentak"
npm start
```

`python scripts/setup-native-reader.py --download` retrieves the two files from the pinned publisher revision. When the files already exist in `.rentak/native`, run the setup command without arguments. Setup verifies the SHA-256 digests and installs pinned ONNX and ONNX Runtime wheels into the project’s private environment. On Windows the wheel also includes DirectML for hardware comparisons. The application chooses the CPU provider. Setting `RENTAK_NATIVE=0` before starting Node forces the browser path. The model publisher lists noncommercial research terms. [Pinned model card](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/tree/9359b251b8d9b8e2d63bada99013bb92eee3b087)

## Inference and privacy

The native worker starts on demand. The server accepts same-origin POST requests over loopback. Each read carries 2–300 grayscale 88 × 88 mouth crops as a binary body. The result carries one little-endian float32 log-probability per frame and vocabulary token. Errors and timing headers contain no mouth images, names or transcripts. The reader opens no extra network port. The service processes one read at a time, stops an active computation when its client disconnects and releases the idle worker after five minutes.

The CPU worker splits the verified graph after the visual frontend. Within the same utterance it reuses a frame’s visual features when its five input frames and boundary padding match. Each request recomputes the global quantizer, encoder and CTC head. The worker retains only the previous window’s hashes and features in memory. A new sequence discards that state. Live falls back to the browser if the native runtime cannot load or fails during inference.

## Camera-free measurements

`python scripts/benchmark-native-reader.py --clip path/to/clip.u8` compares native CPU, DirectML on Windows and pinned browser WebAssembly. Use a file of at least 40 consecutive preprocessed grayscale mouth frames. The browser part requires Playwright Chromium. The browser reads the graph and clip from an ephemeral loopback server. The script prints three warm runs per length and frame-level token choices. Preparation and playback are outside the timed graph call.

Measured on the i7-13700H Windows laptop, using the same LRS3 evaluation crop sequence (row 0) and full model. Four CPU threads, three timed calls after one warmup per window length, medians rounded to milliseconds.

| Mouth frames | Chromium WASM, ORT Web 1.30.0 | Native CPU, ORT 1.24.4 | DirectML high-performance preference + CPU, ORT 1.24.4 |
| --- | ---: | ---: | ---: |
| 14 | 396 ms | 74 ms | 273 ms |
| 32 | 834 ms | 179 ms | 601 ms |
| 40 | 910 ms | 211 ms | 664 ms |

All three backends selected the same highest-scoring token on every frame of these three overlapping windows. These numbers cover uncached full-model inference on a single naturally spoken clip. End-to-end Live latency also includes frame collection, tracking, decoding, speech generation and playback. Performance depends on machine load and hardware.
