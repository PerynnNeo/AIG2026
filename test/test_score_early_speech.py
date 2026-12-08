"""Synthetic fixtures only. Run: python -m unittest discover -s test -p test_score_early_speech.py"""
import csv
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from score_early_speech import COLUMNS, score, synthetic_input


def annotations(*rows):
    source=io.StringIO()
    writer=csv.writer(source)
    writer.writerow(COLUMNS)
    writer.writerows(rows)
    source.seek(0)
    return source


class ScoreTests(unittest.TestCase):
    def test_known_early_precision_counts_wrong_completion_and_early_insertion(self):
        result=score(synthetic_input())["conditions"]["synthetic"]
        c=result["counts"]
        self.assertEqual((c["forecast"],c["completion"],c["at_or_after_word_end"]),(1,1,1))
        self.assertEqual((c["exact_forecast"],c["exact_completion"],c["wrong_paired"]),(1,0,1))
        self.assertEqual((c["missed"],c["extra_at_or_after_stop"],c["timing_uncertain"]),(1,1,1))
        self.assertEqual(result["known_early_precision"],{"numerator":1,"denominator":3,"fraction":1/3})
        self.assertEqual(result["conservative_early_precision"]["denominator"],4)
        self.assertEqual(result["intended_early_coverage"]["fraction"],2/5)
        self.assertEqual(result["intended_correct_early_coverage"]["fraction"],1/5)
        self.assertEqual(result["median_verified_forecast_lead_before_mouth_start_ms"],30)

    def test_boundaries_grouping_stop_once_and_unknown_early_extras(self):
        rows=[
            ["first","T","1","intended",100,150,100,1,0,"",""],
            ["first","T","2","intended",200,260,260,0,0,"",""],
            ["first","T","x","extra","","",260,"","","?",260],
            ["second","T","1","intended",100,150,"","",0,"",""],
            ["second","T","x","extra","","",700,"","",0,""]
        ]
        r=score(annotations(*rows))["conditions"]
        self.assertEqual(r["first"]["counts"]["completion"],1)
        self.assertEqual(r["first"]["counts"]["at_or_after_word_end"],1)
        self.assertEqual(r["first"]["counts"]["spoken_at_or_after_stop"],2)
        self.assertEqual(r["first"]["counts"]["extra_early_unknown"],1)
        self.assertEqual(r["second"]["counts"]["spoken_with_stop_marker"],0)
        self.assertIsNone(r["second"]["known_early_precision"]["fraction"])
        with_band=score(annotations(*rows),10)["conditions"]["first"]
        self.assertEqual(with_band["counts"]["timing_uncertain"],2)
        self.assertEqual(with_band["counts"]["early_subtype_uncertain"],1)
        self.assertEqual(with_band["known_early_precision"]["fraction"],1)
        self.assertEqual(with_band["conservative_early_precision"]["denominator"],3)

    def test_malformed_rows_never_silently_disappear(self):
        base=["c","t","w","intended",100,200,80,1,0,"",400]
        for column,value in [(4,"nan"),(4,-1),(5,99),(7,"?"),(8,"yes"),(9,1)]:
            changed=base.copy()
            changed[column]=value
            with self.subTest(column=column,value=value),self.assertRaises(ValueError):
                score(annotations(changed))
        with self.assertRaisesRegex(ValueError,"unique"):
            score(annotations(base,base))
        changed=base.copy()
        changed[2],changed[-1]="other",1000
        with self.assertRaisesRegex(ValueError,"conflicting stop"):
            score(annotations(base,changed))
        with self.assertRaisesRegex(ValueError,"both mouth boundaries"):
            score(annotations(["c","t","w","intended","","",90,1,0,"",""]))
        with self.assertRaisesRegex(ValueError,"extra_early must"):
            score(annotations(["c","t","x","extra","","",99,"","","",""]))
        with self.assertRaisesRegex(ValueError,"tolerance"):
            score(synthetic_input(),-5)


if __name__ == "__main__":
    unittest.main()
