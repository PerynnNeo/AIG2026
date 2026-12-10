# Rentak setup and user guide

From the AIG2026 folder, run `npm start` with Node.js 22.13 or newer. Open http://127.0.0.1:3000 in desktop Chrome or Edge. Create a username and password on this computer or sign in to your existing account.

## Set up your reader

Set aside about five minutes. After allowing camera access, silently mouth the displayed words, finish the take, then confirm or retry it. You’ll do two rounds of two words and four everyday phrases, followed by two rounds of a paragraph with one sentence highlighted at a time. The reader saves each confirmed take as a numerical movement pattern with its words. It discards the camera frames and uses no microphone. Live compares future phrases with these examples. You can pause between readings, sign out and resume later.

Choose **Use typing instead** to start with a keyboard. To return to camera setup or clear your readings, open **My account** in Live. Confirmed onboarding readings stay with the account on this computer. Use the same browser profile and app address to retain browser-saved cues, remembered voice recordings and local preferences.

## Use a laptop webcam on your PC

On the laptop, open the Laptop-Webcam-Stream helper, choose **1** in **Start-Camera.cmd**, and keep it running on the same private network. On the PC, look at the **Camera** selector in Rentak. If it shows **Laptop webcam**, choose **Test camera** in Live to check the feed. Otherwise, expand **Connect laptop webcam**, paste the helper’s full link and select **Use laptop webcam**. The link also works during first-time camera setup. Rentak reuses the selected laptop feed for Live, rehearsal and word cues.

If the laptop helper restarts, replace the link in **Connect laptop webcam**. Close any other viewer before you start a Rentak session.

## Choose your voice

Both speech modes use your saved voice or **Captions only** when you choose **Start live session**. Changing the speech mode leaves that voice preference in place.

Open **Voice & call setup** on the Live screen. **Local personal voice** uses a permitted 5–10 second recording with the local Chatterbox model. **Installed device voice** uses a voice present on this computer. **ElevenLabs** uses your account credits and sends the selected recording on clone creation and released text on synthesis. Private continuation suggestions stay on the laptop.

For ElevenLabs, enter the API key in the AIG2026 project’s `.env` file as `ELEVENLABS_API_KEY` and choose **Check status**. Restart the server if replacing an existing key. An optional `ELEVENLABS_VOICE_ID` gives the first local account access to a voice the server owner already has. Otherwise choose **Create cloud voice** in setup using a permitted recording. A clean minute or more from one speaker is recommended for ElevenLabs instant cloning. If verification is required, complete it with the provider and check status again. **Delete cloud clone** deletes the clone created by your Rentak account. **Disconnect** switches away from cloud playback.

## Predictive speech and replay

The local English language model uses aggregate continuation counts from Google’s Taskmaster-1 spoken user turns. The model notice documents the source, licence, training split, measured coverage and limitations. [Conversation model and attribution](conversation-model-notice.md)

**Continuous speech** is the default. Choose **Start live session** once. As readings agree, Live shows a private draft and can begin voicing the opening words while you continue mouthing. When you finish, it speaks the remaining words automatically. If the final reading changes words the listener has already heard, the voice announces a correction.

Choose **Predictive speech** for an immediate, changeable private draft and possible next words. Strong visual and language evidence can release a connecting word one word ahead. For “Could you pass that to Mum?”, Live waits for visual evidence of the name. Uncertain final readings stay on your screen for review. To rehearse either mode, open **Replay and measure a turn** and choose a muted local video. Use the observer timer from the prompt until the listener confirms the intended meaning.

**Reading a timing export.** In the exported JSON, match a reading to its speech using `phraseId` and `revision`. Each queued `jobId` has a numeric `playbackAttempt` so a manual replay can be measured separately. Filter the events to `type: "timing"` to see queue entry, synthesis request, audio readiness, playback start and end, cancellations and failures. Generated audio includes the local model or cloud round trip and decoding. A cache hit records when audio became available for reuse. If private preparation supplies the released word, its synthesis timestamps can precede queue entry. The installed device voice reports its request and the browser’s speech start and end events. Its internal synthesis timing is unavailable.

