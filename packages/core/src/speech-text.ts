const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const WORD_EDGE = /[\p{L}\p{N}]/u;
const SENTENCE_END = /[.!?;:,]$/u;
const TRAILING_TOKEN = /[\p{L}\p{N}'’]+$/u;
const LEADING_TOKEN = /^[\p{L}\p{N}'’]+/u;

// Common complete short words/users in spoken requests. Longer unknown tokens are treated as
// complete words when followed by a multi-character token; short unknown letter runs join as
// mid-word deltas ("sle"+"ep", "ti"+"mer").
const COMPLETE_SHORT_WORDS = new Set<string>([
  "a", "i", "am", "an", "as", "at", "be", "by", "do", "go", "he", "if", "in", "is", "it", "me", "my",
  "no", "of", "oh", "ok", "on", "or", "so", "to", "up", "us", "we", "all", "and", "any", "are", "bad",
  "but", "can", "did", "don't", "eat", "far", "few", "for", "get", "got", "had", "has", "her", "him",
  "his", "how", "its", "let", "may", "new", "not", "now", "off", "old", "one", "our", "out", "own",
  "put", "run", "say", "see", "she", "six", "ten", "the", "two", "too", "use", "was", "way", "who", "why",
  "yes", "yet", "you", "i'm", "i'd", "i'll", "we're", "can't", "won't", "two", "four", "five", "nine",
  "also", "area", "back", "been", "best", "body", "book", "both", "call", "came", "come", "each", "even",
  "ever", "face", "fact", "find", "from", "give", "good", "hand", "hard", "have", "here", "hour", "into",
  "just", "keep", "kind", "know", "land", "last", "late", "left", "life", "like", "line", "list", "long",
  "look", "made", "make", "many", "mean", "meet", "more", "most", "move", "much", "must", "name", "near",
  "need", "next", "none", "noon", "okay", "once", "only", "open", "over", "park", "part", "pass", "past",
  "plan", "play", "post", "pull", "push", "read", "real", "rest", "role", "room", "said", "same", "save",
  "says", "seen", "self", "send", "show", "side", "sign", "site", "some", "soon", "sort", "stop", "such",
  "sure", "take", "talk", "task", "tell", "than", "that", "them", "then", "they", "this", "time", "told",
  "took", "true", "turn", "unit", "upon", "used", "user", "very", "wait", "walk", "want", "warm", "wash",
  "ways", "week", "well", "went", "were", "what", "when", "will", "with", "word", "work", "year", "your",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty",
  "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand",
  "timer", "timers", "second", "seconds", "minute", "minutes", "hour", "hours", "set", "start", "sleep",
  "talking", "please", "hello", "world", "jarvis", "status", "coach", "english",
]);

function tokenKey(token: string): string {
  return token.replace(/’/gu, "'").toLowerCase();
}

/**
 * Append one transcript delta to the text already assembled in the same turn. Respects existing
 * spacing and punctuation, joins split numeric digits ("12" + "3"), keeps mid-word letter deltas
 * together ("sle"+"ep", "ti"+"mer"), and inserts a space only at a likely word boundary.
 * Trade-off: the short-word lexicon avoids breaking named mid-word deltas without a full
 * dictionary; provider deltas that already carry spaces remain byte-identical.
 */
export function appendSpeechFragment(previous: string, fragment: string): string {
  if (previous.length === 0 || fragment.length === 0) {
    return previous + fragment;
  }
  const before = previous[previous.length - 1] ?? "";
  const after = fragment[0] ?? "";
  if (!WORD_EDGE.test(before) && !SENTENCE_END.test(before)) {
    return previous + fragment;
  }
  if (!WORD_EDGE.test(after)) {
    return previous + fragment;
  }
  if (SENTENCE_END.test(before) && !WORD_CHARACTER.test(before)) {
    return `${previous} ${fragment}`;
  }
  const previousToken = TRAILING_TOKEN.exec(previous)?.[0];
  const nextToken = LEADING_TOKEN.exec(fragment)?.[0];
  if (previousToken === undefined || nextToken === undefined) {
    return previous + fragment;
  }
  const digitsPrev = /^\d+$/u.test(previousToken);
  const digitsNext = /^\d+$/u.test(nextToken);
  if (digitsPrev && digitsNext) {
    return previous + fragment;
  }
  if (digitsPrev || digitsNext) {
    return `${previous} ${fragment}`;
  }
  if (nextToken.length === 1) {
    return previous + fragment;
  }
  const key = tokenKey(previousToken);
  if (COMPLETE_SHORT_WORDS.has(key)) {
    return `${previous} ${fragment}`;
  }
  if (previousToken.length >= 5) {
    return nextToken.length <= 2 ? previous + fragment : `${previous} ${fragment}`;
  }
  return previous + fragment;
}
