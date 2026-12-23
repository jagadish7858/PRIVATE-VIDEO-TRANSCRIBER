"""Approximate local speaker labelling.

How it works without keeping audio:
    1. While each segment is transcribed (and before its WAV is deleted) a compact voice
       fingerprint is computed for every spoken piece: mean and spread of the log-mel
       spectrum (80 numbers). Only these numbers are kept, never the audio.
    2. When the session is finalised, fingerprints are standardised and clustered with
       k-means (k = 2..6); the number of speakers is chosen by silhouette score, and a
       single speaker is assumed when no clustering is clearly better.

This is a lightweight, dependency-free approach (numpy only). It separates clearly
different voices (e.g. lecturer vs. student, male vs. female) well, but it is not a
full neural diarisation system: similar voices may be merged and noisy audio may split
one speaker. Labels are therefore marked "approximate" in the transcript.
"""

from __future__ import annotations

import numpy as np

SR = 16000
N_FFT = 512
WIN = 400  # 25 ms
HOP = 160  # 10 ms
N_MELS = 40
MIN_SECONDS = 0.8  # shorter pieces inherit a neighbour's label
SILHOUETTE_THRESHOLD = 0.25
MIN_PIECES = 8  # fewer voiced pieces than this: too little evidence, one speaker
MIN_CLUSTER_SHARE = 0.15  # a "speaker" must have at least this share of pieces


def _mel_filterbank() -> np.ndarray:
    def hz_to_mel(f):
        return 2595.0 * np.log10(1.0 + f / 700.0)

    def mel_to_hz(m):
        return 700.0 * (10 ** (m / 2595.0) - 1.0)

    mels = np.linspace(hz_to_mel(80.0), hz_to_mel(7600.0), N_MELS + 2)
    bins = np.floor((N_FFT + 1) * mel_to_hz(mels) / SR).astype(int)
    fb = np.zeros((N_MELS, N_FFT // 2 + 1))
    for i in range(1, N_MELS + 1):
        left, center, right = bins[i - 1], bins[i], bins[i + 1]
        for k in range(left, center):
            fb[i - 1, k] = (k - left) / max(1, center - left)
        for k in range(center, right):
            fb[i - 1, k] = (right - k) / max(1, right - center)
    return fb


_FB = _mel_filterbank()
_WINDOW = np.hamming(WIN)


def embed(audio: np.ndarray, start: float, end: float) -> list[float] | None:
    """Voice fingerprint for audio[start:end] (seconds), or None if too short/silent."""
    a = audio[int(max(0, start) * SR) : int(max(0, end) * SR)]
    if len(a) < SR * 0.4:
        return None
    n = 1 + (len(a) - WIN) // HOP
    idx = np.arange(WIN)[None, :] + HOP * np.arange(n)[:, None]
    frames = a[idx] * _WINDOW
    power = np.abs(np.fft.rfft(frames, N_FFT)) ** 2
    energy = power.sum(axis=1)
    if energy.max() <= 1e-10:
        return None
    voiced = energy > energy.max() * 10 ** (-35 / 10)  # frames within 35 dB of the loudest
    if voiced.sum() < 20:
        return None
    logmel = np.log(power[voiced] @ _FB.T + 1e-10)
    return np.concatenate([logmel.mean(axis=0), logmel.std(axis=0)]).round(4).tolist()


def _kmeans(x: np.ndarray, k: int, rng: np.random.Generator, iters: int = 50) -> np.ndarray:
    centers = [x[rng.integers(len(x))]]
    for _ in range(1, k):  # k-means++ seeding
        d = np.min([((x - c) ** 2).sum(axis=1) for c in centers], axis=0)
        centers.append(x[rng.choice(len(x), p=d / d.sum())] if d.sum() > 0 else x[rng.integers(len(x))])
    c = np.array(centers)
    labels = np.zeros(len(x), dtype=int)
    for _ in range(iters):
        new = ((x[:, None, :] - c[None, :, :]) ** 2).sum(axis=2).argmin(axis=1)
        if np.array_equal(new, labels) and _ > 0:
            break
        labels = new
        for j in range(k):
            if (labels == j).any():
                c[j] = x[labels == j].mean(axis=0)
    return labels


def _silhouette(x: np.ndarray, labels: np.ndarray) -> float:
    k = labels.max() + 1
    if k < 2:
        return -1.0
    d = np.sqrt(((x[:, None, :] - x[None, :, :]) ** 2).sum(axis=2))
    s = np.zeros(len(x))
    for i in range(len(x)):
        same = labels == labels[i]
        if same.sum() <= 1:
            s[i] = 0.0
            continue
        a = d[i, same].sum() / (same.sum() - 1)
        b = min(d[i, labels == j].mean() for j in range(k) if j != labels[i] and (labels == j).any())
        s[i] = (b - a) / max(a, b)
    return float(s.mean())


def assign_speakers(pieces: list[dict], max_speakers: int = 6) -> int:
    """Sets piece['speaker'] (1-based, order of first appearance). Returns speaker count."""
    usable = [i for i, p in enumerate(pieces) if p.get("embedding") and (p["end"] - p["start"]) >= MIN_SECONDS]
    for p in pieces:
        p["speaker"] = 1
    if len(usable) < MIN_PIECES:
        return 1  # prefer no labels over wrong labels
    x = np.array([pieces[i]["embedding"] for i in usable], dtype=float)
    # subsample for very long sessions to keep silhouette cheap
    rng = np.random.default_rng(7)
    x = (x - x.mean(axis=0)) / (x.std(axis=0) + 1e-6)
    sample = np.arange(len(x)) if len(x) <= 800 else np.sort(rng.choice(len(x), 800, replace=False))
    best_k, best_score, best_labels = 1, SILHOUETTE_THRESHOLD, None
    for k in range(2, min(max_speakers, len(sample) - 1) + 1):
        labels = _kmeans(x[sample], k, rng)
        counts = np.bincount(labels, minlength=k)
        if counts.min() < max(3, MIN_CLUSTER_SHARE * len(labels)):
            continue
        score = _silhouette(x[sample], labels)
        if score > best_score + 0.02 * (k - 2):  # prefer fewer speakers unless clearly better
            best_k, best_score, best_labels = k, score, labels
    if best_labels is None:
        return 1
    centers = np.array([x[sample][best_labels == j].mean(axis=0) for j in range(best_k)])
    all_labels = ((x[:, None, :] - centers[None, :, :]) ** 2).sum(axis=2).argmin(axis=1)
    order: dict[int, int] = {}
    for lab in all_labels:
        order.setdefault(int(lab), len(order) + 1)
    for i, lab in zip(usable, all_labels):
        pieces[i]["speaker"] = order[int(lab)]
    # short / silent pieces take the previous labelled speaker
    last = None
    labelled = set(usable)
    for i, p in enumerate(pieces):
        if i in labelled:
            last = p["speaker"]
        elif last is not None:
            p["speaker"] = last
    return len(order)
