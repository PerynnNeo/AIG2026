# Visual decoder evaluation

## Trained decoder for completed Live phrases

The native Continuous speech reader uses the original Auto-AVSR attention decoder to reconsider uncertain tokens when a phrase ends. The public INT8 export supplies the visual encoder and CTC output. The six-layer decoder uses the encoder’s sequence of mouth features and the preceding tokens to score possible readings. It can replace, insert or remove a token. Each candidate must align to the visual CTC output and preserve the leading reading’s recognized negations and common number words. Rolling previews use the original fast reader. [Visual model card](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx) · [Decoder checkpoint](https://huggingface.co/Amanvir/LRS3_V_WER19.1/tree/c0b413f56b164565865a63f00774ee55a9738cc5)

We used LRS3 rows 0–23 to choose a fixed policy. The decoder starts with four leading hypotheses from a width-16 CTC search, checks up to four uncertain token positions per hypothesis, then combines the trained decoder score (90%) with exact CTC sequence likelihood (10%). Rows 48–119 were reserved for a separate evaluation after those choices were fixed. The clips show people speaking English naturally. The benchmark uses only their mouth video. Performance on genuinely silent articulation from a live laptop webcam requires a separate measurement. [Pinned evaluation data](https://huggingface.co/datasets/mattymchen/lrs3-test/tree/9c28ed4b7c87b720f030b5996ef6e7789d7f4a8a)

Both readers completed every clip on the Ryzen 9 9950X desktop using four CPU threads. Each baseline caption came from the previous Continuous speech decoder. Word error rate (WER) counts replaced, missing and extra words across the set, divided by the total number of reference words.

| Split | Word errors / reference words, previous → trained | WER, previous → trained | Exact captions, previous → trained | Clips improved / tied / worse | Full-window request p50 / p95, previous → trained |
| --- | ---: | ---: | ---: | ---: | ---: |
| Development, 24 clips | 63 / 164 → 58 / 164 | 38.41% → 35.37% | 4 → 5 | 7 / 15 / 2 | 54 / 112 ms → 95 / 193 ms |
| Held out, 72 clips | 138 / 590 → 117 / 590 | 23.39% → 19.83% | 22 → 31 | 23 / 39 / 10 | 61 / 170 ms → 114 / 290 ms |

The laptop streaming helper defaults to 20 fps. In a second check, we sampled the same 72 held-out videos at 50 ms intervals and passed the crops through Live’s usual frame resampling. At that rate, word errors fell from **177 to 161 out of 590** (30.00% → 27.29% WER). Exact captions increased from 18 to 24. This simulation isolates the lower capture rate. It uses the original image quality and assumes evenly spaced frames.

We also replayed eight development clips twice in Edge with a warm reader, real 25 fps mouth images, fixed face landmarks and captions only. Both versions displayed private words and a final caption on all 16 trials. The first displayed word was correct on 13/16 in both. The previous reader showed the first words at a median of 683 ms from the first replay frame and the trained version at 655 ms. From the last frame to the final caption, the medians were 1,247 and 1,265 ms. Both versions reused a reading computed during the pause on all 16 trials. This measures the Live scheduler and visible captions. Camera tracking, Wi-Fi jitter and speech playback can add delay in actual use.

To reproduce the full-window comparison, install the native reader and trained decoder, then run the following from the project root. The fetch step uses Python, NumPy, PyArrow and requests. The benchmark starts a temporary local server, warms both modes, alternates their order across clips and disables cross-window feature reuse. It times each loopback request through delivery of the final caption. [Installation](../scripts/NATIVE_READER.md#trained-decoder-for-live)

```powershell
python scripts/fetch_lrs3_eval.py --offset 0 --count 24 --output .rentak/eval/accuracy-dev
python scripts/fetch_lrs3_eval.py --offset 48 --count 72 --output .rentak/eval/accuracy-test
node scripts/benchmark-attention-reader.mjs .rentak/eval/accuracy-dev/manifest.json --output .rentak/eval/accuracy-dev/proposal-final.json
node scripts/benchmark-attention-reader.mjs .rentak/eval/accuracy-test/manifest.json --output .rentak/eval/accuracy-test/proposal-final.json
node scripts/benchmark-attention-reader.mjs .rentak/eval/accuracy-test/manifest.json --laptop-20fps --output .rentak/eval/accuracy-test/proposal-laptop-20fps.json
```

## Earlier CTC reader and review modes

Rentak keeps a greedy transcript and searches for alternative token sequences from the same visual model output. The prefix search keeps eight candidates and expands eight symbols per frame, plus the final symbol of each prefix. Each surviving sequence and the greedy sequence then receive a full CTC alignment score. A text can appear in several tokenizations. Their probability masses are summed.

In the review modes used for the following measurements, the local Taskmaster conversation model can adjust the score of a visually plausible grammatical substitution by up to 0.65 natural-log units per word and 1.0 for the whole reading. The selector allows up to two aligned changes drawn from a small set of grammatical words. Near ties, additions, deletions, and changes outside that set require confirmation in those modes. The earlier Continuous speech decoder is evaluated separately below. Cal Hacks' Silent Voice combined visual, muscular and conversational evidence. Rentak's webcam decoder uses visual evidence and bounded local word counts. [Silent Voice team report](https://thaimtl.github.io/cal-hacks-13/) · [Taskmaster attribution](../public/conversation-model-notice.md)

## Paired real-video results

The two cohorts contain consecutive, disjoint rows from the model author's evaluation corpus. Each clip shows naturally spoken English. Only its pre-cropped grayscale video frames were loaded. Both decoders received the same cached runtime output for each clip. The protection rules and numerical thresholds were set before the first scoring run. The private presentation policy was added after evaluating the first cohort and then applied to the second without retuning. Performance for silently articulated words, intended users, and live webcam alignment requires separate measurement. [Pinned visual model and input specification](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/tree/9359b251b8d9b8e2d63bada99013bb92eee3b087) · [Pinned evaluation data](https://huggingface.co/datasets/mattymchen/lrs3-test/tree/9c28ed4b7c87b720f030b5996ef6e7789d7f4a8a)

| Source rows | Clips | Reference words | Greedy WER | WER of private caption | Changed private captions | Passed decoder release gate | WER on passing clips |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0–23 | 24 | 164 | 63/164 (38.41%) | 61/164 (37.20%) | 6 | 11/24 | 13/67 (19.40%) |
| 24–47 | 24 | 194 | 77/194 (39.69%) | 77/194 (39.69%) | 2 | 8/24 | 16/52 (30.77%) |
| Combined | 48 | 358 | 140/358 (39.11%) | 138/358 (38.55%) | 8 | 19/48 | 29/119 (24.37%) |

Three private changes reduced word errors, one increased them, and four had equal edit distance. Every changed caption in these cohorts required confirmation. The automatic grammar selector made zero replacements. Both the baseline and new decoder produced the same readings on the 19 clips that passed the decoder's release gate. Actual Live playback can hold additional clips for reasons including weak emission scores, short mouth motion or tracking loss. Results use lowercase word edit distance, preserving digits and apostrophes. A reference-based best choice from the candidate lists would have scored 29.27% and 30.41% WER respectively. That diagnostic uses the answer to choose each candidate.

On the test computer, full-clip CPU inference took 365 ms median and 777 ms at the 95th percentile in the first cohort, and 355 ms median and 917 ms at the 95th percentile in the second. The measured JavaScript greedy-plus-n-best decoder took 4 ms median in the first run and 10 ms in the second. These timings exclude camera capture, phrase segmentation and audio playback.

A separate Chromium check loaded all 48 cached grids into the production decoder and passed each result to the Live final-caption handler. The camera source was replaced by this handoff and the enabled audio transport recorded queue requests. The room caption and audio queue retained their prior values for all 29 held items. All eight different private suggestions showed the greedy original as a selectable alternative. Confirming a choice updated the room caption and enqueued exactly the approved text in each case. The remaining 19 items passed the UI gate under the simulated capture-quality conditions.

## Follow-up context experiment

A follow-up private-ranking experiment used the same 48 clips to test a single grammatical insertion, deletion or substitution within 1.25 visual log units of the leading candidate. The policy scored context transitions on each side of the edit, capped the language bonus at 0.75 and required the winner to lead by 0.20. Of 22 eligible comparisons, two had retained corpus evidence on both readings and both received equal contextual scores. The experiment changed zero captions and left private WER at 138/358. It was excluded from the shipped decoder.

## Continuous speech candidate and decoder cost

Continuous speech selects among the eight-prefix visual beam’s nonempty readings. A close alternative can receive up to two log units of relative support from the existing Taskmaster word counts and a word insertion cost. The contextual score preserves the leading reading’s explicit negation and common number tokens. The original greedy text and review alternatives remain available for correction.

We chose the contextual adjustment on rows 0–23, then evaluated the fixed policy on the separate 24–47 split. The reference is the private caption from commit `d4c3e21`. Counts below apply to one full-clip decode on cached model output. Streaming windows, mouth tracking, and listener audio require their own measurements.

| Source rows | Reference words | Previous private caption | Continuous candidate | Clips with fewer / more errors |
| --- | ---: | ---: | ---: | ---: |
| Development, 0–23 | 164 | 61 errors (37.20%) | 59 errors (35.98%) | 2 / 0 |
| Held-out, 24–47 | 194 | 77 errors (39.69%) | 77 errors (39.69%) | 3 / 3 |

The decoder now skips low-scoring symbols when filling its shortlist, copies candidate paths only after beam pruning, and computes exact CTC alignment scores once per shared token prefix. All 48 clips produced identical visual hypothesis lists, including words, emission times and scores. A paired Node run loaded the score grids into memory, alternated old/new order by clip and pass, and measured five passes per clip after warmup. On the held-out set the median JavaScript decode fell from **19.89 to 14.91 ms** and the 95th percentile from **70.39 to 54.32 ms**. Development medians were 18.28 and 14.42 ms. These timings exclude model inference and playback.

The offline comparison below now reports `continuousErrors` and `continuousWerPct` alongside the original metrics.

### Private captions at conversation speed

On the development laptop (Core i7-13700H), we replayed two fixed sets of eight clips, rows 0–7 and 24–31, through the Live screen at 25 fps. The browser received actual aligned mouth images through a generated video track. Fixed landmarks passed these crops through the normal motion detector, scheduler, worker, decoder, and caption display. The clock started at the beginning of clip playback, after the reader was ready. This run excluded face detection, microphone, voice generation and network calls to a speech provider.

| Live configuration | Median time to first private words | Correct first word on initial display | Median time from last motion to first final caption |
| --- | ---: | ---: | ---: |
| Previous browser reader | 1.60 s | 9/16 | 1.91 s |
| Native reader, default preview | 0.79 s | 10/16 | 0.65 s |
| Native reader, immediate tentative preview | 0.60 s | 7/16 | 0.65 s |

These timings used the earlier 0.48–0.64 second end-of-phrase pause. Live now defaults to 0.75 seconds of visible mouth rest. Longer settings of 1.2, 1.5 and 3 seconds give speakers more time between words. **Finish phrase** skips the remaining wait.

The default preview displayed the correct opening word at some point on 11/16 clips. Immediate previews did so on 14/16, including guesses that changed. The first final caption may cover part of a long utterance. For a current Continuous speech preview, run `python scripts/bench_live_captions.py --clips 8` and repeat with `--manifest .rentak/eval/lrs3-confirm/manifest.json`. Choose `--release-mode predictive` for the current immediate preview. To reproduce the historical preview settings, use `--overlay` with that build’s public files and add `--immediate` for its tentative preview. The Live timing panel measures from detected mouth movement on an actual webcam.

### Sentence endings with the earlier 1.2-second default

We paired the 48 recorded mouth crops above and appended 2.6 seconds of rest after each clip. During the appended rest, the last mouth image stayed fixed while alternate frames shifted sideways by one pixel and brightened by two grayscale levels. At 25 fps the previous detector ended 31 of the 48 phrases during that rest. The updated detector ended all 48, with a median of 1.24 seconds from the end of the recorded footage to the phrase boundary. It produced no extra endings inside the unmodified clips. This measures the camera scheduler’s decision. Text recognition and voice playback take additional time.

Inserting another 0.8 seconds of stillness halfway through every clip kept 45 of 48 phrases together. Someone who pauses longer between words can choose the 1.5- or 3-second setting. The browser regression in `scripts/verify_phrase_boundaries.py` also exercises the same capture and transcript flow using labelled synthetic mouth frames, a brief loss of tracking and two successive sentences.

### Full-face replay and voice

In an earlier check, the installed Edge browser played four full-face recordings through the ordinary local file picker on the running server, including real face detection. That run used the default private preview, stable-word release and a muted installed Windows voice. First captions appeared 0.60–0.83 s after detected movement (median 0.65 s). All four finished transcripts contained errors. Zero of the four produced a playback-start event through 1.8 s after the session finished. File end explicitly seals the last phrase, so its finalization time cannot estimate the natural pause delay on a webcam. To reproduce the stable-word run on the historical build, pass `--full-face path/to/refs.json --url http://127.0.0.1:3000/live.html --browser msedge --device-speech --release-mode incremental` to the caption benchmark. The JSON maps browser-playable video filenames to their reference text. The original MPEG-4 Part 2 video was converted to muted VP8 WebM for playback. [Full-face source clips](https://github.com/filby89/spectre/tree/0b339a8486ab0869466d145628be03c56eb6c2b9/samples/LRS3)

We replayed the same four clips on the native CPU reader to compare automatic playback. The previous stable-word mode at `d4c3e21` produced 0/4 playback starts. With Continuous speech at `88f37e2`, the installed Windows voice started on 4/4 clips without phrase confirmation. From the first detected mouth movement, the four first playback starts were **2.00, 0.93, 1.57 and 0.85 seconds** (median **1.25 seconds**). On two clips the voice spoke the opening words and queued the remainder separately. The utterances that reached device playback covered the entire final transcript on all four clips. One final transcript matched its reference and three contained word errors.

Earlier Continuous speech runs varied. One recorded 4/4 starts with a 2.49-second median. Another recorded 2/4 in the observation window, including one failed capture and one final caption without an observed playback start. All comparisons use the same 1.8-second observation after capture ends. The final benchmark also waits for queued audio to finish before starting another clip. These are muted local playback events for naturally spoken footage replayed in real time. Silent articulation and remote listener timing require separate measurements. Run the full-face command above with `--release-mode continuous` for Continuous speech.

## Reproduce the offline decoder comparison

Use the repository's native reader setup to install the pinned model and ONNX Runtime. The extraction script also uses Python 3.11+, requests, NumPy and PyArrow. Run these commands from the repository root on Windows. Crops, grids, timings and per-clip error counts go in the ignored local `.rentak/eval` folder.

```powershell
python scripts/fetch_lrs3_eval.py --count 24 --output .rentak/eval/lrs3
python scripts/fetch_lrs3_eval.py --count 24 --offset 24 --output .rentak/eval/lrs3-confirm
.rentak/native/venv/Scripts/python.exe scripts/cache_visual_scores.py --clips .rentak/eval/lrs3
.rentak/native/venv/Scripts/python.exe scripts/cache_visual_scores.py --clips .rentak/eval/lrs3-confirm
node scripts/score_visual_decoder.mjs .rentak/eval/lrs3
node scripts/score_visual_decoder.mjs .rentak/eval/lrs3-confirm
python scripts/verify_visual_review.py --origin http://127.0.0.1:3000
```

The browser check in the last command exercises the current Predictive speech policy with a simulated voice. It checks automatic playback of completed captions, then opens the transcript editor to verify caption-only and spoken corrections. The 29 readings held for confirmation above were measured with the earlier review policy.
