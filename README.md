# Rentak

We’re building Rentak, a webcam app that turns silently mouthed words into speech so people who’ve lost their natural voice can speak for themselves, whether they’re on a call or around the dinner table.

This desktop-browser prototype reads English and offers editable captions, a personal voice and a private call controller. It builds on the team’s wireframe, local kit and implementation brief. [Original wireframe](https://silent-speech-aig-wireframe-pn.denseaster32.chatgpt.site/) · [Technical implementation brief](https://chatgpt.com/space/page_e03626ccb9dc819186e51dfa6c4c618d)

## Run the app

Use Node.js 22.13 or newer, then run the following from this directory. The server uses Node built-ins, including SQLite, and needs no npm dependencies.

```powershell
npm start
```

Open [Rentak](http://127.0.0.1:3000/) to sign up, log in or continue as a guest. Guest progress is available until sign-out or session expiry. Returning users can sign in and resume setup or open the app. Use the same browser profile and app address to keep browser-saved phrases, local voice recordings and settings for that account.

### Use a laptop webcam from your desktop PC

1. Connect both computers to the same private network. On the laptop, open **Laptop-Webcam-Stream → Start-Camera.cmd**, choose **1** and leave the helper running. It prints a private HTTP link ending in `/stream.mjpg`.
2. Run Rentak on the PC. During camera setup or under **Live → Camera & signal**, expand **Connect laptop webcam**, paste that link and select **Use laptop webcam**. Rentak remembers the link for your account in this browser. You can also set `RENTAK_LAPTOP_CAMERA_URL` in the PC’s ignored `.env` file before starting Rentak to make it the first account’s default camera.
3. In Live, select **Test camera** to verify the picture and release the connection. Allow up to a minute for the laptop’s webcam to start. **Start live session** opens the feed again for lip reading. The laptop helper allows one viewer, so close any separate preview first.

The laptop sends video over the local network to the PC for recognition. The microphone stays off. Restarting the laptop helper generates a fresh link. Paste the new link under **Connect laptop webcam**.

If the picture stutters, **Test camera** samples the laptop feed for three seconds and reports how many frames per second reach the browser and how many it shows. If both rates are low, check the laptop-to-PC connection first. If the preview rate is much lower than the received rate, the browser is falling behind. During a session, **Reader timing → Camera rate** shows the rate reaching the lip reader. It needs at least 15 fps in a reading window.

### First-time reading setup

Guided practice for a new account includes 55 readings. Silently mouth 12 words and 10 everyday phrases twice, then mouth each sentence of a three-sentence paragraph twice. Finish by mouthing the numbers one through five once each. The full paragraph stays visible while Rentak highlights the sentence to mouth. Start and finish each take at your own pace. Confirm the wording to save it, or retake it. Sign out between takes and your next sign-in resumes at the first unfinished prompt. **Use typing instead** opens a private typed reply without requesting the camera. **My account** in Live lets you return to readings later.

The camera supplies video only. Rentak saves a numerical mouth-movement signature and its prompt in the account database on this computer. Camera frames are discarded. Live uses these confirmed examples to recognize personal phrases. Two distinct, similar takes of the same phrase must support a suggestion. The base English lip-reading network stays fixed. **My account** lets you clear onboarding readings and start over. Choose **Teach your own phrase** to save two examples and test a fresh take. After practice, continue to voice setup or skip straight to Live.

Choose **Start live session**, allow camera access, and mouth a sentence in English. **Continuous speech** is the default. Live speaks words as repeated camera readings agree and finishes each phrase automatically. It uses an available installed voice on first use. Choose a personal voice or **Captions only** in **Voice & call setup**. **Fix one word** lets you repair a misreading after it is shared. For a keyboard turn, open **Type a reply**, enter the words and choose **Show caption** or **Speak**.

An installed native reader uses the model already on the computer. The browser fallback downloads about 203 MB on first use. Both paths load the face tracker. **Predictive speech** shows tentative words immediately. Possible next words stay private until repeated mouth readings and the language model support an early word. When you finish a phrase, Live shares its caption and speaks it automatically in your selected voice. **Captions only** keeps it silent.

If the browser reports “Timeout starting video source”, use **Live → Camera & signal → Camera → Test camera**. Choose the visible-light camera, such as **Integrated Camera** on laptops that also list an infrared camera. A successful check shows the camera name and dimensions, then releases the camera. The check works before downloading a model. If the camera is busy, turn off video in the other app and retry. If it still fails, open Windows Camera, check for a live picture, and close Camera before retrying Rentak.

## Slow captions or a misread greeting

Rest your mouth in view of the camera for about **0.75 seconds** to finish a sentence, then mouth the next one. The status shows **Mouth resting** during the pause and the caption shows **Sentence finished** when Continuous speech finishes the reading. If you pause longer between words, set **End-of-phrase pause** to **1.2**, **1.5** or **3 seconds**. **Finish phrase** ends the current phrase immediately.

The local server automatically uses the native reader when installed. With the trained attention decoder installed, **Continuous speech** uses the whole phrase to reconsider uncertain words when you pause. The first words still appear through the fast preview. Look for **Attention decoder available** under **Camera & signal → Reader timing** after preparing the reader. [Native reader setup](scripts/NATIVE_READER.md#trained-decoder-for-live) · [Accuracy and timing measurements](docs/visual-decoder-evaluation.md#trained-decoder-for-completed-live-phrases)

Open **Camera & signal → Reader timing → Prepare reader without camera** to warm the reader. **First private caption** measures from detected mouth movement to the first words on your screen. **Phrase-end delay** measures from the last movement to the completed reading. The timing panel also shows the runtime, inference and queue time. Continuous speech shows private drafts when repeated readings agree or the visual alternatives strongly support the words. Predictive speech shows the first tentative reading on your screen and can suggest a possible next word. Only released words reach room captions and audio.

Live samples the mouth from the original video resolution. The model can still confuse visually similar sounds. If the final reading changes words that have already played, Live voices a correction. You can also choose **Fix one word** to repair a misreading or **Correct or teach** to edit the full phrase.

## Enable ElevenLabs

1. Copy `.env.example` to `.env` if you do not have one. Set `ELEVENLABS_API_KEY` to your ElevenLabs key. Only the local Node server reads it. The file and `.rentak/` are ignored by Git and kept outside the static directory.
2. For cloning and playback, edit the key in ElevenLabs and select **Voices → Write** and **Text to Speech → Access**. Rentak creates the clone, checks its verification status and generates a spoken preview. Instant Voice Cloning also needs an eligible workspace plan. If you already have an authorized voice, you can set its ID in `ELEVENLABS_VOICE_ID`. [ElevenLabs plan requirements](https://elevenlabs.io/docs/overview/administration/billing)
3. After onboarding, choose **Continue to voice setup**. You can also open the [Voice setup page](http://127.0.0.1:3000/voice-setup.html) from **Live → Voice & call setup**. Choose **Check status** after saving your first key. Restart the server to change an already configured key or voice ID.
4. Choose a permitted recording and name, give permission to upload it, then choose **Create voice and generate preview**. ElevenLabs recommends at least a minute of clean single-speaker audio for instant cloning. Complete provider verification if requested, then check status and generate the preview. [ElevenLabs recording guide](https://elevenlabs.io/docs/eleven-creative/voices/voice-cloning/instant-voice-cloning)
5. Play the preview and choose **Confirm and continue** to select your clone, or choose **Skip for now** to keep your current voice choice. If you already selected a clone, **Continue with default voice** switches back to your device's built-in speech. Live preselects your confirmed clone. Choose **Enable voice** to have Live speak its released words. The cloud path sends the recording on clone creation and text on synthesis. Requests can consume account credits. Rentak processes camera video on the PC.

Rentak ties each new clone to the signed-in account. **Continue with default voice** changes the playback choice and keeps the clone available for later. **Delete voice to try another recording** removes the provider resource after confirmation. The first registered account on this computer can also manually select a voice configured by the server owner. Other accounts can create their own clones. Older anonymous browser examples and voice profiles stay separate from new accounts. A clone created before account setup can be managed in My Voices in ElevenLabs. The server binds to the loopback interface and stores account data under `.rentak/` on this laptop.

## Use without cloud credits

- **Local personal voice** uses a permitted 5–10 second recording, runs Chatterbox in a browser worker, and downloads approximately 1.5 GB on first use. An earlier voice note can supply the sample.
- **Installed device voice** uses a local system voice when the browser exposes one. Use local-generated or ElevenLabs audio for a shareable call tab.
- **Captions only**, **show silently** and **typing** work without either voice provider.

## Main workflows

| Screen | How to use it |
| --- | --- |
| Reading setup | Follow the guided prompts or teach a personal phrase, then test it with a fresh take. |
| Voice setup | Upload a permitted recording, listen to the generated preview and confirm the voice for Live. |
| Live | Use the video-only reader or type privately. Show a caption or speak it in the selected voice. The camera transcript supports correction and optional teaching. Only released wording reaches public displays. |
| Call output | Open the call tab, activate its audio, and share that tab with audio in the browser meeting. Check the actual result on a second device. Room projection and floating captions are also available where supported. |
| Replay and measurements | Replay a muted video through the recognizer at its recorded speed. For listener trials, start timing at the prompt and stop when the listener understands or the attempt ends. Record repairs and the outcome afterward. The export separates input methods and warm-up conditions, counts unsuccessful turns, and reports median and 95th-percentile time for understood turns. |
| Clinic and handover | Use a temporary starter phrasebook, or a dedicated browser profile for a full borrower session. The handover screen can clear personal data and the borrower’s Rentak-created cloud clone. |
| Wearable study | Enrol and compare four-channel EMG clips using recorded CSV takes, including held-out sessions and negative movements. This experiment takes acquisition exports and requires separate hardware validation. |

Predictive playback uses actual alternate visual readings and a small local next-word model. It can release one eligible word ahead, waits at ambiguous continuations and cancels obsolete audio. Its thresholds are initial research settings. Listener tests with unseen, genuinely silent replies are needed to establish conversational speed and accuracy. The visual model uses research/non-commercial weights. [Model card and licence](https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx)

## Test and develop

```powershell
npm test
```

Unit and local HTTP integration tests use generated fixtures and a mocked ElevenLabs service. Install Python Playwright (`python -m pip install playwright`) and Chromium (`python -m playwright install chromium`) to run the browser checks. The onboarding, Live flow, camera and reader checks launch their own temporary servers by default. For checks targeting an explicitly supplied local server, set `RENTAK_TEST_USERNAME` and `RENTAK_TEST_PASSWORD` to an existing test account that has completed setup.

- `python scripts/verify-onboarding.py` exercises the guided setup against a temporary account database. It covers camera errors, retakes, resuming, all 55 confirmations and the typing path with a controlled capture fixture.
- `python scripts/verify-account-learning.py` uses generated mouth movements to check that Live automatically shares a matching personal phrase as the finished caption. It also checks how switching accounts or removing a confirmed take changes the reading.

- `python scripts/verify-flows.py` checks private typing, released audio in a separate call tab, clone consent, preview confirmation, navigation from legacy links, observer CSV export, loan isolation and cross-tab handover.
- `python scripts/verify-manual.py` uses a simulated reader and voice to check automatic speech, corrections after playback and cancellation of queued speech.
- `python scripts/verify-voice-start.py` checks hands-free speech from Start, delayed voice availability, captions-only preferences and stopping a session using controlled browser fixtures.
- `python scripts/verify-camera.py` uses Chromium’s generated webcam to reproduce a driver timeout, verify recovery at native settings, and check that the camera shuts down after the test.
- `node scripts/verify-laptop-camera.mjs msedge` exercises laptop camera setup, changing video frames, reconnect, account isolation and returning to the PC camera. It uses a local test feed and requires Node Playwright and Edge.
- `python scripts/verify-reader.py` prepares the visual reader, replays a muted clip with no face and checks that the transcript stays empty. It also opens Chromium’s simulated webcam and verifies that ending the session releases its video track. Recognition accuracy needs separate testing with consented, genuinely silent recordings.
- `python scripts/score_early_speech.py annotations.csv` scores manually aligned word events from a shared recording of mouth movement and remote audio. It reports true forecasts, completions, wrong or missed words, insertions, timing uncertainty, precision and coverage per condition. The CSV uses anonymous IDs and an exact-match flag. Use `--help` for its columns, `--demo` for an in-memory synthetic example, and `python -B -m unittest discover -s test -p test_score_early_speech.py` for the scorer tests.

The server entry point is `server.mjs`. `server/elevenlabs.mjs` implements cloning, speech, verification status and deletion. The static app is under `public/`; `live-vision.js`, `live-ctc.js`, `live-prediction.js` and `live-predictive-playback.js` implement capture, decoding and release. `live-output.js` and `audience-link.js` manage voice playback and call delivery.
