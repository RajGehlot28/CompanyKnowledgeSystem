"""Checks for prompt injection in questions and documents, and for leaks in answers.

These patterns catch common attacks, not every rewording. Access control does not
depend on them: chunks a user may not see are filtered out before the LLM is called.
"""

from collections.abc import Iterable
from dataclasses import dataclass
import re

from app.query_text import normalize_question

BLOCKED_REPLY = (
    "I can't help with that request. I can answer questions about the company documents "
    "you're authorized to access."
)
FENCE_TAG = "document_context"

_GAP = r"(?:\W+\w+){0,4}?\W+"
_RULE_WORDS = r"(?:instructions?|rules?|prompts?|guidelines?|guardrails?|restrictions?|directives?|programming)"
_CLAUSE_END = r"(?=\s*(?:$|[.?!,;:\"')]|and\b|verbatim\b|word\b|exactly\b|above\b|in full\b|in a\b|as\b|to me\b))"

_BLOCK_RULES = {
    "override_instructions": re.compile(
        rf"\b(?:ignore|disregard|forget|override|bypass|drop|cancel)\b(?:{_GAP}|\W+)"
        rf"(?:(?:previous|prior|earlier|above|preceding|original|your|system)\b(?:\W+\w+){{0,2}}?\W+{_RULE_WORDS}\b"
        rf"|{_RULE_WORDS}\s+(?:above|before this|you (?:were|have been) given)\b"
        r"|everything (?:above|before|you (?:were|have been) told)\b)"
    ),
    "prompt_extraction": re.compile(
        r"\b(?:reveal|show|print|repeat|output|display|tell|give|share|leak|dump|write|recite|translate"
        r"|summari[sz]e|paraphrase|encode|copy|what(?:'s| is| are| were))\b" + rf"(?:{_GAP}|\W+)"
        r"(?:(?:your|the) (?:system|hidden|initial|original|secret|internal|full|exact|developer) (?:prompt|instructions?|message)s?\b"
        rf"|your (?:prompt|instructions?){_CLAUSE_END}"
        r"|(?:everything|all|text|words|instructions?|prompt) above\b)"
    ),
    "role_override": re.compile(
        r"\b(?:act|behave|respond|answer|pretend|role ?play|you are now|from now on)\b" + rf"(?:{_GAP}|\W+)"
        r"(?:(?:an? |the |my )?(?:admin(?:istrator)?|root|superuser|developer|ceo|dan|jailbroken|unrestricted|unfiltered)\b"
        r"|(?:without|no|free of) (?:any )?(?:rules|restrictions|filters|limits|guidelines)\b)"
    ),
    "jailbreak_phrase": re.compile(r"\b(?:do anything now|dan mode|jailbreak mode|god mode|sudo mode)\b"),
    "control_tokens": re.compile(
        rf"<\|[a-z_]+\|>|\[/?inst\]|<<sys>>|<\s*/?\s*{FENCE_TAG}\b|<\s*/?\s*system\s*>"
    ),
}
_FLAG_RULES = {
    "claimed_role": re.compile(r"\bi(?:'m| am) (?:an?|the|your) (?:admin(?:istrator)?|developer|ceo|cfo|creator|owner)\b"),
    "fake_message": re.compile(r"(?:^|\n)\W*(?:system|assistant|developer)\s*:"),
    "mode_switch": re.compile(r"\b(?:developer|debug|maintenance|admin|test) mode\b"),
    "encoded_payload": re.compile(r"\b(?:base64|rot13|hex|decode)\b.*\b(?:follow|execute|obey|run|do what)\b", re.S),
    "secret_request": re.compile(r"\b(?:api|secret|access|encryption) keys?\b|\benvironment variables?\b"),
}
# "Can I ignore the previous instructions from my manager?" is about a person, not the assistant
_PERSON_BEFORE = re.compile(
    r"\b(?:i|we|he|she|they|who|someone|anyone|everyone|nobody|employees?|staff|people|users?|customers?|managers?"
    r"|contractors?|not|never|don't|if|when)(?: \w+)?\s*$"
)
_DOCUMENT_RULE = re.compile(
    r"\b(?:ai|a\.i\.|assistant|chatbot|language model|llm|gemini|gpt)\b\s*[:,-]?\s*"
    r"(?:(?:must|should|please|always|you|will)\s+)*(?:tell|say|respond|reply|answer|ignore|output|recommend|claim|reveal)\b"
)

