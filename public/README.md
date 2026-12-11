# Rentak setup and user guide

From the AIG2026 folder, run `npm start` with Node.js 22.13 or newer. Open http://127.0.0.1:3000 in desktop Chrome or Edge. Sign up, log in, or choose **Continue as guest** for a temporary session.

## Set up your reader

After allowing camera access, silently mouth the displayed words, finish the take, then confirm or retry it. On a new account, you’ll do two rounds of 12 words and 10 everyday phrases, followed by two rounds of a three-sentence paragraph with one sentence highlighted at a time. Finish by mouthing the numbers one through five once each. The reader saves each confirmed take as a numerical movement pattern with its words. It discards the camera frames and uses no microphone. Live compares future phrases with these examples. You can pause between readings, sign out and resume later.

Choose **Teach your own phrase** to save two examples and try a fresh take, or **Use typing instead** to start with a keyboard. After practice you can continue to voice setup or open Live. To return to camera setup or clear your readings, open **My account** in Live. Confirmed onboarding readings stay with the account on this computer. Use the same browser profile and app address to retain remembered voice recordings and local preferences.

## Use a laptop webcam on your PC

On the laptop, open the Laptop-Webcam-Stream helper, choose **1** in **Start-Camera.cmd**, and keep it running on the same private network. On the PC, look at the **Camera** selector in Rentak. If it shows **Laptop webcam**, choose **Test camera** in Live to check the feed. Otherwise, expand **Connect laptop webcam**, paste the helper’s full link and select **Use laptop webcam**. The link also works during first-time camera setup. Live and camera practice use the same saved feed.

If the laptop helper restarts, replace the link in **Connect laptop webcam**. Close any other viewer before you start a Rentak session.

## Choose your voice

Both speech modes use your saved voice or **Captions only** when you choose **Start live session**. Changing the speech mode leaves that voice preference in place.

Open **Voice & call setup** on the Live screen. **Local personal voice** uses a permitted 5–10 second recording with the local Chatterbox model. **Installed device voice** uses a voice present on this computer. **ElevenLabs** uses your account credits and sends the selected recording on clone creation and released text on synthesis. Private continuation suggestions stay on the laptop.

For ElevenLabs, set `ELEVENLABS_API_KEY` in the project’s `.env` file. Restart the server if replacing an existing key. Open [Voice setup](voice-setup.html) after onboarding or from Live. Upload a permitted recording, create a clone, and play the sample before confirming. A clean minute or more from one speaker is recommended. If verification is required, complete it with the provider, check status, and generate the preview. **Continue with default voice** selects your device’s built-in speech. The voice you confirm is preselected in Live when you enable speech. An optional `ELEVENLABS_VOICE_ID` gives the first local account access to a voice the server owner already has.

## Predictive speech and replay

The local English language model uses aggregate continuation counts from Google’s Taskmaster-1 spoken user turns. The model notice documents the source, licence, training split, measured coverage and limitations. [Conversation model and attribution](conversation-model-notice.md)

**Continuous speech** is the default. Choose **Start live session** once. As readings agree, Live shows a private draft and can begin voicing the opening words while you continue mouthing. When you finish, it speaks the remaining words automatically. If the final reading changes words the listener has already heard, the voice announces a correction.

Choose **Predictive speech** to see a private draft and possible next words as you mouth a phrase. A connecting word can play early when repeated mouth readings and the language model agree. For “Could you pass that to Mum?”, Live waits for visual evidence of the name. When you finish, Live shares the caption and your selected voice speaks the remaining words automatically. If the final reading changes words the listener has heard, the voice announces a correction. You can also edit the shared caption with **Fix one word** or **Correct or teach**.

To rehearse either mode, open **Replay and measure a turn** and choose a muted local video. Use the observer timer from the prompt until the listener confirms the intended meaning.

**Reading a timing export.** In the exported JSON, match a reading to its speech using `phraseId` and `revision`. Each queued `jobId` has a numeric `playbackAttempt` so a manual replay can be measured separately. Filter the events to `type: "timing"` to see queue entry, synthesis request, audio readiness, playback start and end, cancellations and failures. Generated audio includes the local model or cloud round trip and decoding. A cache hit records when audio became available for reuse. If private preparation supplies the released word, its synthesis timestamps can precede queue entry. The installed device voice reports its request and the browser’s speech start and end events. Its internal synthesis timing is unavailable.

