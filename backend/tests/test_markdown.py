from datetime import datetime

from pvt_backend.chapters import find_boundaries, keyword_title, make_chapters
from pvt_backend.markdown import escape, hms, render, transcript_filename

TOPICS = {
    "photosynthesis": "Photosynthesis converts light energy. Chlorophyll in the chloroplast absorbs light. Photosynthesis produces glucose and oxygen from carbon dioxide.",
    "mitosis": "Mitosis divides the nucleus. Chromosomes align during metaphase. Mitosis ends with telophase and cytokinesis forming two daughter cells.",
    "genetics": "Genetics studies inheritance. Mendel crossed pea plants. Dominant and recessive alleles determine the phenotype and genotype ratios.",
}


def session_with(minute_texts, speakers=None):
    segs = {}
    for m, text in enumerate(minute_texts):
        idx = m + 1
        pieces = [{"start": m * 60 + 5.0, "end": m * 60 + 25.0, "text": text}] if text else []
        if speakers:
            for p in pieces:
                p["speaker"] = speakers[m]
        segs[str(idx)] = {"index": idx, "start_time": m * 60.0, "end_time": m * 60.0 + 60, "status": "transcribed", "pieces": pieces}
    return {"id": "x", "title": "Biology 101", "domain": "school.example", "created_at": datetime(2026, 12, 16, 10, 0).timestamp(),
            "started_at": datetime(2026, 12, 16, 10, 0).timestamp(), "language": "en", "segments": segs, "captured_seconds": len(minute_texts) * 60.0}


def test_hms_and_escape():
    assert hms(3725.9) == "01:02:05"
    assert escape("a*b_[c]<d>#") == "a\\*b\\_\\[c\\]\\<d\\>\\#"


def test_chapters_follow_topic_changes():
    blocks = [TOPICS["photosynthesis"]] * 4 + [TOPICS["mitosis"]] * 4 + [TOPICS["genetics"]] * 4
    assert find_boundaries(blocks) == [0, 4, 8]
    chapters = make_chapters(blocks)
    assert [c.start_minute for c in chapters] == [0, 4, 8]
    assert "Photosynthesis" in chapters[0].title and "Mitosis" in chapters[1].title


def test_short_transcript_has_single_chapter():
    assert find_boundaries([TOPICS["mitosis"], TOPICS["genetics"]]) == [0]


def test_keyword_title_ignores_stopwords():
    t = keyword_title("so we are going to talk about enzymes and enzymes catalyse reactions", [["enzymes"], ["other"]])
    assert t.startswith("Enzymes")


def test_render_structure_minutes_chapters_links():
    md = render(session_with([TOPICS["photosynthesis"]] * 4 + [TOPICS["mitosis"]] * 4), "faster-whisper small")
    assert md.startswith("---\ntitle: \"Biology 101\"")
    assert "## Contents" in md and "](#ch-1)" in md and "](#ch-2)" in md
    for m in range(8):
        t = f"00:{m:02d}:00"
        assert f'<a id="t-{t.replace(":", "-")}"></a>**[[{t}]](#t-{t.replace(":", "-")})**' in md
    assert md.index('<a id="ch-2"></a>') < md.index("[[00:04:00]]")
    assert "faster-whisper small" in md and "Speakers:** 1" in md


def test_render_speaker_labels_and_silence():
    md = render(session_with([TOPICS["mitosis"], "", TOPICS["genetics"]], speakers=[1, 1, 2]), "m", speaker_count=2)
    assert "**Speaker 1:** Mitosis" in md and "**Speaker 2:** Genetics" in md
    assert "*(no speech)*" in md and "2 (approximate)" in md


def test_paragraphs_split_on_pause_and_speaker():
    s = session_with([""])
    s["segments"]["1"]["pieces"] = [
        {"start": 0, "end": 3, "text": "First idea.", "speaker": 1},
        {"start": 3.2, "end": 6, "text": "Same paragraph.", "speaker": 1},
        {"start": 10, "end": 12, "text": "After a pause.", "speaker": 1},
        {"start": 12.1, "end": 14, "text": "Question from student?", "speaker": 2},
    ]
    md = render(s, "m", speaker_count=2)
    assert "**Speaker 1:** First idea. Same paragraph.\n\nAfter a pause.\n\n**Speaker 2:** Question from student?" in md


def test_empty_transcript():
    assert "No speech was detected" in render(session_with([""]), "m")


def test_markdown_injection_is_escaped():
    s = session_with(["<script>alert(1)</script> # heading [link](http://x)"])
    md = render(s, "m")
    assert "<script>" not in md and "\\# heading" in md and "\\[link\\]" in md


def test_filename_unicode_and_unsafe_chars():
    s = session_with([""])
    s["title"] = 'தமிழ் Lesson 3: "Intro"/<draft>?'
    name = transcript_filename(s)
    assert name.startswith("2026-12-16_1000_") and name.endswith(".md")
    assert not any(c in name for c in '<>:"/\\|?*'[1:]) and "தமிழ" in name


def test_collapse_repeats_removes_whisper_loops():
    from pvt_backend.transcriber import Piece, collapse_repeats

    ps = [Piece(0, 1, "Marker 65 seconds."), Piece(1, 2, "Marker 65 seconds."), Piece(2, 3, "marker 65 seconds"), Piece(3, 4, "Next point."), Piece(4, 5, "Marker 65 seconds.")]
    out = collapse_repeats(ps)
    assert [p.text for p in out] == ["Marker 65 seconds.", "Next point.", "Marker 65 seconds."]
    assert out[0].end == 3


def test_collapse_repeats_inside_one_piece():
    from pvt_backend.transcriber import Piece, collapse_repeats

    out = collapse_repeats([Piece(0, 60, "Marker 60 seconds. Marker 65 seconds. Marker 65 seconds. Marker 65 seconds. Then more.")])
    assert out[0].text == "Marker 60 seconds. Marker 65 seconds. Then more."


def test_collapse_repeated_clause_blocks():
    from pvt_backend.transcriber import _collapse_sentences

    assert _collapse_sentences("Marker 70 seconds, Marker 75 seconds, Marker 70 seconds, Marker 75 seconds.") == "Marker 70 seconds, Marker 75 seconds,"
    assert _collapse_sentences("No, no, I said yes.") == "No, no, I said yes."  # short natural repeat kept
