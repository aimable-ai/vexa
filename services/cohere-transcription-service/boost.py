"""Name boost while decoding: a port of NVIDIA NeMo's GPU phrase boosting (boosting_graph_batched.py) to a
transformers LogitsProcessor. Only used to propose names (names.py); its text is never kept.

A trie over each hint phrase's tokens adds a bonus to the next token of a phrase; leaving a partial phrase takes the
bonus back (Aho-Corasick fail links). End-of-text gets NeMo's max boost only at the root, so silent chunks end as
usual; inside a partial phrase it pays the take-back like any other token, so a chunk can't be cut short there.
"""
import math

import numpy as np
import torch
from transformers import LogitsProcessor

PARTICLES = {"van", "der", "den", "ter", "ten", "de"}


def phrase_list(phrases: list[str]) -> list[str]:
    """Each phrase as written and in Title Case (NeMo capitalises), plus single first/last names of 2-3 word names."""
    out = []
    for p in phrases:
        words = p.split()
        out += [p, " ".join(w[0].upper() + w[1:] for w in words)]
        if 2 <= len(words) <= 3:
            for w in words:
                if len(w) >= 3 and w.lower() not in PARTICLES:
                    out += [w, w[0].upper() + w[1:]]
    return list(dict.fromkeys(out))


class _Node:
    __slots__ = ("id", "level", "token_score", "node_score", "is_end", "next", "fail")

    def __init__(self, id, level):
        self.id, self.level, self.token_score, self.node_score = id, level, 0.0, 0.0
        self.is_end, self.next, self.fail = False, {}, None


def _build(token_seqs):
    root = _Node(0, 0); nodes = [root]
    for toks in token_seqs:
        node = root
        for i, t in enumerate(toks):
            ts = 1.0 if i == 0 else 1.0 + math.log(i + 1)  # NeMo context_score 1, depth_scaling 1
            if t not in node.next:
                node.next[t] = _Node(len(nodes), i + 1); nodes.append(node.next[t]); node.next[t].token_score = ts
            else:
                node.next[t].token_score = max(ts, node.next[t].token_score)
            node.next[t].is_end = node.next[t].is_end or i == len(toks) - 1
            node = node.next[t]
    order, q = [], [root]
    while q:  # node scores top-down, then fail links breadth-first
        n = q.pop(0); order.append(n)
        for c in n.next.values():
            c.node_score = n.node_score + c.token_score; q.append(c)
    root.fail = root
    for n in order:
        for t, c in n.next.items():
            f = n.fail
            while n is not root:
                if t in f.next and f.next[t] is not c:
                    c.fail = f.next[t]; break
                if f is root:
                    break
                f = f.fail
            c.fail = c.fail or root
    return nodes


def _tables(nodes, vocab_size):
    """Dense [states, vocab] boost scores and next states, with backoff chains resolved."""
    score = np.zeros((len(nodes), vocab_size), np.float32)
    nxt = np.zeros((len(nodes), vocab_size), np.int64)
    for t, c in nodes[0].next.items():
        score[0, t], nxt[0, t] = c.node_score, c.id
    for n in sorted(nodes[1:], key=lambda n: n.level):
        bo = 0.0 if n.is_end else n.fail.node_score - n.node_score
        score[n.id] = bo + score[n.fail.id]
        nxt[n.id] = nxt[n.fail.id]
        for t, c in n.next.items():
            score[n.id, t], nxt[n.id, t] = c.node_score - n.node_score, c.id
    return score, nxt


class NameBoost(LogitsProcessor):
    def __init__(self, tok, phrases: list[str], prompt_len: int, alpha: float, device):
        self.alpha, self.prompt_len, self.eos = alpha, prompt_len, tok.eos_token_id
        blank = tok.convert_tokens_to_ids("▁")
        seqs = set()
        for p in phrase_list(phrases):
            ids = tuple(tok(p, add_special_tokens=False).input_ids)
            seqs.add(ids[1:] if ids and ids[0] == blank else ids)
        nodes = _build([s for s in seqs if s])
        score, self.nxt = _tables(nodes, len(tok))
        self.final = np.array([1.0 if n.is_end else 0.0 for n in nodes], np.float32)
        self.score = torch.tensor(score, device=device)
        self.cache = {(): 0}

    def _state(self, gen):
        key = tuple(gen)
        if key not in self.cache:
            self.cache[key] = int(self.nxt[self._state(gen[:-1]), gen[-1]])
        return self.cache[key]

    def __call__(self, input_ids, scores):
        scores = torch.log_softmax(scores.float(), dim=-1)
        states = [self._state(input_ids[b, self.prompt_len:].tolist()) for b in range(input_ids.shape[0])]
        st = torch.tensor(states, device=scores.device)
        boost = self.score[st][:, :scores.shape[-1]].clone()
        eos = torch.where(st == 0, torch.clamp(boost.max(dim=1).values, min=0.0), boost[:, self.eos])
        boost[:, self.eos] = eos + torch.tensor(self.final[states], device=scores.device)
        return scores + self.alpha * boost
