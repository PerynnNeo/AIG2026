"""Grounded timing, CTC mass and trained-decoder scoring contract, without model downloads."""
from itertools import groupby, product
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from attention_decoder import AttentionDecoder, VOCAB, WIDTH, exact_ctc_scores, viterbi_anchors


class AlignmentTest(unittest.TestCase):
    def test_scores_and_token_anchors_match_exhaustive_paths(self):
        rng = np.random.default_rng(37)
        probs = rng.random((5,3))
        grid = np.log(probs / probs.sum(axis=1, keepdims=True)).astype(np.float32)
        seqs = [(1,), (1,2), (2,2), (1,1,2)]
        paths = {seq:[] for seq in seqs}
        for path in product(range(3), repeat=len(grid)):
            seq = tuple(v for v, group in groupby(path) if v)
            if seq in paths:
                score = sum(grid[t,token] for t,token in enumerate(path))
                times = [i for i,k in enumerate(path) if k and (not i or k != path[i-1])]
                paths[seq].append((score, times))
        actual = exact_ctc_scores(grid, seqs)
        for seq, score in zip(seqs, actual):
            expected = np.logaddexp.reduce([p[0] for p in paths[seq]])
            self.assertAlmostEqual(float(score), float(expected), places=5)
            self.assertEqual(viterbi_anchors(grid, seq), max(paths[seq])[1])


class ProposalTest(unittest.TestCase):
    def setUp(self):
        self.reader = AttentionDecoder.__new__(AttentionDecoder)
        self.reader.tokens = ["▁WORD"] * VOCAB
        self.reader.tokens[2:5] = ["▁YES","▁NO","▁THREE"]
        self.reader.positions = np.zeros((1,301,WIDTH), dtype=np.float32)
        self.memory = np.zeros((1,3,WIDTH), dtype=np.float32)

    def test_teacher_forcing_scores_eos_once_and_masks_padding(self):
        inputs = self.reader.inputs(self.memory, [[2], [3,4]])
        np.testing.assert_array_equal(inputs["token_ids"], [[VOCAB-1,2,VOCAB-1],[VOCAB-1,3,4]])
        np.testing.assert_array_equal(inputs["targets"][:,:,0], [[2,VOCAB-1,VOCAB-1],[3,4,VOCAB-1]])
        np.testing.assert_array_equal(inputs["keep"], [[1,1,0],[1,1,1]])
        self.assertLess(inputs["causal_mask"][0,1], -100)

    def test_proposals_preserve_number_and_negation_even_when_model_prefers_them(self):
        class Stub:
            def run(self, outputs, inputs):
                ids = inputs["token_ids"]
                if outputs == ["scores"]:
                    # Prefer shorter sequences and strongly reward unsafe changes.
                    return [(-inputs["keep"].sum(1) + 10*np.isin(ids, [3,4]).any(1)).astype(np.float32)]
                p = np.full((*ids.shape, VOCAB), -100., dtype=np.float32)
                p[:,:, [3,4,VOCAB-1,2]] = [0.,-1.,-2.,-3.]
                return [p]
        self.reader.session = Stub()
        grid = np.full((3,VOCAB), -100., dtype=np.float32)
        grid[:,[0,2,3,4]] = [-1.,-2.,0.,-0.1]
        result = self.reader.propose(self.memory, grid, [{"tokenIds":[2]}, {"tokenIds":[3]}, {"tokenIds":[4]}])
        self.assertEqual(result["tokenIds"], [2])
        self.assertEqual(len(result["frames"]), 1)


if __name__ == "__main__":
    unittest.main()
