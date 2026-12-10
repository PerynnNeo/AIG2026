# Local native reader

The Rentak localhost server can run the English visual reader in an isolated Python environment. The model and vocabulary stay under `.rentak/native/`. Rolling previews use the same CTC decoder on the native and WebAssembly paths. The native reader can also use the trained attention decoder to finish Live phrases in Continuous speech. The hosted site and machines without the native runtime use WebAssembly.

## Setup

Run from the project directory with Python 3.11 or newer. To use an existing copy of the matching `lipread_ctc.int8.onnx` and `tokens.json`, run

```powershell
python scripts/setup-native-reader.py --files "C:\Models\Rentak"
npm start
```

`python scripts/setup-native-reader.py --download` retrieves the two files from the pinned publisher revision. When the files already exist in `.rentak/native`, run the setup command without arguments. Setup verifies the SHA-256 digests and installs pinned ONNX and ONNX Runtime wheels into the project’s private environment. On Windows the wheel also includes DirectML for hardware comparisons. The application chooses the CPU provider. Setting `RENTAK_NATIVE=0` before starting Node forces the browser path. The model publisher lists noncommercial research terms. [Pinned model card](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/tree/9359b251b8d9b8e2d63bada99013bb92eee3b087)

## Trained decoder for Live

After installing the native reader, use its Python interpreter to install the pretrained visual attention decoder. On Windows, run the following from the project root.

```powershell
.\.rentak\native\venv\Scripts\python.exe scripts/setup-attention-decoder.py --download
```

On Linux or macOS, use `.rentak/native/venv/bin/python`. Setup downloads about 261 MB from a pinned Auto-AVSR checkpoint and verifies the decoder tensors before building the local ONNX graph. The checkpoint carries the same research/non-commercial terms as the visual encoder. [Source checkpoint](https://huggingface.co/Amanvir/LRS3_V_WER19.1/tree/c0b413f56b164565865a63f00774ee55a9738cc5)

Restart Rentak and reload Live. **Camera & signal → Reader timing → Prepare reader without camera** shows **Attention decoder available** when the local worker has loaded the weights. In **Continuous speech**, the trained decoder checks tentative sentence endings and completed windows. Rolling previews keep the fast CTC path. A matching completed window reuses the reading prepared during the pause.

## Inference and privacy

The native worker starts on demand. The server accepts same-origin POST requests over loopback. Each read carries 2–300 grayscale 88 × 88 mouth crops as a binary body. Standard reads return one little-endian float32 log-probability per frame and vocabulary token. Attention reads use the same encoder pass and return the decoded words and timings as JSON. Errors and timing headers contain no mouth images, names or transcripts. The reader opens no extra network port. The service processes one read at a time, stops an active computation when its client disconnects and releases the idle worker after five minutes.

The CPU worker splits the verified graph after the visual frontend. Within the same utterance it reuses a frame’s visual features when its five input frames and boundary padding match. Each request recomputes the global quantizer, encoder and CTC head. The worker keeps the previous window’s hashes and features in memory. A final read also holds its encoder output and CTC scores until the decoder consumes them or the next read begins. A new sequence discards the previous state. Live falls back to the browser if the native runtime cannot load or fails during inference.

## Camera-free measurements

`python scripts/benchmark-native-reader.py --clip path/to/clip.u8` compares native CPU, DirectML on Windows and pinned browser WebAssembly. Use a file of at least 40 consecutive preprocessed grayscale mouth frames. The browser part requires Playwright Chromium. The browser reads the graph and clip from an ephemeral loopback server. The script prints three warm runs per length and frame-level token choices. Preparation and playback are outside the timed graph call.

Measured on the i7-13700H Windows laptop, using the same LRS3 evaluation crop sequence (row 0) and full model. Four CPU threads, three timed calls after one warmup per window length, medians rounded to milliseconds.

| Mouth frames | Chromium WASM, ORT Web 1.30.0 | Native CPU, ORT 1.24.4 | DirectML high-performance preference + CPU, ORT 1.24.4 |
| --- | ---: | ---: | ---: |
| 14 | 396 ms | 74 ms | 273 ms |
| 32 | 834 ms | 179 ms | 601 ms |
| 40 | 910 ms | 211 ms | 664 ms |

All three backends selected the same highest-scoring token on every frame of these three overlapping windows. These numbers cover uncached full-model inference on a single naturally spoken clip. End-to-end Live latency also includes frame collection, tracking, decoding, speech generation and playback. Performance depends on machine load and hardware.