The file uses milliseconds on the private control tab’s performance clock. `elapsedMs` is relative to `traceStartMs`. Capture positions are relative to the reader’s capture clock. When available, `inputEndedAtMs` gives the corresponding input endpoint for a job on the controller clock. With the Audience route, `playback-start` timestamps the shared tab starting its audio source. `receivedAtMs` records when the control tab received that acknowledgment. Where the browser supplies an audio output timestamp, `estimatedOutputAtMs` estimates presentation on the same device. Measure the delay to the other caller with a recording that captures both ends, or use the observer timer through the listener’s repeat-back.

## Use Live session on a call or during a presentation

**CPU inference.** The bundled local server enables cross-origin isolation for the private control tab, Audience tab and workers. The webcam reader configures up to four WASM threads, using at most half the reported logical cores on systems with two or more. A plain static host or unsupported browser uses one thread. If threaded worker initialization is blocked, the reader retries with one thread. The thread count describes runtime configuration. Measure capture and playback latency on the device being used. [ONNX Runtime Web settings](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html)

The home page opens **Live conversation**. Choose **Start live session**, allow video from the webcam, and wait for **Watching** or **Reading live**. Keep your mouth visible while mouthing English. When you finish a sentence, rest your mouth for about **0.75 seconds**. Live finishes the sentence and keeps watching for the next one. If you pause between words, **End-of-phrase pause** also offers 1.2, 1.5 and 3 seconds. **Finish phrase** closes the current sentence immediately. Ending the session releases the camera and stops voice output.

Live starts with an available installed voice. Open **Voice & call setup** to select a different voice or **Captions only**. For a local personal voice, choose a permitted 5–10 second recording. A previous voice note can supply the reference for someone who can no longer record it. Select **Remember this recording on this device** only on a personal browser. The next phrase can be prepared during playback. Recently repeated phrases can reuse generated audio for the same voice. **Stop voice** mutes playback while captions continue.

For an in-person talk, choose the room speakers and open **Room captions**. For a browser call, choose **Open call tab**, click **Enable audio** in that tab and share it with tab audio enabled in Google Meet or another supported browser meeting. Choose a local-generated or ElevenLabs voice for this route. Keep the private camera tab visible beside the meeting when your browser suspends background capture. Only released captions and audio should be shared. A test tone checks local dispatch. Have a listener verify reception on a second device.

Choose **Fix one word** to correct a misreading or **Correct or teach** to edit the entire phrase while capture continues. Select **Teach this confirmed phrase** to pair the intended words with a compact description of your mouth movement. Two distinct matching takes of the same phrase can support a later personal reading, including when the general reader finds no words. With personalization enabled, Continuous speech can voice that match automatically. Saving a new example still requires your choice. **Manage examples** supports removing individual examples and resetting the local model. The base neural sentence reader stays fixed.

The live dashboard shows camera frame rate, usable face-tracking coverage, mouth motion, capture-end to committed caption, and capture-end to start of local voice playback. Per-word timings and emission scores appear in **Recognition evidence**. Under **Replay and measure a turn**, you can run a muted clip through the Live reader without opening your camera. To evaluate human performance, use genuinely silent takes on new sentences with several speakers. Log corrections, missed captures, incorrect early words, and median and 95th-percentile latency on the actual presentation laptop. Keep the reference sentences out of the reader.

## Models and processing

The local personal voice and lip reader process video, text and audio on the PC. Selecting ElevenLabs sends the approved recording for cloning and the selected text for speech. The browser may cache public model assets. Research use of the lip-reading checkpoint is subject to its original non-commercial terms. Commercial use requires appropriate rights or a separately licensed reader.

Model and method references

- [Visual-only sentence model, input specification, evaluation and licence](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx).
- [Auto-AVSR preprocessing and original authors](https://github.com/mpc001/auto_avsr).
- [Resemble AI's browser voice-cloning implementation](https://github.com/resemble-ai/transformersjs-chatterbox-demo) and [Chatterbox ONNX weights](https://huggingface.co/onnx-community/chatterbox-ONNX).

## Wearable cue study

Open Wearable study from the Live footer to enrol and compare labelled four-channel CSV recordings in memory. Keep enrolment and testing sessions distinct. Record negatives and refits and export the trial counts before leaving. This software works with acquisition exports; a physical sensor fitting and real-speaker study are separate steps.

## Shared device handover

Clinic setup includes a temporary loan phrasebook. For a full loan use a dedicated browser profile. Choose **Clear a full Rentak profile for handover** only when the borrower is ready to remove their stored examples, phrases and managed voices. Keep the local server reachable while clearing a cloud clone. Downloaded WAV or CSV files are managed separately.
