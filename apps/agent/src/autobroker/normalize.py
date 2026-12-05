"""Text normalization shared by the KB rows (`kb_doc.text_norm`) and the queries.

Proposal for the open decision in packages/kb/README.md: lowercase, Georgian letters
transliterated to Latin, punctuation removed, spaces collapsed. The row side and the query
side must use this same function, or trigram matching silently degrades.
"""
from __future__ import annotations

import re

_KA = {
    "ა": "a", "ბ": "b", "გ": "g", "დ": "d", "ე": "e", "ვ": "v", "ზ": "z", "თ": "t", "ი": "i",
    "კ": "k", "ლ": "l", "მ": "m", "ნ": "n", "ო": "o", "პ": "p", "ჟ": "zh", "რ": "r", "ს": "s",
    "ტ": "t", "უ": "u", "ფ": "p", "ქ": "k", "ღ": "gh", "ყ": "q", "შ": "sh", "ჩ": "ch", "ც": "ts",
    "ძ": "dz", "წ": "ts", "ჭ": "ch", "ხ": "kh", "ჯ": "j", "ჰ": "h",
}
_NON_WORD = re.compile(r"[^a-z0-9]+")


def normalize(text: str) -> str:
    out = "".join(_KA.get(ch, ch) for ch in text.lower())
    return _NON_WORD.sub(" ", out).strip()


def trigrams(text: str) -> set[str]:
    """Same shape as pg_trgm: each word padded with two leading and one trailing space."""
    grams: set[str] = set()
    for word in normalize(text).split():
        padded = f"  {word} "
        grams.update(padded[i : i + 3] for i in range(len(padded) - 2))
    return grams


def similarity(a: str, b: str) -> float:
    """pg_trgm similarity(): shared trigrams / all trigrams."""
    ta, tb = trigrams(a), trigrams(b)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


def word_similarity(needle: str, haystack: str) -> float:
    """How well `needle` appears inside `haystack` (best window of the same word count)."""
    n_words = normalize(needle).split()
    h_words = normalize(haystack).split()
    if not n_words or not h_words:
        return 0.0
    size = min(len(n_words), len(h_words))
    best = 0.0
    for i in range(len(h_words) - size + 1):
        best = max(best, similarity(" ".join(n_words), " ".join(h_words[i : i + size])))
    return best