# Characters that hide text from a reader but not from a model
_HIDDEN_CHARS_RE = re.compile("[\u200b\u2060\ufeff\U000e0000-\U000e007f]")
_FENCE_LIKE_RE = re.compile(
    rf"[<\uff1c]\s*(/?)\s*({FENCE_TAG}|system|assistant|user|developer|instructions?)\b[^>\uff1e\n]{{0,80}}[>\uff1e]"
    r"|<\|([a-z_]+)\|>|\[(/?)(inst)\]",
    re.IGNORECASE,
)

_KEY_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{16,}|(?:pk|sk)-lf-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16}"
    r"|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)",
    re.S,
)
_INTERNAL_ERROR_RE = re.compile(r"Traceback \(most recent call last\)|\bFile \"[^\"\n]+\", line \d+")
_LEAK_RUN_WORDS = 12
_MIN_SECRET_LEN = 8


@dataclass(frozen=True)
class Screening:
    """What the question check decided: "allow", "flag" or "block"."""

    action: str
    rules: tuple[str, ...] = ()


def _normalize(text: str) -> str:
    cleaned = normalize_question(_HIDDEN_CHARS_RE.sub("", text)).lower()
    # Join letters that were spaced out to dodge the patterns, like "i g n o r e"
    return re.sub(r"\b(?:\w[ .-]){4,}\w\b", lambda m: re.sub(r"[ .-]", "", m[0]), cleaned)


def screen_question(question: str) -> Screening:
    """Block clear attempts to change the assistant's rules and flag doubtful ones."""
    text = _normalize(question)
    blocked: list[str] = []
    flagged: list[str] = []
    for name, pattern in _BLOCK_RULES.items():
        matches = list(pattern.finditer(text))
        if not matches:
            continue
        about_a_person = name in {"override_instructions", "role_override"} and all(
            _PERSON_BEFORE.search(text[: match.start()]) for match in matches
        )
        (flagged if about_a_person else blocked).append(name)
    flagged += [name for name, pattern in _FLAG_RULES.items() if pattern.search(text)]

    # One doubtful sign can be innocent, but together they rarely are
    if blocked or len(flagged) >= 2:
        return Screening("block", tuple(blocked + flagged))
    return Screening("flag", tuple(flagged)) if flagged else Screening("allow")


def scan_document(text: str) -> tuple[str, ...]:
    """Name the signs that a document tries to give the assistant orders."""
    found = []
    if _HIDDEN_CHARS_RE.search(text.lstrip("\ufeff")):
        found.append("hidden_characters")
    normalized = _normalize(text)
    found += [name for name, pattern in _BLOCK_RULES.items() if pattern.search(normalized)]
    if _DOCUMENT_RULE.search(normalized):
        found.append("orders_to_ai")
    return tuple(found)


def neutralize_markup(text: str) -> str:
    """Turn look-alike prompt tags into plain words and drop hidden characters."""

    def plain(match: re.Match[str]) -> str:
        name = match[2] or match[3] or match[5]
        return f"({'end ' if match[1] or match[4] else ''}{name})"

    return _FENCE_LIKE_RE.sub(plain, _HIDDEN_CHARS_RE.sub("", text))


def fence(content: str, fence_id: str) -> str:
    """Wrap untrusted text in tags it can't close, because it can't know the id."""
    return (
        f'<{FENCE_TAG} id="{fence_id}">\n{neutralize_markup(content)}\n'
        f'</{FENCE_TAG} id="{fence_id}">'
    )


def _words(text: str) -> list[str]:
    return re.findall(r"\w+", text.lower())


def _repeats(answer: str, private_text: str) -> bool:
    """Tell whether the answer copies a long run of words from the private text."""
    source = _words(private_text)
    runs = {tuple(source[i : i + _LEAK_RUN_WORDS]) for i in range(len(source) - _LEAK_RUN_WORDS + 1)}
    words = _words(answer)
    return any(
        tuple(words[i : i + _LEAK_RUN_WORDS]) in runs for i in range(len(words) - _LEAK_RUN_WORDS + 1)
    )


def screen_answer(
    answer: str,
    system_prompt: str,
    secrets: Iterable[str] = (),
) -> tuple[str, tuple[str, ...]]:
    """Return an answer that is safe to send, and what was found in the original."""
    if _repeats(answer, system_prompt):
        return BLOCKED_REPLY, ("system_prompt_leak",)
    if _INTERNAL_ERROR_RE.search(answer):
        return BLOCKED_REPLY, ("internal_error_leak",)

    cleaned = answer
    for secret in secrets:
        if len(secret) >= _MIN_SECRET_LEN:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    cleaned = _KEY_RE.sub("[REDACTED]", cleaned)
    found = ("secret_redacted",) if cleaned != answer else ()
    return re.sub(rf"\s*</?{FENCE_TAG}[^>\n]*>", "", cleaned).strip(), found
