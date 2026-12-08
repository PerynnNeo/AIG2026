# Visual decoder evaluation

Rentak keeps a greedy transcript and searches for alternative token sequences from the same visual model output. The prefix search keeps eight candidates and expands eight symbols per frame, plus the final symbol of each prefix. Each surviving sequence and the greedy sequence then receive a full CTC alignment score. A text can appear in several tokenizations. Their probability masses are summed.

The local Taskmaster conversation model can adjust the score of a visually plausible grammatical substitution by up to 0.65 natural-log units per word and 1.0 for the whole reading. The selector allows up to two aligned changes drawn from a small set of grammatical words. Near ties, additions, deletions, and changes outside that set require confirmation. A leading visual alternative can appear privately for review. The original words remain available. Cal Hacks' Silent Voice combined visual, muscular and conversational evidence. Rentak's webcam decoder uses visual evidence and bounded local word counts. [Silent Voice team report](https://thaimtl.github.io/cal-hacks-13/) · [Taskmaster attribution](../public/conversation-model-notice.md)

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

## Reproduce

### Private captions at conversation speed

On the development laptop (Core i7-13700H), we replayed two fixed sets of eight clips, rows 0–7 and 24–31, through the Live screen at 25 fps. The browser received actual aligned mouth images through a generated video track. Fixed landmarks passed these crops through the normal motion detector, scheduler, worker, decoder, and caption display. The clock started at the beginning of clip playback, after the reader was ready. This run excluded face detection, microphone, voice generation and network calls to a speech provider.

| Live configuration | Median time to first private words | Correct first word on initial display | Median time from last motion to first final caption |
| --- | ---: | ---: | ---: |
| Previous browser reader | 1.60 s | 9/16 | 1.91 s |
| Native reader, default preview | 0.79 s | 10/16 | 0.65 s |
| Native reader, immediate tentative preview | 0.60 s | 7/16 | 0.65 s |

These timings used the earlier 0.48–0.64 second end-of-phrase pause. Live now waits for 1.5 seconds of quiet by default so short pauses between words stay inside a single transcript entry. The first private caption still uses the rolling preview. The 3-second setting gives speakers more time to continue, and **Finish phrase** skips the remaining wait.

The default preview displayed the correct opening word at some point on 11/16 clips. Immediate previews did so on 14/16, including guesses that changed. The first final caption may cover part of a long utterance. For the default preview, run `python scripts/bench_live_captions.py --clips 8` and repeat with `--manifest .rentak/eval/lrs3-confirm/manifest.json`. Add `--immediate` for the tentative preview or `--overlay` with the previous Live source files for a baseline. The Live timing panel measures from detected mouth movement on an actual webcam.

### Full-face replay and voice

In a separate check, the installed Edge browser played four full-face recordings through the ordinary local file picker on the running server, including real face detection. The final run used the default private preview, stable-word release and a muted installed Windows voice. First captions appeared 0.60–0.83 s after detected movement (median 0.65 s). All four finished transcripts contained errors. Zero of the four produced a playback-start event through 1.8 s after the session finished. File end explicitly seals the last phrase, so its finalization time cannot estimate the natural pause delay on a webcam. To run this check, pass `--full-face path/to/refs.json --url http://127.0.0.1:3000/live.html --browser msedge --device-speech` to the caption benchmark. The JSON maps browser-playable video filenames to their reference text. The original MPEG-4 Part 2 video was converted to muted VP8 WebM for playback. [Full-face source clips](https://github.com/filby89/spectre/tree/0b339a8486ab0869466d145628be03c56eb6c2b9/samples/LRS3)

### Offline decoder comparison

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