The file uses milliseconds on the private control tab’s performance clock. `elapsedMs` is relative to `traceStartMs`. Capture positions are relative to the reader’s capture clock. When available, `inputEndedAtMs` gives the corresponding input endpoint for a job on the controller clock. With the Audience route, `playback-start` timestamps the shared tab starting its audio source. `receivedAtMs` records when the control tab received that acknowledgment. Where the browser supplies an audio output timestamp, `estimatedOutputAtMs` estimates presentation on the same device. Measure the delay to the other caller with a recording that captures both ends, or use the observer timer through the listener’s repeat-back.

## Use Live session on a call or during a presentation

**CPU inference.** The bundled local server enables cross-origin isolation for the private control tab, Audience tab and workers. The webcam reader configures up to four WASM threads, using at most half the reported logical cores on systems with two or more. A plain static host or unsupported browser uses one thread. If threaded worker initialization is blocked, the reader retries with one thread. The thread count describes runtime configuration. Measure capture and playback latency on the device being used. [ONNX Runtime Web settings](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html)

The home page opens **Live conversation**. Choose **Start live session**, allow video from the webcam, and wait for **Watching** or **Reading live**. Keep your mouth visible while mouthing English. When you finish a sentence, rest your mouth for about **0.75 seconds**. Live finishes the sentence and keeps watching for the next one. If you pause between words, **End-of-phrase pause** also offers 1.2, 1.5 and 3 seconds. **Finish phrase** closes the current sentence immediately. Ending the session releases the camera and stops voice output.

Live starts with an available installed voice. Open **Voice & call setup** to select a different voice or **Captions only**. For a local personal voice, choose a permitted 5–10 second recording. A previous voice note can supply the reference for someone who can no longer record it. Select **Remember this recording on this device** only on a personal browser. The next phrase can be prepared during playback. Recently repeated phrases can reuse generated audio for the same voice. **Stop voice** mutes playback while captions continue.

For an in-person talk, choose the room speakers and open **Room captions**. For a browser call, choose **Open call tab**, click **Enable audio** in that tab and share it with tab audio enabled in Google Meet or another supported browser meeting. Choose a local-generated or ElevenLabs voice for this route. Keep the private camera tab visible beside the meeting when your browser suspends background capture. Only released captions and audio should be shared. A test tone checks local dispatch. Have a listener verify reception on a second device.

Choose **Fix one word** to correct a misreading or **Correct or teach** to edit the entire phrase while capture continues. Select **Teach this confirmed phrase** to pair the intended words with a compact description of your mouth movement. Two distinct matching takes of the same phrase can support a later personal reading, including when the general reader finds no words. With personalization enabled, Continuous speech can voice that match automatically. Saving a new example still requires your choice. **Manage examples** supports removing individual examples and resetting the local model. The base neural sentence reader stays fixed.

The live dashboard shows camera frame rate, usable face-tracking coverage, mouth motion, capture-end to committed caption, and capture-end to start of local voice playback. Per-word timings and emission scores appear in **Recognition evidence**. A numeric test of the general reader can be run without activating the camera in **Rehearsal**. To evaluate human performance, use genuinely silent takes on new sentences with several speakers. Log corrections, missed captures, words held for review, and median and 95th-percentile latency on the actual presentation laptop. Keep the reference sentences out of the reader.

## Rehearse a single sentence

1. Open **Rehearsal** and click **Prepare sentence reader** on a network that can reach jsDelivr, Google model storage and Hugging Face downloads. The visual-only English Auto-AVSR reader is about 203 MB, plus the tracker and runtimes. Model weights download from the publishers. Internet access is needed on the first visit and if cached assets expire.
2. Choose **Start camera** and **Record a sentence**. Wait for the recording indicator, face the camera with your mouth visible, silently mouth one English sentence and choose **Stop & transcribe**. Capture stops automatically at 12 seconds. Alternatively, **Choose video** opens a short local MP4 or WebM, played silently. This mode does not need cue enrollment.
3. Inspect **Reader's original**, edit **Your message** and check the five mouth crops, actual frame rate, face tracking coverage, inference time and CTC word emissions. The percentages beside words are means of peak subword scores. **Score this take** calculates word error rate from the original prediction and the intended sentence you supply after recognition. It ignores case and terminal punctuation.
4. For a personal voice, select the permission checkbox and choose a local recording of yourself or someone who agreed. Use 5–10 seconds of clear English speech from one person, for example an earlier voice note. Click **Speak in my voice**. The first Chatterbox download is about 1.5 GB and can take several minutes. A compatible GPU accelerates voice generation. The audio player lets you replay and save the generated WAV. **Use device voice** explicitly selects an installed system voice. It works without a reference where supported.
5. Run the rehearsal on the laptop used for the presentation. Warm both models, then test fresh sentences mouthed in silence by several consenting people. Record original word errors, failed captures, correction time and time from the end of the sentence to playback. Keep individual recordings and identity details private unless participants have agreed to their use.

