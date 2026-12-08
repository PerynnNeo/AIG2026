"""Score manually aligned word events from one shared video/audio clock.

Run: python scripts/score_early_speech.py annotations.csv
Try: python scripts/score_early_speech.py --demo

CSV columns (UTF-8, one header row):
  condition,turn_id,row_id,kind,mouth_start_ms,mouth_end_ms,remote_audio_ms,exact,uncertain,extra_early,stop_ms

Use anonymous turn/row IDs. Do not enter words, transcripts or participant names.
Use milliseconds from one recording containing both the speaker and remote audio.
Record one "intended" row for EVERY intended word position. Pair its first
aligned output even when it is wrong (exact=0). For a missed word leave remote
audio and exact blank. Enter one "extra" row for each unpaired spoken word,
including duplicates. Mark exact as 1/0 for paired outputs only. Use separate
turns for a distinct repair utterance if you are scoring it separately.

For a spoken intended word enter its visible mouth start/end, or set uncertain=1
when these cannot be reliably annotated. Use --tolerance-ms for uncertainty
around either boundary (e.g. one frame). A word near onset may still be known
to be early relative to its end, with an uncertain forecast/completion subtype.
In an extra row mouth timestamps and exact stay blank.
Use extra_early=1 for an anticipatory insertion identified from the decision
trace or recording, 0 for a known non-anticipatory insertion, ? if unknown.
An insertion has no physical word boundary and cannot be a verified forecast.
An optional stop_ms specifies the agreed stop marker on this same clock; set it
once per turn or repeat the same value. The report counts onsets at or after it.

Report scope: physically verified early means remote audio BEFORE that word's
visible end. Forecast is before its visible start; completion is during mouthing.
Known early precision additionally charges tagged early insertions as incorrect.
Coverage uses intended word positions, including missed words. Counts show all
unknowns; JSON null denotes an empty denominator. The conservative precision
also charges every spoken word of unknown early/late status and unknown-timing
insertion as another incorrect early output. Results are grouped by condition.
"""

import argparse
import csv
import io
import json
import math
import statistics
import sys
from collections import Counter, defaultdict
from contextlib import nullcontext


COLUMNS = ("condition", "turn_id", "row_id", "kind", "mouth_start_ms", "mouth_end_ms",
           "remote_audio_ms", "exact", "uncertain", "extra_early", "stop_ms")
COUNT_NAMES = (
    "turns", "intended", "spoken", "paired_spoken", "exact_paired", "wrong_paired",
    "missed", "extra", "forecast", "exact_forecast", "completion", "exact_completion",
    "at_or_after_word_end", "timing_uncertain", "early_subtype_uncertain",
    "exact_early_subtype_uncertain", "extra_early", "extra_not_early",
    "extra_early_unknown", "spoken_with_stop_marker", "spoken_at_or_after_stop",
    "extra_with_stop_marker", "extra_at_or_after_stop"
)


def number(cell):
    if cell == "":
        return None
    value = float(cell)
    if not math.isfinite(value) or value < 0:
        raise ValueError("timestamps must be finite, non-negative milliseconds")
    return value


def flag(cell):
    if cell in ("0", "1"):
        return cell == "1"
    raise ValueError("expected a boolean entered as 0 or 1")


def parse(source):
    reader = csv.DictReader(source)
    if not reader.fieldnames or len(reader.fieldnames) != len(COLUMNS) or set(reader.fieldnames) != set(COLUMNS):
        raise ValueError("expected exactly these header columns: " + ",".join(COLUMNS))
    rows, ids, stops = [], set(), {}
    for raw in reader:
        try:
            if None in raw or any(value is None for value in raw.values()):
                raise ValueError("wrong number of columns")
            r = {k: v.strip() for k, v in raw.items()}
            key = (r["condition"], r["turn_id"], r["row_id"])
            if not all(key) or key in ids:
                raise ValueError("use a unique, non-empty condition/turn_id/row_id combination")
            ids.add(key)
            for column in ("mouth_start_ms", "mouth_end_ms", "remote_audio_ms", "stop_ms"):
                r[column] = number(r[column])
            start, end, audio = r["mouth_start_ms"], r["mouth_end_ms"], r["remote_audio_ms"]
            if start is not None and end is not None and end <= start:
                raise ValueError("mouth_end_ms must be later than mouth_start_ms")
            r["uncertain"] = flag(r["uncertain"] or "0")
            if r["kind"] == "intended":
                if r["extra_early"]:
                    raise ValueError("extra_early belongs only on an extra row")
                if audio is None and r["exact"]:
                    raise ValueError("leave exact blank for a missed word")
                if audio is not None:
                    r["exact"] = flag(r["exact"])
                    if not r["uncertain"] and (start is None or end is None):
                        raise ValueError("provide both mouth boundaries or set uncertain=1")
            elif r["kind"] == "extra":
                if audio is None or start is not None or end is not None or r["exact"] or r["uncertain"]:
                    raise ValueError("an extra needs remote_audio_ms and has no intended-word annotation")
                if r["extra_early"] not in ("0", "1", "?"):
                    raise ValueError("extra_early must be 0, 1 or ? for every extra")
            else:
                raise ValueError("kind must be intended or extra")
            if r["stop_ms"] is not None:
                turn = key[:2]
                if turn in stops and stops[turn] != r["stop_ms"]:
                    raise ValueError("one turn has conflicting stop markers")
                stops[turn] = r["stop_ms"]
            rows.append(r)
        except ValueError as error:
            raise ValueError(f"CSV row {reader.line_num}: {error}") from error
    if not rows:
        raise ValueError("CSV contains no word rows")
    return rows, stops


