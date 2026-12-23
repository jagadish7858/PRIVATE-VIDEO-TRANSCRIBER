"""Automatic chapter detection, fully local.

Default ("basic"): a TextTiling-style method. The transcript is split into one-minute
blocks; each block becomes a TF-IDF vector; a chapter boundary is placed where the
vocabulary of the minutes before and after a point differs most (a "valley" in lexical
similarity). Chapter titles are the most distinctive words of each chapter.

Optional ("ollama:<model>"): if Ollama runs on this computer (127.0.0.1:11434), titles
are written by that local model; any failure falls back to keyword titles. Nothing is
sent to other hosts.
"""

from __future__ import annotations

import json
import logging
import math
import re
import urllib.request
from collections import Counter
from dataclasses import dataclass

log = logging.getLogger("pvt.chapters")

STOPWORDS = set(
    """a about above after again against all also am an and any are as at be because been before being below
    between both but by can could did do does doing down during each even few for from further get gets got had has
    have having he her here hers him his how i if in into is it its itself just know let like ll me more most much
    must my no nor not now of off ok okay on once one only or other our ours out over own re really right s same say
    says said see she should so some such t than that thats the their theirs them then there these they thing things
    think this those through to too um uh under until up us ve very want was way we well were what when where which
    while who whom why will with would yeah yes you your yours going go gonna actually basically kind sort lot lots
    two three first next now today here also just want need look looking let's that's it's we're you're i'm don't
    can't""".split()
)
WORD_RE = re.compile(r"[^\W\d_][\w'-]{2,}", re.UNICODE)


@dataclass
class Chapter:
    start_minute: int  # index of the first one-minute block
    title: str


def _tokens(text: str) -> list[str]:
    return [w.lower().strip("'-") for w in WORD_RE.findall(text) if w.lower() not in STOPWORDS]


def _tfidf(blocks: list[list[str]]) -> tuple[list[dict], dict]:
    df = Counter()
    for b in blocks:
        df.update(set(b))
    n = len(blocks)
    idf = {w: math.log((1 + n) / (1 + c)) + 1.0 for w, c in df.items()}
    vecs = []
    for b in blocks:
        tf = Counter(b)
        v = {w: (1 + math.log(c)) * idf[w] for w, c in tf.items()}
        norm = math.sqrt(sum(x * x for x in v.values())) or 1.0
        vecs.append({w: x / norm for w, x in v.items()})
    return vecs, idf


def _cos(a: dict, b: dict) -> float:
    if len(a) > len(b):
        a, b = b, a
    return sum(x * b.get(w, 0.0) for w, x in a.items())


def _merge(vecs: list[dict]) -> dict:
    out: Counter = Counter()
    for v in vecs:
        out.update(v)
    norm = math.sqrt(sum(x * x for x in out.values())) or 1.0
    return {w: x / norm for w, x in out.items()}


def find_boundaries(block_texts: list[str], min_len: int = 3, window: int = 2) -> list[int]:
    """Indices of blocks that start a new chapter (always includes 0)."""
    n = len(block_texts)
    if n < 2 * min_len:
        return [0]
    vecs, _ = _tfidf([_tokens(t) for t in block_texts])
    gaps = []  # similarity between the window before and after each gap i (between i-1 and i)
    for i in range(1, n):
        left = _merge(vecs[max(0, i - window) : i])
        right = _merge(vecs[i : i + window])
        gaps.append(_cos(left, right))
    depth = []
    for j, s in enumerate(gaps):
        lpeak = max(gaps[: j + 1])
        rpeak = max(gaps[j:])
        depth.append((lpeak - s) + (rpeak - s))
    if not depth:
        return [0]
    mean = sum(depth) / len(depth)
    sd = math.sqrt(sum((d - mean) ** 2 for d in depth) / len(depth))
    cutoff = mean + 0.5 * sd
    candidates = sorted(((d, j + 1) for j, d in enumerate(depth) if d > cutoff and d > 0.1), reverse=True)
    chosen = [0]
    for _, b in candidates:  # strongest first, keeping chapters at least min_len minutes
        if all(abs(b - c) >= min_len for c in chosen) and n - b >= min_len:
            chosen.append(b)
    return sorted(chosen)


def keyword_title(chapter_text: str, all_blocks_tokens: list[list[str]], max_words: int = 3) -> str:
    toks = _tokens(chapter_text)
    if not toks:
        return "Untitled section"
    df = Counter()
    for b in all_blocks_tokens:
        df.update(set(b))
    n = max(1, len(all_blocks_tokens))
    tf = Counter(toks)
    scored = sorted(tf, key=lambda w: (-(tf[w] * (math.log((1 + n) / (1 + df.get(w, 0))) + 1.0)), w))
    words = [w.capitalize() for w in scored[:max_words]]
    if len(words) == 1:
        return words[0]
    return ", ".join(words[:-1]) + " and " + words[-1]


def ollama_title(model: str, text: str, timeout: float = 30.0) -> str | None:
    prompt = (
        "Write a short chapter title (max 8 words, no quotes, no numbering) for this lecture excerpt:\n\n"
        + text[:4000]
    )
    req = urllib.request.Request(
        "http://127.0.0.1:11434/api/generate",
        data=json.dumps({"model": model, "prompt": prompt, "stream": False}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - loopback only
            title = json.loads(resp.read().decode()).get("response", "").strip().strip('"').splitlines()[0]
            return title[:80] or None
    except Exception as exc:  # noqa: BLE001
        log.warning("local LLM title failed: %s", type(exc).__name__)
        return None


def make_chapters(block_texts: list[str], mode: str = "basic") -> list[Chapter]:
    if mode == "off" or not any(t.strip() for t in block_texts):
        return [Chapter(0, "Transcript")]
    starts = find_boundaries(block_texts)
    all_tokens = [_tokens(t) for t in block_texts]
    chapters = []
    for i, s in enumerate(starts):
        e = starts[i + 1] if i + 1 < len(starts) else len(block_texts)
        text = " ".join(block_texts[s:e])
        title = None
        if mode.startswith("ollama:"):
            title = ollama_title(mode.split(":", 1)[1], text)
        chapters.append(Chapter(s, title or keyword_title(text, all_tokens)))
    return chapters
