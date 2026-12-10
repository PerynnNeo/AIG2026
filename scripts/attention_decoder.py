"""Teacher-forced N-best scoring with the original visual model's six-layer decoder."""

from collections.abc import Sequence
import hashlib
import json
from math import prod, sqrt
from pathlib import Path
import re
import unicodedata

import numpy as np


WIDTH, HEADS, VOCAB = 768, 12, 5049
WEIGHTS = "attention.float32.bin"
GRAPH = "attention.onnx"
WEIGHT_SHA256 = "dff42b4899a1e802e5c4a8490f4dcecb0addf4b867b1c3d0b1f284821ac12ac6"
TOKEN_SHA256 = "97f0f20cfebadaf51f7cdb9e7a26835fa0fbd6a956701434e899a4f9934d979c"
PROTECTED = frozenset("no not never cannot none zero one two three four five six seven eight nine ten".split())


def weight_specs():
    """Exact float32 tensor order (archive storages 604 through 764)."""
    yield "embed", (VOCAB, WIDTH)
    for layer in range(6):
        prefix = f"layer{layer}."
        for module in ("self_attn", "src_attn"):
            for part in ("q", "k", "v", "out"):
                yield prefix + module + "." + part + ".weight", (WIDTH, WIDTH)
                yield prefix + module + "." + part + ".bias", (WIDTH,)
        for part, shape in (("ff1", (3072, WIDTH)), ("ff2", (WIDTH, 3072))):
            yield prefix + part + ".weight", shape
            yield prefix + part + ".bias", (shape[0],)
        for norm in ("norm1", "norm2", "norm3"):
            yield prefix + norm + ".weight", (WIDTH,)
            yield prefix + norm + ".bias", (WIDTH,)
    yield "after_norm.weight", (WIDTH,)
    yield "after_norm.bias", (WIDTH,)
    yield "output.weight", (VOCAB, WIDTH)
    yield "output.bias", (VOCAB,)