def ratio(numerator, denominator):
    return {"numerator": numerator, "denominator": denominator,
            "fraction": numerator / denominator if denominator else None}


def score(source, tolerance_ms=0):
    if not math.isfinite(tolerance_ms) or tolerance_ms < 0:
        raise ValueError("tolerance must be finite and non-negative")
    rows, stops = parse(source)
    groups = defaultdict(list)
    for r in rows:
        groups[r["condition"]].append(r)
    result = {}
    for condition, group in sorted(groups.items()):
        c = Counter({name: 0 for name in COUNT_NAMES})
        c["turns"] = len({r["turn_id"] for r in group})
        forecast_lead, end_offset = [], []
        for row in group:
            audio, start, end = row["remote_audio_ms"], row["mouth_start_ms"], row["mouth_end_ms"]
            extra = row["kind"] == "extra"
            c["extra" if extra else "intended"] += 1
            if audio is None:
                c["missed"] += 1
                continue
            c["spoken"] += 1
            stop = stops.get((condition, row["turn_id"]))
            if stop is not None:
                c["spoken_with_stop_marker"] += 1
                c["extra_with_stop_marker"] += int(extra)
                if audio >= stop:
                    c["spoken_at_or_after_stop"] += 1
                    c["extra_at_or_after_stop"] += int(extra)
            if extra:
                c[{"0":"extra_not_early","1":"extra_early","?":"extra_early_unknown"}[row["extra_early"]]] += 1
                continue
            c["paired_spoken"] += 1
            c["exact_paired" if row["exact"] else "wrong_paired"] += 1
            if row["uncertain"] or (tolerance_ms > 0 and abs(audio-end) <= tolerance_ms):
                c["timing_uncertain"] += 1
                continue
            end_offset.append(audio-end)
            if tolerance_ms > 0 and abs(audio-start) <= tolerance_ms:
                c["timing_uncertain"] += 1
                c["early_subtype_uncertain"] += 1
                c["exact_early_subtype_uncertain"] += int(row["exact"])
            elif audio < start:
                c["forecast"] += 1
                c["exact_forecast"] += int(row["exact"])
                forecast_lead.append(start-audio)
            elif audio < end:
                c["completion"] += 1
                c["exact_completion"] += int(row["exact"])
            else:
                c["at_or_after_word_end"] += 1
        early = c["forecast"] + c["completion"] + c["early_subtype_uncertain"]
        correct = c["exact_forecast"] + c["exact_completion"] + c["exact_early_subtype_uncertain"]
        unresolved_early = c["timing_uncertain"] - c["early_subtype_uncertain"]
        attempts = early + c["extra_early"]
        result[condition] = {
            "counts": dict(c),
            "known_early_precision": ratio(correct, attempts),
            "conservative_early_precision": ratio(correct, attempts+unresolved_early+c["extra_early_unknown"]),
            "intended_early_coverage": ratio(early,c["intended"]),
            "intended_correct_early_coverage": ratio(correct,c["intended"]),
            "median_verified_forecast_lead_before_mouth_start_ms": statistics.median(forecast_lead) if forecast_lead else None,
            "median_paired_audio_minus_mouth_end_ms": statistics.median(end_offset) if end_offset else None
        }
    return {"tolerance_ms": tolerance_ms, "conditions": result}


def synthetic_input():
    # In-memory timing fixtures only. No transcripts or real recordings are used.
    stream = io.StringIO()
    writer = csv.writer(stream)
    writer.writerow(COLUMNS)
    writer.writerows([
        ["synthetic","t1","1","intended",100,200,70,1,0,"",800],
        ["synthetic","t1","2","intended",250,350,300,0,0,"",""],
        ["synthetic","t1","3","intended",410,500,560,1,0,"",""],
        ["synthetic","t1","4","intended",620,700,"","",0,"",""],
        ["synthetic","t1","x1","extra","","",810,"","",1,""],
        ["synthetic","t2","1","intended","","",105,1,1,"",""]
    ])
    stream.seek(0)
    return stream


def main():
    parser = argparse.ArgumentParser(description=__doc__,formatter_class=argparse.RawDescriptionHelpFormatter)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("csv", nargs="?", help="word annotations, or - for stdin")
    inputs.add_argument("--demo", action="store_true", help="score synthetic in-memory annotations")
    parser.add_argument("--tolerance-ms", type=float, default=0, help="ambiguous timing band around mouth boundaries")
    args=parser.parse_args()
    try:
        if args.demo:
            source = synthetic_input()
        elif args.csv == "-":
            source = nullcontext(sys.stdin)
        else:
            source = open(args.csv, encoding="utf-8-sig", newline="")
        with source as stream:
            report=score(stream,args.tolerance_ms)
        print(json.dumps({"synthetic_demo":args.demo,**report},indent=2))
    except (OSError,ValueError,csv.Error) as error:
        parser.exit(2,f"Scoring failed: {error}\n")


if __name__ == "__main__":
    main()
