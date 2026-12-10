# Rentak · Three-person work plan

Each person can start from the current `main` in their own branch and open a draft PR independently. The shared outcome is a listener hearing the words the speaker intended, including after a pause or a correction.

## A · Onboarding and personal recognition

**Deliverable.** Let someone teach Rentak a phrase they choose and find out whether it recognizes their next attempt. Keep the remaining guided readings available later.

- **Start here.** Use the existing capture and personal matcher to compare two confirmed takes with a third, fresh take. Pass only the movement signature into the matcher. Keep the intended answer for scoring after it responds. Try an unrelated movement as well.
- **Then connect the account.** Store the chosen phrase and its two confirmed examples under the signed-in account. The existing server derives labels from fixed prompt IDs, so this needs a server change as well as a form field. Preserve existing accounts’ progress, sign-out/resume, deletion and typing access. Let the user retry after a miss.
- **Own** `public/onboarding*`, `server/accounts.mjs`, and their tests. The [existing matcher](../public/live-learning.js) accepts the stored examples through `setCalibration(samples)` and a fresh movement through `suggest(signature)`. Keep the `{id, text, signature}` shape Live already reads. Start with `python scripts/verify-onboarding.py`.
- **Ready for review when** a fresh attempt can produce a match or “no match,” a different account cannot see the phrase, and the test attempt stays out of the training examples. Show one real-camera attempt alongside the automated result.

## B · Live recognition and one-word repair

**Deliverable.** Speak continuously from the first Start click, recover familiar phrases when the general reader goes blank, and let a speaker repair one word after the listener hears it.

- **Check hands-free release.** Use the existing account examples in `scripts/verify-account-learning.py` to test a familiar movement with a blank general reading. With personalization on, a supported personal match should play automatically. Include stillness and unrelated movements in the test.
- **Check a correction.** For “Could you pass that to Mum?”, listen to the agreed opening while continuing to mouth the sentence. A name needs visual evidence. An optional inline repair can replace a word by typing or re-mouthing it. Keep the repair draft private while editing and play the correction once.
- **Own** `public/live-vision.js`, `public/live.js`, `public/live.html`, `public/live.css` and the Live recognition tests. B and C share the [output queue](../public/live-output.js) contract. B supplies the phrase ID and revision and cancels stale jobs by ID. C handles playback and cancellation.
- **Ready for review when** the saved-phrase fixture speaks hands-free on a blank reading, an unrelated movement with no visual words produces no public audio, one disputed word can be corrected, and “hello my … name is” across a short pause still produces one history entry. Run `python scripts/verify-voice-start.py`, `python scripts/verify-account-learning.py` and `python scripts/verify-manual.py`.

## C · Cloned voice playback and listener timing

**Deliverable.** Start playing an approved message while the remaining ElevenLabs audio is arriving, and measure what the listener actually hears.

- **Start here.** Send a typed, approved phrase to the current audio route. Use a mock provider that sends playable audio in two delayed parts. Establish the current time to first sound, then implement streaming. This can be developed without a camera, A’s data, B’s changes or paid calls.
- **Then test both outputs.** Check room speakers and the call tab. Cancelling a message must drop its unplayed audio. The [Rehearsal screen](../public/sentence.js) uses `requestCloudAudio()` for complete audio and WAV export. Preserve that API when adding streaming to Live.
- **Own** `server/elevenlabs.mjs`, `public/cloud-audio.js`, `public/live-output.js`, the Audience transport and the voice tests. Use the existing timing events and listener-trial export in `public/live-replay.js`.
- **Ready for review when** the first sound begins before the last chunk arrives, queued speech cancels cleanly, and the call tab receives the wording once. Start with `node --test test/voice-server.test.mjs test/live-voice.test.mjs` and `python scripts/verify-flows.py`. Report first sound at the receiving device separately from local playback start.

## Async handoff and shared demo

Suggested branches are `codex/personal-setup`, `codex/live-repair` and `codex/streamed-voice`. Put a short update in each PR whenever someone else can try something. Include **what works**, **how to reproduce it**, and **the exact decision or file you need from another owner**, if any. If a change touches another person’s files, agree on the narrow interface in the PR before editing both sides.

Merge independently verified changes as they become ready. Use the combined build for one shared check.

1. **A is the speaker.** Teach a personal phrase, then use it again in Live. Also mouth a new sentence that was never enrolled. Keep the intended wording hidden from the reader and listener.
2. **B observes the interaction.** Include a pause and a disputed name. Note any wrong guess, correction, accidental split or turn that produces no output.
3. **C is the remote listener.** Repeat back what arrived on the call before seeing the intended message. Record whether it was understood and how long it took. Repeat with a comparable typed reply as a baseline, then rotate roles.

Keep aborted or unheard turns in the results. The team demo checks the integration. Claims about usability for people who have lost their voice need trials with those users.
