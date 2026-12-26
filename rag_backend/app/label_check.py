"""Checks that a priority or severity in an answer belongs to the figure next to it.

Models tend to merge a table of times by plan with a nearby sentence about
"Severity 1", which gives customers a promise the documents never made.
"""

from collections.abc import Sequence
import re

_LABEL_RE = re.compile(r"\b(?:(p)(?:riority)?|(s)ev(?:erity)?)[\s-]?([0-5])\b", re.IGNORECASE)
_FIGURE_RE = re.compile(
    r"\$\s?\d[\d,.]*\d|\b\d+(?:\.\d+)?\s?%"
    r"|\b\d+(?:\.\d+)?\s+(?:business\s+)?(?:second|minute|hour|day|week|month)s?\b",
    re.IGNORECASE,
)


def _labels(text: str) -> list[tuple[str, int, int]]:
    return [
        (f"{(m[1] or m[2]).upper()}{m[3]}", m.start(), m.end()) for m in _LABEL_RE.finditer(text)
    ]


def _figures(text: str) -> set[str]:
    return {re.sub(r"[\s,]+", " ", m[0].lower()).rstrip("s").strip() for m in _FIGURE_RE.finditer(text)}


def _supported_pairs(text: str) -> set[tuple[str, str]]:
    """Pair each label with the figures in its own row or sentence."""
    pairs: set[tuple[str, str]] = set()
    labels = _labels(text)
    for idx, (label, start, end) in enumerate(labels):
        # Same line before the label, then forward to the next label or blank line.
        # PDF tables put every cell on its own line, so a row can span several lines.
        line_start = text.rfind("\n", 0, start) + 1
        if idx > 0:
            line_start = max(line_start, labels[idx - 1][2])
        stop = labels[idx + 1][1] if idx + 1 < len(labels) else len(text)
        blank = re.search(r"\n\s*\n", text[end:stop])
        if blank:
            stop = end + blank.start()
        # "on-call for Sev-1" closing a cell says nothing about the cells after it
        starts_line = not text[text.rfind("\n", 0, start) + 1 : start].strip()
        ends_line = re.match(r"[^\S\n]*(?:\n|$)", text[end:])
        if ends_line and not starts_line:
            stop = end
        pairs.update((label, figure) for figure in _figures(text[line_start:stop]))
    return pairs


def find_unsupported_labels(answer: str, sources: Sequence[str]) -> list[tuple[str, str]]:
    """Return (label, figure) pairs an answer states that no source states."""
    supported = set().union(*(_supported_pairs(text) for text in sources))
    problems: list[tuple[str, str]] = []
    for line in re.split(r"\n+|(?<=[.!?])\s+", answer):
        # An answer may explain that a figure is not tied to the label
        if re.search(r"\b(?:not|no|n't)\b", line, re.IGNORECASE):
            continue
        for label in dict.fromkeys(name for name, _, _ in _labels(line)):
            for figure in sorted(_figures(line)):
                if (label, figure) not in supported:
                    problems.append((label, figure))
    return list(dict.fromkeys(problems))


def describe(problems: Sequence[tuple[str, str]]) -> str:
    """Word the problems for the correction prompt or the final answer."""
    by_label: dict[str, list[str]] = {}
    for label, figure in problems:
        unit = figure if figure[-1] in "%0123456789" or figure.startswith("1 ") else f"{figure}s"
        by_label.setdefault(label, []).append(unit)
    names = {"P": "P", "S": "Severity "}
    return " ".join(
        f"The documents do not link {', '.join(figures)} to {names[label[0]]}{label[1]}."
        for label, figures in by_label.items()
    )
