from __future__ import annotations

import re
from datetime import datetime

from .chapters import make_chapters

PARAGRAPH_GAP_S = 2.0
PARAGRAPH_MAX_CHARS = 600

_MD_SPECIAL = re.compile(r"([\\`*_{}\[\]<>#|])")


def hms(seconds: float) -> str:
    s = int(max(0, seconds))
    return f"{s // 3600:02d}:{(s % 3600) // 60:02d}:{s % 60:02d}"


def anchor(seconds: float) -> str:
    return "t-" + hms(seconds).replace(":", "-")


def escape(text: str) -> str:
    return _MD_SPECIAL.sub(r"\\\1", text)


def collect_pieces(session: dict):
    pieces = []
    failed = []

    for key in sorted(session["segments"], key=int):
        seg = session["segments"][key]

        if seg["status"] == "transcribed":
            pieces.extend(seg["pieces"])
        else:
            failed.append((seg["start_time"], seg["end_time"]))

    pieces.sort(key=lambda p: p["start"])
    return pieces, failed


def total_duration(session: dict) -> float:
    ends = [
        s["end_time"]
        for s in session["segments"].values()
    ]

    return max(
        [session.get("captured_seconds") or 0.0] + ends
    ) if ends else (session.get("captured_seconds") or 0.0)


def render(
    session: dict,
    model_name: str,
    chapters_mode: str = "basic",
    speaker_count: int = 1
) -> str:

    pieces, failed = collect_pieces(session)
    duration = total_duration(session)

    n_minutes = max(1, int((duration + 59) // 60))

    minutes = [[] for _ in range(n_minutes)]

    for p in pieces:
        index = min(n_minutes - 1, int(p["start"] // 60))
        minutes[index].append(p)

    block_texts = [
        " ".join(p["text"] for p in minute)
        for minute in minutes
    ]

    chapters = make_chapters(block_texts, chapters_mode)

    chapter_at = {
        c.start_minute: (i + 1, c.title)
        for i, c in enumerate(chapters)
    }

    title = session.get("title") or "Video Transcript"

    started = datetime.fromtimestamp(
        session.get("started_at") or session["created_at"]
    ).astimezone()

    language = session.get("language") or "Unknown"

    source = session.get("domain") or "Unknown"

    out = []

    # Simple title and metadata
    out.append(f"# {escape(title)}")
    out.append("")

    out.append(
        f"**Source:** {escape(source)} | "
        f"**Date:** {started.strftime('%Y-%m-%d')} | "
        f"**Duration:** {hms(duration)}"
    )

    out.append(
        f"**Language:** {escape(language)}"
    )

    out.append("")
    out.append("---")
    out.append("")

    if not pieces:
        out.append("*No speech was detected in this recording.*")
        out.append("")

    failed_minutes = {
        int(a // 60): (a, b)
        for a, b in failed
    }

    for m in range(n_minutes):

        # Chapter heading
        if m in chapter_at and pieces:
            num, chapter_title = chapter_at[m]

            out.append(
                f"## {num}. {escape(chapter_title)}"
            )
            out.append("")

        # Failed transcription
        if m in failed_minutes:
            a, b = failed_minutes[m]

            out.append(
                f"*Transcription unavailable: {hms(a)} - {hms(b)}*"
            )
            out.append("")

        if not minutes[m]:
            continue

        paragraph = []
        paragraph_speaker = None
        previous_end = None

        def flush():
            nonlocal paragraph, paragraph_speaker

            if not paragraph:
                return

            start_time = paragraph[0]["start"]

            timestamp = hms(start_time)
            timestamp_link = (
                f"[{timestamp}](#{anchor(start_time)})"
            )

            text = escape(" ".join(
                p["text"] for p in paragraph
            ))

            if speaker_count > 1 and paragraph_speaker is not None:
                speaker = f"**Speaker {paragraph_speaker}:** "
            else:
                speaker = ""

            out.append(
                f"**{timestamp_link}** {speaker}{text}"
            )

            out.append("")

            paragraph = []
            paragraph_speaker = None

        for p in minutes[m]:

            speaker = p.get("speaker")

            current_length = sum(
                len(x["text"]) for x in paragraph
            )

            new_paragraph = (
                (
                    speaker_count > 1
                    and speaker != paragraph_speaker
                    and paragraph
                )
                or (
                    previous_end is not None
                    and p["start"] - previous_end > PARAGRAPH_GAP_S
                )
                or (
                    current_length > PARAGRAPH_MAX_CHARS
                    and paragraph
                    and paragraph[-1]["text"].rstrip().endswith(
                        (".", "?", "!")
                    )
                )
            )

            if new_paragraph:
                flush()

            if not paragraph:
                paragraph_speaker = speaker

            paragraph.append(p)
            previous_end = p["end"]

        flush()

    out.append("---")
    out.append("")
    out.append("*Transcript generated locally.*")
    out.append("")

    return "\n".join(out)


def transcript_filename(session: dict) -> str:

    started = datetime.fromtimestamp(
        session.get("started_at") or session["created_at"]
    )

    slug = re.sub(
        r'[<>:"/\\|?*\x00-\x1f\s.]+',
        "-",
        session.get("title") or "transcript"
    ).strip("-_")[:60] or "transcript"

    return (
        f"{started.strftime('%Y-%m-%d_%H%M')}_{slug}.md"
    )