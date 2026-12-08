# Rentak’s English conversation model

Rentak’s local continuation model uses the spoken user side of **Taskmaster-1**, a 2019 English dialogue collection from Google LLC. The collection covers ordering coffee, pizza and cinema tickets, booking a restaurant, arranging a ride and making car-repair appointments. It represents people completing tasks with a service. Coverage of dinner conversation, Singapore English, code-switching and the intended speakers’ own word choices still needs measurement. [Taskmaster-1 dataset and collection methods](https://github.com/google-research-datasets/Taskmaster/blob/d92cb6af3005f1dc09c39e75e7daf4a04905e00b/TM-1-2019/README.md)

**Attribution.** The dataset copyright notice credits Bill Byrne, Karthik Krishnamoorthi, Chinnadhurai Sankar, Arvind Neelakantan, Amit Dubey, Kyu-Young Kim and Andy Cedilnik of Google LLC. Taskmaster-1 is available under Creative Commons Attribution 4.0 International. Rentak distributes its adapted count table under that licence. The changes include selecting user turns, holding out whole dialogues, masking annotated values, limiting the vocabulary, counting continuations and pruning rare entries. [Original copyright notice](https://github.com/google-research-datasets/Taskmaster/blob/d92cb6af3005f1dc09c39e75e7daf4a04905e00b/TM-1-2019/README.md#copyright-notice) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · [Research paper](https://aclanthology.org/D19-1459/)

## What runs in the browser

Live loads a 92,029-byte table from the local app and can reuse the browser’s cached copy. Camera startup proceeds independently. A small built-in vocabulary works while the file loads or if it is unavailable. An active reading session keeps its current model through the turn. Saved English phrases can affect private rankings when the speaker enables that option.

The table contains **1,504 two-word contexts** and **386 single-word contexts**, aggregated from **54,334 user turns in 4,939 conversations**. It stores common-word counts and totals. An end-of-sentence count lets a pause compete with another word. Unknown words and discarded alternatives still count toward the denominator. The asset contains no raw transcripts, recording files, conversation IDs, addresses or lists of speaker names.

A context must occur at least 12 times across six training conversations. Up to eight named continuations are retained if seen at least three times in three conversations. A two-word context can suggest one unheard function word for release only if it has at least eight observations, at least 80% of the context mass after smoothing, and a lead of at least three over alternatives including the omitted mass. A one-word fallback can inform private suggestions. The live camera still needs repeated, compatible visual readings, recent motion and an eligible word boundary. These thresholds are development settings.

In **568 held-out conversations**, the retained two-word contexts covered **14,068 of 25,047 positions (56.2%)** with two preceding tokens. The denominator includes sentence-final positions and positions containing masked or out-of-vocabulary input. This measures table coverage in the source domain. Prediction correctness, safe early release and time saved in users’ conversations require separate tests.

## Reproduce the table

From the repository root, run the following with Python 3.10 or later. The script downloads the pinned source into memory, verifies its digest and writes the aggregate JSON. Add `--check` to verify the shipped bytes without writing. An existing source file can be supplied with `--source PATH`.

```sh
python scripts/build-conversation-model.py
```

The source revision is `d92cb6af3005f1dc09c39e75e7daf4a04905e00b`. The input SHA-256 is `cd3bc4e968487315d412c044d30af2bf0a4b33c3ef8b74c589f1e1fa832bf72f`. The generated asset SHA-256 is `888c8c626907d46740fef08b2be8f9dee2b26ebfba99a384a38404c6eff6d793`. [Pinned source data](https://github.com/google-research-datasets/Taskmaster/blob/d92cb6af3005f1dc09c39e75e7daf4a04905e00b/TM-1-2019/woz-dialogs.json)
