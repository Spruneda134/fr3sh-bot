const URL_PATTERN = /https?:\/\/\S+/g;
const URL_WEIGHT = 23;

// Mirrors X's weighting: most Latin/common punctuation counts 1, everything else (CJK, emoji) counts 2, URLs count 23.
function isSingleWeight(codePoint: number): boolean {
  return (codePoint >= 0 && codePoint <= 4351)
    || (codePoint >= 8192 && codePoint <= 8205)
    || (codePoint >= 8208 && codePoint <= 8223)
    || (codePoint >= 8242 && codePoint <= 8247);
}

export function weightedTweetLength(text: string): number {
  let urlWeight = 0;
  const withoutUrls = text.normalize("NFC").replace(URL_PATTERN, () => {
    urlWeight += URL_WEIGHT;
    return "";
  });
  let weight = urlWeight;
  for (const char of withoutUrls) weight += isSingleWeight(char.codePointAt(0)!) ? 1 : 2;
  return weight;
}

export const MAX_TWEET_WEIGHT = 280;
