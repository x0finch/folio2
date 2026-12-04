// What a secret looks like, by shape rather than by name: key material and credentials. Each
// pattern's last group, when it has one, is the secret itself; otherwise the whole match is.
// Addresses, tx hashes and xpubs are public and the owner discusses them: 0x-hex, bech32 and pure
// base58 values are never secrets by shape alone, only when a secret's name stands before them.
const PUBLIC_VALUE = "0x[0-9a-f]{40}(?![0-9a-z])|(?:bc1|tb1)|[xyzt]pub";
const SECRET_SHAPES: ReadonlyArray<RegExp> = [
  // Bare long hex: key material, unless named as a transaction or hash just before it.
  /(?<![0-9a-z])(?<!\b(?:tx|txid|txn|hash|transaction)\b[^\n]{0,24})(?<!(?:交易|哈希)[^\n]{0,24})(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{32,}(?![0-9a-z])/dgi,
  // Base64-like: a character base58 lacks keeps addresses out; mixed case and digits keep words out.
  /(?<![\w+/=-])(?<!(?:https?:\/\/|www\.)\S*)(?!0x)(?=[\w+/-]*[0OIl+/_=-])(?=(?:[a-z\d+/_-]*[A-Z]){2})(?=(?:[A-Z\d+/_-]*[a-z]){2})(?=(?:[A-Za-z+/_-]*\d){3})[\w+/-]{24,}=*(?![\w+/=-])/dg,
  // A secret's bare name, then `=`, `:` or a space, then a value with a digit and a letter.
  new RegExp(
    String.raw`(?<![A-Za-z0-9_])(?:api[ _-]?key|apikey|secret|token|key|password|passphrase|passwd|pwd|密钥|密码|口令|私钥|令牌)(?![A-Za-z])\s*(?:[=:：]|is\b|是|为)?\s*((?!${PUBLIC_VALUE})(?=[^\s,;&'"]*\d)(?=[^\s,;&'"]*[A-Za-z])[^\s,;&'"]{6,})`,
    "dgi",
  ),
  /\b[xyzt]prv[1-9A-HJ-NP-Za-km-z]{50,}/dg,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj|or)?[-_]?[A-Za-z0-9_-]{16,}/dg,
  /\b(?:ghp|gho|ghu|ghs|github_pat|xox[abprs]|AKIA|ASIA)[A-Za-z0-9_-]{12,}/dg,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/dg,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/dg,
  /(?:\bpassword|\bpassphrase|\bpasscode|\bapi[ _-]?key|\bsecret[ _-]?key|\baccess[ _-]?token|\bauth[ _-]?token|密码|口令|私钥|助记词|密钥)\s*(?:is|was|=|:|：|是|为)\s*((?=\S*\d)\S{4,}|\S{8,})/dgi,
  // A long token a few words after a word that names a secret: "and secret s3cr3t…".
  /\b(?:api[ _-]?secret|secret(?:[ _-]?key)?|private[ _-]?key|api[ _-]?key|access[ _-]?token|auth[ _-]?token|bearer)\b[^\n]{0,40}?((?<![\w/+=-])(?!0x[0-9a-f]{40}\b|(?:bc1|tb1)|[xyzt]pub)(?=[A-Za-z0-9+/=_-]*\d)(?=[A-Za-z0-9+/=_-]*[A-Za-z])[A-Za-z0-9+/=_-]{16,})/dgi,
];
// BIP-39 words are 3 to 8 letters: a run of 12 to 24 of them is a seed phrase.
const SEED_WORDS = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/dg;
const ONLY_SEED_WORDS = /^(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}$/;
const SEED_CONTEXT = /seed|mnemonic|recovery phrase|secret phrase|助记词|种子/i;

/** What a removed secret leaves in a text, so whoever reads it knows something was there. */
export const SECRET_REMOVED = "[secret removed]";

/** Where the secrets in a text are, as [start, end) spans in order, never overlapping. */
const secretSpans = (text: string): ReadonlyArray<readonly [number, number]> => {
  const shapes =
    ONLY_SEED_WORDS.test(text.trim()) || SEED_CONTEXT.test(text)
      ? [...SECRET_SHAPES, SEED_WORDS]
      : SECRET_SHAPES;
  const found: Array<readonly [number, number]> = [];
  for (const shape of shapes) {
    for (const match of text.matchAll(shape)) {
      const span = match.indices?.at(-1) ?? match.indices?.[0];
      if (span !== undefined) found.push([span[0], span[1]]);
    }
  }
  const merged: Array<readonly [number, number]> = [];
  for (const [start, end] of found.toSorted((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1])
      merged[merged.length - 1] = [last[0], Math.max(last[1], end)];
    else merged.push([start, end]);
  }
  return merged;
};

/**
 * The text with every secret the check recognises replaced by `SECRET_REMOVED`, and how many were;
 * what a person pastes is cleaned this way before anything stores it.
 */
export const redactSecrets = (
  text: string,
): { readonly text: string; readonly removed: number } => {
  const spans = secretSpans(text);
  let redacted = text;
  for (const [start, end] of spans.toReversed())
    redacted = `${redacted.slice(0, start)}${SECRET_REMOVED}${redacted.slice(end)}`;
  return { text: redacted, removed: spans.length };
};

/** Why a text must not be kept because it holds a secret; undefined when it is safe to keep. */
export const secretProblem = (text: string): string | undefined =>
  secretSpans(text).length > 0
    ? "this looks like a secret (a key, a password, a token or a seed phrase); secrets are never kept. Keep at most that one exists, never its value"
    : undefined;