The local personal voice and lip reader process video, text and audio on the device. Selecting ElevenLabs sends the text chosen for playback to its service. Removing the voice clears the selected audio and its cached speaker conditioning. Refreshing closes the personal sentence session. The browser may cache public model assets. Research use of the lip-reading checkpoint is subject to its original non-commercial terms. Commercial use requires appropriate rights or a separately licensed reader.

Model and method references

- [Visual-only sentence model, input specification, evaluation and licence](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx).
- [Auto-AVSR preprocessing and original authors](https://github.com/mpc001/auto_avsr).
- [Resemble AI's browser voice-cloning implementation](https://github.com/resemble-ai/transformersjs-chatterbox-demo) and [Chatterbox ONNX weights](https://huggingface.co/onnx-community/chatterbox-ONNX).

## Try a real silent cue

1. Open **Teach cues**. Choose **Face landmarks** or **Guided mouth crop**, then **Start camera**. Only video permission is requested. In crop mode, fit the box tightly around the mouth by tapping the preview or using the position and size sliders.
2. Enrol three usable silent takes of at least two different words. Repetition is a minimum for running the baseline. Use more examples from different sessions during development. Hold still first, mouth the word when prompted, then relax. Sticky notes or an unrelated moving object in the manual crop can affect recognition.
3. Open **Recognize**, select **My camera**, and capture one cue. Inspect the time curves, closest words, absolute distance limit and runner-up margin. Review a matched cue or pick a candidate after an ambiguous result. The separate message review offers text editing, large display and speech. Speech requires an explicit user action.
4. Open **Blind test** for a randomized, held-out run. Targets never enter prediction. Results include untrained words, still trials, a confusion matrix, denominators and processing time. Download the CSV or copy it from the screen. Two takes per known word are an in-app smoke test. The **How it works** page describes a larger multi-session evaluation.
5. A personal browser profile stores only numerical reference traces and test logs. Use **Teach cues → Clear device data** before changing participant on a shared browser, after exporting any permitted test results. Phrasebook data can be managed separately. The old loan-handset flow only opens its own temporary phrasebook.

## Code map

- `camera.js` requests video and measures a time series. The mesh projects four features into eye-aligned axes and eye-span units. The independent crop mode uses luminance quantiles and weighted moments of the dark region. Both reject some unusable inputs. The crop does not identify a face.
- `engine.js` contains time normalization, neutral subtraction, quality checks, constrained dynamic time warping and per-cue thresholds. Distances are model units. The relative gap is (second distance minus first distance) divided by the second. Fixed initial thresholds need tuning on a development set separate from the final test.
- `lab.js` handles local enrollment, consent, freezing test references, scoring, export and navigation.
- `screens.js` draws trace overlays and displays the four raw features and decision evidence.
- `examples.js` produces synthetic inputs for inspecting the algorithm without a camera. Example distances and decisions never count towards human accuracy.
- `communication.html` is the personal phrasebook, message review and partner display. `index.html` includes the research notes and next-stage plan.

Sentence studio uses MediaPipe's short-range face detector, a mean-face alignment template, a quantized Auto-AVSR encoder with a CTC head, and Resemble AI's reference-conditioned English Chatterbox. The separate word-cue tool uses Google MediaPipe Tasks Vision 0.10.20 and Face Landmarker asset revision 1, or its guided crop. The wearable remains a future input.


## Wearable cue study

Open Wearable study from the Live footer to enrol and compare labelled four-channel CSV recordings in memory. Keep enrolment and testing sessions distinct. Record negatives and refits and export the trial counts before leaving. This software works with acquisition exports; a physical sensor fitting and real-speaker study are separate steps.

## Shared device handover

Clinic setup includes a temporary loan phrasebook. For a full loan use a dedicated browser profile. Choose **Clear a full Rentak profile for handover** only when the borrower is ready to remove their stored examples, phrases and managed voices. Keep the local server reachable while clearing a cloud clone. Downloaded WAV or CSV files are managed separately.