def build_attention_graph():
    """Build a small ONNX graph with external tensors from the verified raw file."""
    from onnx import TensorProto, helper, numpy_helper

    nodes, constants = [], []
    offset = 0
    for name, shape in weight_specs():
        length = prod(shape) * 4
        tensor = TensorProto(name=name, data_type=TensorProto.FLOAT, dims=shape, data_location=TensorProto.EXTERNAL)
        for key, value in {"location": WEIGHTS, "offset": str(offset), "length": str(length)}.items():
            tensor.external_data.add(key=key, value=value)
        constants.append(tensor)
        offset += length

    def const(name, value, dtype):
        constants.append(numpy_helper.from_array(np.array(value, dtype=dtype), name))
        return name

    split = const("split_heads", [0, 0, HEADS, WIDTH // HEADS], np.int64)
    merge = const("merge_heads", [0, 0, WIDTH], np.int64)
    embedding_scale = const("embedding_scale", sqrt(WIDTH), np.float32)
    dot_scale = const("dot_scale", 1 / sqrt(WIDTH // HEADS), np.float32)
    last_axis = const("last_axis", [-1], np.int64)

    def node(op, inputs, **attrs):
        output = f"v{len(nodes)}"
        nodes.append(helper.make_node(op, inputs, [output], **attrs))
        return output

    def linear(x, name):
        w = node("Transpose", [name + ".weight"], perm=[1, 0])
        return node("Add", [node("MatMul", [x, w]), name + ".bias"])

    def norm(x, name):
        return node("LayerNormalization", [x, name + ".weight", name + ".bias"], axis=-1, epsilon=1e-12)

    def attention(q, memory, name, causal):
        def heads(x, part, perm):
            projection = linear(x, name + "." + part)
            return node("Transpose", [node("Reshape", [projection, split])], perm=perm)

        query = heads(q, "q", [0, 2, 1, 3])
        key = heads(memory, "k", [0, 2, 3, 1])
        value = heads(memory, "v", [0, 2, 1, 3])
        energy = node("Mul", [node("MatMul", [query, key]), dot_scale])
        if causal:
            energy = node("Add", [energy, "causal_mask"])
        mix = node("MatMul", [node("Softmax", [energy], axis=-1), value])
        merged = node("Reshape", [node("Transpose", [mix], perm=[0, 2, 1, 3]), merge])
        return linear(merged, name + ".out")

    embedded = node("Gather", ["embed", "token_ids"], axis=0)
    x = node("Add", [node("Mul", [embedded, embedding_scale]), "positions"])
    for layer in range(6):
        prefix = f"layer{layer}."
        h = norm(x, prefix + "norm1")
        x = node("Add", [x, attention(h, h, prefix + "self_attn", True)])
        h = norm(x, prefix + "norm2")
        x = node("Add", [x, attention(h, "memory", prefix + "src_attn", False)])
        h = node("Relu", [linear(norm(x, prefix + "norm3"), prefix + "ff1")])
        x = node("Add", [x, linear(h, prefix + "ff2")])
    logits = linear(norm(x, "after_norm"), "output")
    distribution = "token_log_probs"
    nodes.append(helper.make_node("LogSoftmax", [logits], [distribution], axis=-1))
    selected = node("GatherElements", [distribution, "targets"], axis=-1)
    terms = node("Mul", [node("Squeeze", [selected, last_axis]), "keep"])
    nodes.append(helper.make_node("ReduceSum", [terms, last_axis], ["scores"], keepdims=0))

    def info(name, shape, integer=False):
        return helper.make_tensor_value_info(name, TensorProto.INT64 if integer else TensorProto.FLOAT, shape)

    inputs = [info("memory", [1, "T", WIDTH]), info("token_ids", ["B","L"], True),
              info("targets", ["B","L",1], True), info("keep", ["B","L"]),
              info("positions", [1,"L",WIDTH]), info("causal_mask", ["L","L"])]
    graph = helper.make_graph(nodes, "Rentak attention N-best scores", inputs,
                              [info("scores", ["B"]), info(distribution, ["B","L",VOCAB])], constants)
    return helper.make_model(graph, ir_version=9, opset_imports=[helper.make_opsetid("", 17)])


class AttentionDecoder:
    def __init__(self, directory, threads=4):
        import onnxruntime as ort

        directory = Path(directory)
        with (directory / WEIGHTS).open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != WEIGHT_SHA256:
                raise ValueError("The trained attention decoder weights failed their integrity check.")
        # Accept only the locally defined graph; ONNX allows arbitrary external tensor paths.
        if (directory / GRAPH).read_bytes() != build_attention_graph().SerializeToString():
            raise ValueError("The trained attention decoder graph failed its integrity check.")
        vocabulary = (directory / "tokens.json").read_bytes()
        if hashlib.sha256(vocabulary).hexdigest() != TOKEN_SHA256:
            raise ValueError("The visual vocabulary failed its integrity check.")
        self.tokens = json.loads(vocabulary)
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.session = ort.InferenceSession(str(directory / GRAPH), options, providers=["CPUExecutionProvider"])
        positions = np.arange(301, dtype=np.float32)[:, None]
        angle = positions * np.exp(np.arange(0, WIDTH, 2, dtype=np.float32) * (-np.log(10000.0) / WIDTH))
        self.positions = np.empty((1, 301, WIDTH), dtype=np.float32)
        self.positions[0,:,0::2] = np.sin(angle)
        self.positions[0,:,1::2] = np.cos(angle)

    def inputs(self, encoder_features, candidates):
        memory = np.asarray(encoder_features, dtype=np.float32)
        if memory.ndim == 2:
            memory = memory[None, ...]
        if memory.ndim != 3 or memory.shape[0] != 1 or memory.shape[2] != WIDTH or not 1 <= memory.shape[1] <= 300:
            raise ValueError("Expected one encoded visual sequence of up to 300 frames.")
        if not np.isfinite(memory).all() or not isinstance(candidates, Sequence) or not 1 <= len(candidates) <= 32:
            raise ValueError("Expected finite encoder features and 1–32 token sequences.")
        if any(not isinstance(seq, Sequence) or len(seq) > 300 or
               any(type(t) not in (int, np.int32, np.int64) or not 0 < t < VOCAB-1 for t in seq) for seq in candidates):
            raise ValueError("Candidate IDs must be vocabulary tokens without blank, SOS or EOS.")
        length = max(map(len, candidates)) + 1
        tokens = np.full((len(candidates), length), VOCAB-1, dtype=np.int64)
        targets = np.full_like(tokens, VOCAB-1)
        keep = np.zeros(tokens.shape, dtype=np.float32)
        for row, seq in enumerate(candidates):
            tokens[row, 1:len(seq)+1] = seq
            targets[row, :len(seq)] = seq
            keep[row, :len(seq)+1] = 1
        mask = np.triu(np.full((length, length), -1e9, dtype=np.float32), k=1)
        return {"memory":memory, "token_ids":tokens, "targets":targets[:,:,None],
                "keep":keep, "positions":self.positions[:,:length], "causal_mask":mask}

    def score(self, encoder_features, candidates):
        """Sum log P(token | prefix, encoder) for each full token sequence including EOS."""
        scores, = self.session.run(["scores"], self.inputs(encoder_features, candidates))
        if not np.isfinite(scores).all():
            raise ValueError("The attention decoder returned nonfinite scores.")
        return scores.tolist()

    def protected_words(self, ids):
        text = "".join(self.tokens[i] for i in ids).replace("▁", " ")
        normalized = unicodedata.normalize("NFKC", text).lower().replace("’", "'").replace("‘", "'")
        return tuple(w for w in re.findall("[a-z0-9']+", normalized) if
                     w in PROTECTED or w[0].isdigit() or w.endswith("n't"))

    def propose(self, memory, ctc_grid, candidates):
        """Propose visual alternatives to four weak tokens and return the best grounded reading."""
        if not isinstance(candidates, list) or not 1 <= len(candidates) <= 17:
            raise ValueError("Expected a width-16 visual beam and optional greedy reading.")
        sequences = [tuple(h["tokenIds"]) for h in candidates if h["tokenIds"]]
        if not sequences:
            return None
        # Validate all IDs, including those used only in the final comparison.
        inputs = self.inputs(memory, sequences)
        grid = np.asarray(ctc_grid, dtype=np.float32)
        frames = inputs["memory"].shape[1]
        if grid.shape != (frames, VOCAB) or not np.isfinite(grid).all():
            raise ValueError("The CTC grid must match the encoded visual frames.")
        seeds = sequences[:4]
        log_probs, = self.session.run(["token_log_probs"], self.inputs(memory, seeds))
        protected = self.protected_words(sequences[0])
        pool = {}

        def admit(seq, approx):
            if seq and len(seq) <= frames and self.protected_words(seq) == protected:
                pool[seq] = max(pool.get(seq, -np.inf), float(approx))

        for seq, distribution in zip(seeds, log_probs):
            targets = (*seq, VOCAB-1)
            observed = distribution[np.arange(len(targets)), targets]
            score = observed.sum()
            for j in np.argsort(observed)[:4]:
                row = distribution[j]
                if j < len(seq):
                    admit(seq[:j]+seq[j+1:], score-observed[j]+row[targets[j+1]])
                for token in np.argpartition(row, -4)[-4:]:
                    k = int(token)
                    if k in (0, 1):  # blank / unknown
                        continue
                    if k == VOCAB-1:
                        admit(seq[:j], score-observed[j:].sum()+row[k])
                        continue
                    if j < len(seq) and k != seq[j]:
                        admit(seq[:j]+(k,)+seq[j+1:], score+row[k]-observed[j])
                    admit(seq[:j]+(k,)+seq[j:], score+row[k]-.5)
        # At most four seed sequences × four slots × nine edits, plus the input beam.
        for seq in sequences:
            if self.protected_words(seq) == protected:
                pool.setdefault(seq, -np.inf)
        if not pool:
            return None
        options = list(pool)
        visual = exact_ctc_scores(grid, options)
        old = set(sequences)
        original = [i for i, seq in enumerate(options) if seq in old and np.isfinite(visual[i])]
        novel = [i for i, seq in enumerate(options) if seq not in old and np.isfinite(visual[i])]
        novel.sort(key=lambda i: -(visual[i] + .35 * pool[options[i]]))
        keep = original[:16] + novel[:16]
        if not keep:
            return None
        scores = self.score(memory, [options[i] for i in keep])
        winner = max(range(len(keep)), key=lambda n: .9*scores[n]+.1*visual[keep[n]])
        index = keep[winner]
        ids = options[index]
        return {"tokenIds":list(ids), "frames":viterbi_anchors(grid, ids),
                "visualLogScore":float(visual[index]), "attentionScore":scores[winner]}


def exact_ctc_scores(grid, sequences):
    """CTC forward likelihood for each complete sequence; token 0 is the trained blank."""
    lengths = np.array([len(seq) for seq in sequences])
    symbols = np.zeros((len(lengths), 2*max(lengths)+1), dtype=np.int64)
    for row, seq in enumerate(sequences):
        symbols[row, 1:2*len(seq):2] = seq
    skip = (symbols[:,2:] != 0) & (symbols[:,2:] != symbols[:,:-2])
    previous = np.full(symbols.shape, -np.inf, dtype=np.float32)
    previous[:,0] = grid[0,0]
    previous[:,1] = grid[0,symbols[:,1]]
    for frame in grid[1:]:
        current = previous.copy()
        current[:,1:] = np.logaddexp(current[:,1:], previous[:,:-1])
        current[:,2:] = np.logaddexp(current[:,2:], np.where(skip, previous[:,:-2], -np.inf))
        previous = current + frame[symbols]
    rows = np.arange(len(lengths))
    return np.logaddexp(previous[rows, 2*lengths], previous[rows, 2*lengths-1])


def viterbi_anchors(grid, ids):
    """The best CTC path's first frame for each token, including repeated tokens."""
    symbols = np.zeros(2*len(ids)+1, dtype=np.int64)
    symbols[1::2] = ids
    allow_skip = (symbols[2:] != 0) & (symbols[2:] != symbols[:-2])
    back = np.zeros((len(grid), len(symbols)), dtype=np.uint8)
    previous = np.full(len(symbols), -np.inf, dtype=np.float32)
    previous[:2] = grid[0,symbols[:2]]
    for frame in range(1,len(grid)):
        paths = np.full((3,len(symbols)), -np.inf, dtype=np.float32)
        paths[0] = previous
        paths[1,1:] = previous[:-1]
        paths[2,2:] = np.where(allow_skip, previous[:-2], -np.inf)
        back[frame] = np.argmax(paths, axis=0)
        previous = np.max(paths, axis=0) + grid[frame,symbols]
    state = len(symbols)-2 + int(previous[-1] > previous[-2])
    if not np.isfinite(previous[state]):
        raise ValueError("No CTC alignment for this token sequence.")
    anchors = [0]*len(ids)
    for frame in range(len(grid)-1, -1, -1):
        if state % 2:
            anchors[state//2] = frame
        state -= int(back[frame, state])
    return anchors
