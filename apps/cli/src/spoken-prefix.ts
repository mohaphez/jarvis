export function withoutJarvisAddress(phrase: string): string {
  return phrase.replace(/^(?:hey,? )?jarvis[,.!]? +/u, "");
}
