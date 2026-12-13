import re

CONTEXT_LIMIT = 512
_CORRECTIONS = {
    "went": "go",
    "saw": "see",
    "ate": "eat",
    "had": "have",
    "made": "make",
}
_PATTERN = re.compile(
    r"\bdid(?:\s+not|n['’]t)\s+(" + "|".join(_CORRECTIONS) + r")\b",
    re.IGNORECASE,
)


def correct_grammar(text: str | None) -> str:
    if not text:
        return "Say an English sentence, then ask me to check your grammar."
    match = _PATTERN.search(text[:CONTEXT_LIMIT])
    if match is None:
        return (
            "I only check a few verb forms after 'did not' or 'didn't'. "
            "Try a sentence such as 'I didn't went'."
        )
    verb = match[1].casefold()
    return (
        f"After 'did not' or 'didn't', use '{_CORRECTIONS[verb]}' instead of '{verb}'."
    )
