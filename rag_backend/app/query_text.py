"""Text clean-up shared by small-talk routing, query planning and retrieval."""

import re
import unicodedata

from app.config import COMPANY_NAME

_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "`": "'"})

_GREETING = r"(?:hi+|hy+|hey+|hello+|howdy|greetings|good (?:morning|afternoon|evening))(?: (?:there|team|bot|assistant|ai|everyone))?"
_IDENTITY = (
    r"(?:who(?: are|'re| r) (?:you|u)(?: exactly| really| again)?|what(?: are|'re| r) (?:you|u)"
    r"|what(?:'s| is|s) your name|what can (?:you|u) do(?: for (?:me|us))?"
    r"|how can (?:you|u) help(?: (?:me|us))?|tell me about yourself|introduce yourself|help)"
)
_GREETING_RE = re.compile(rf"{_GREETING}(?: {_GREETING})*(?: how(?: are|'re| r) (?:you|u)(?: today| doing)?)?")
_IDENTITY_RE = re.compile(
    rf"(?:{_GREETING} )*(?:(?:so|ok|okay|and) )?{_IDENTITY}(?: (?:and )?{_IDENTITY})*(?: please)?"
)
_THANKS_RE = re.compile(r"(?:thanks?(?: you)?(?: so much| a lot| very much)?|ty|thx|bye|goodbye)")

# Titles and terms that documents spell out in one place and shorten in another
_ABBREVIATIONS = {
    "SVP": "Senior Vice President",
    "EVP": "Executive Vice President",
    "VP": "Vice President",
    "CEO": "Chief Executive Officer",
    "CFO": "Chief Financial Officer",
    "COO": "Chief Operating Officer",
    "CTO": "Chief Technology Officer",
    "CMO": "Chief Marketing Officer",
    "CIO": "Chief Information Officer",
    "CISO": "Chief Information Security Officer",
    "PTO": "Paid Time Off",
    "PO": "Purchase Order",
}
_OTHER_FORM = {
    **{short.lower(): full for short, full in _ABBREVIATIONS.items()},
    **{full.lower(): short for short, full in _ABBREVIATIONS.items()},
}
_ABBREVIATION_RE = re.compile(
    r"\b("
    + "|".join(form.replace(" ", r"[\s-]+") for form in sorted(_OTHER_FORM, key=len, reverse=True))
    + r")(s?)\b",
    re.IGNORECASE,
)


def _company_name_re(name: str) -> re.Pattern[str]:
    """Match the full company name or its first words, but not emails and domains."""
    first, *rest = [re.escape(word) for word in name.split()]
    tail = ""
    for word in reversed(rest):
        tail = rf"(?:\s+{word}{tail})?"
    return re.compile(
        rf"(?<![\w@./-])(?:(?:at|for|in|of|within)\s+)?{first}{tail}(?:'s)?(?![\w@-]|\.\w)",
        re.IGNORECASE,
    )


_COMPANY_NAME_RE = _company_name_re(COMPANY_NAME)


def normalize_question(text: str) -> str:
    """Normalize Unicode forms, invisible characters, whitespace and wrapping quotes."""
    cleaned = unicodedata.normalize("NFKC", text).translate(_QUOTES)
    cleaned = "".join(ch for ch in cleaned if unicodedata.category(ch) != "Cf")
    cleaned = re.sub(r"[^\S\n]+", " ", cleaned).strip()
    if len(cleaned) > 1 and cleaned[0] == cleaned[-1] and cleaned[0] in "\"'":
        cleaned = cleaned[1:-1].strip()
    return cleaned


def small_talk_kind(message: str) -> str | None:
    """Return "identity", "greeting" or "thanks" when the whole message is small talk."""
    words = re.sub(r"[^\w']+", " ", normalize_question(message).lower()).strip(" '")
    for kind, pattern in (
        ("identity", _IDENTITY_RE),
        ("greeting", _GREETING_RE),
        ("thanks", _THANKS_RE),
    ):
        if pattern.fullmatch(words):
            return kind
    return None


def strip_company_name(query: str) -> str:
    """Drop the company name, which matches every document's title and nothing else."""
    return re.sub(r"\s+", " ", _COMPANY_NAME_RE.sub(" ", query)).strip()


def swap_abbreviations(query: str) -> str:
    """Rewrite "VP" as "Vice President" and the reverse, leaving qualifiers alone."""

    def other_form(match: re.Match[str]) -> str:
        key = re.sub(r"[\s-]+", " ", match[1].lower())
        return _OTHER_FORM[key] + match[2]

    return _ABBREVIATION_RE.sub(other_form, query)
