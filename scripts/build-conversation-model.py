"""Build Rentak's aggregate English model. Python 3.10+, standard library only."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re
from urllib.request import urlopen

VERSION = "d92cb6af3005f1dc09c39e75e7daf4a04905e00b"
DATA = f"https://raw.githubusercontent.com/google-research-datasets/Taskmaster/{VERSION}/TM-1-2019/woz-dialogs.json"
DIGEST = "cd3bc4e968487315d412c044d30af2bf0a4b33c3ef8b74c589f1e1fa832bf72f"
OUTPUT = Path(__file__).resolve().parents[1] / "public" / "models" / "conversation-tm1-v1.json"
END, OTHER = "<end>", "<other>"
# Closed common vocabulary: unlisted words, dates, numbers and annotated slot values
# affect the denominator but cannot enter the distributable model as text.
WORDS = set("""
a able about actually add after afternoon again ago agree ahead all almost already also always am an
and another answer any anybody anymore anyone anything anyway anywhere are aren't around arrive as ask
asking at available away back bad bag be because become been before being believe best better between
big bit book booked booking both bring busy but by call called calling came can can't cancel change
changed check checking choose close come comes coming confirm correct cost could couldn't couple cup
day days decide did didn't different dinner do does doesn't doing don't done down drink during each
early easy eat either else end enough even evening ever every everybody everyone everything exactly
excuse expect extra family far fast favorite feel few find fine finish first food for forget found
free friend friends from front full get gets getting give given gives go goes going gone good got
great guess had half hand happen happy has have haven't having he he'd he'll he's hear heard hello
help her here here's him his hold home hope hour hours how however i i'd i'll i'm i've idea if in
include including information instead interested into is isn't it it'd it'll it's its just keep kind
know known knows large last late later leave leaving left less let let's life light like liked likely
likes little live long longer look looking looks lot lots love lunch made make makes making many may
maybe me mean means meet meeting menu message might mind minute minutes mom money month more morning
most mother move movie much mum must my myself name near need needed needs never new next nice night
no nobody none normal normally not nothing now number of off offer often oh okay ok old on once one
only open option options or order ordered ordering other our ours out outside over own paid part party
pass past pay people person phone pick picked picking place plan plans play please possible prefer
pretty price probably problem put question quick quite rather ready real really reasonable receive
recommend regular remember repeat reservation reserve restaurant return right ride room said same save
say saying schedule scheduled school seat seats second see seem seems send service set several shall
share she she'd she'll she's short should shouldn't show showing simple since sister sit size small so
some somebody someone something sometimes somewhere soon sorry sort sound sounds speak special specific
start starting stay still stop store street such sure take takes taking talk talking tell telling than
thank thanks that that's the their them themselves then there there's these they they'd they'll they're
they've thing things think thinking this those though through time times to today together tomorrow
tonight too total town trip true try trying turn under understand until up us use used usually very
wait waiting want wanted wants was wasn't way we we'd we'll we're we've week weekend well went were
weren't what what's whatever when whenever where which while who who's whole why will willing wish with
within without won't wonder wondering work working works would wouldn't wrong yeah year years yep yes
yesterday yet you you'd you'll you're you've your yours yourself
""".split())
TOKEN = re.compile(r"[a-z]+(?:'[a-z]+)*|[0-9]+|@+|[.!?]+|[^\s]", re.ASCII)


def sentences(utterance):
    chars = list(utterance["text"])
    for segment in utterance.get("segments", []):
        start, end = segment.get("start_index"), segment.get("end_index")
        if isinstance(start, int) and isinstance(end, int) and 0 <= start < end <= len(chars):
            chars[start:end] = ["@"] * (end - start)
    current = []
    for token in TOKEN.findall("".join(chars).lower().replace("’", "'")):
        if token[0] in ".!?":
            if current:
                yield current
            current = []
        elif token[0].isalnum() or token[0] == "@":
            current.append(token if token in WORDS else OTHER)
    if current:
        yield current


def transitions(words):
    previous = []
    for word in [*words, END]:
        for n in (1, 2):
            context = previous[-n:]
            if len(context) == n and OTHER not in context:
                yield " ".join(context), word
        previous.append(word)


def held_out(dialogue):
    digest = hashlib.sha256(dialogue["conversation_id"].encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % 10 == 0


def summarize(counts, support):
    tables = {"one": {}, "two": {}}
    for context, row in sorted(counts.items()):
        total = sum(row.values())
        if total < 12 or support[context, None] < 6:
            continue
        candidates = [(word, count) for word, count in row.items()
                      if word not in (END, OTHER) and count >= 3 and support[context, word] >= 3]
        retained = dict(sorted(candidates, key=lambda pair: (-pair[1], pair[0]))[:8])
        if row[END]:
            retained[END] = row[END]
        # Even a row with no safe continuation must block backoff for audible speech.
        tables["two" if " " in context else "one"][context] = [total, retained]
    return tables


def build(dialogues):
    counts, support = defaultdict(Counter), Counter()
    stats = Counter()
    for dialogue in dialogues:
        if held_out(dialogue):
            stats["heldOutDialogues"] += 1
            continue
        stats["trainingDialogues"] += 1
        seen = set()
        for utterance in dialogue["utterances"]:
            if utterance["speaker"] != "USER":
                continue
            stats["trainingUserTurns"] += 1
            for words in sentences(utterance):
                for context, word in transitions(words):
                    counts[context][word] += 1
                    seen.add((context, word))
                    seen.add((context, None))
        support.update(seen)
    tables = summarize(counts, support)
    for dialogue in dialogues:
        if not held_out(dialogue):
            continue
        for utterance in dialogue["utterances"]:
            if utterance["speaker"] != "USER":
                continue
            for words in sentences(utterance):
                for n in range(2, len(words) + 1):
                    stats["heldOutTwoWordPositions"] += 1
                    if " ".join(words[n-2:n]) in tables["two"]:
                        stats["heldOutExactContexts"] += 1
    return {"format":1, "source":"Taskmaster-1 WOz user turns", "revision":VERSION,
            "license":"CC BY 4.0", "notice":"../conversation-model-notice.md", "stats":dict(stats), **tables}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="Optional local copy of the exact pinned woz-dialogs.json")
    parser.add_argument("--output", type=Path, default=OUTPUT)
    parser.add_argument("--check", action="store_true", help="Compare with the shipped asset without writing files")
    args = parser.parse_args()
    if args.source:
        raw = args.source.read_bytes()
    else:
        with urlopen(DATA, timeout=120) as response:
            raw = response.read()
    if hashlib.sha256(raw).hexdigest() != DIGEST:
        raise ValueError("The input differs from the pinned Taskmaster-1 release.")
    model = build(json.loads(raw))
    encoded = (json.dumps(model, ensure_ascii=True, separators=(",", ":")) + "\n").encode()
    if len(encoded) > 500_000:
        raise ValueError("Generated model exceeds the browser asset budget.")
    if args.check:
        if args.output.read_bytes() != encoded:
            raise ValueError("The shipped asset differs from the reproducible build.")
    else:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes(encoded)
    print(json.dumps({**model["stats"], "pairs":len(model["two"]), "singleWords":len(model["one"]),
                      "bytes":len(encoded), "sha256":hashlib.sha256(encoded).hexdigest()}, indent=2))


if __name__ == "__main__":
    main()
