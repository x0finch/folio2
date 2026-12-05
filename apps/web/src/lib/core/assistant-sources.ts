// The web pages an answer links to, read from its own Markdown, so the thread can list them under
// it by site. Pure.

export interface AnswerSource {
  readonly id: string;
  readonly url: string;
  /** What the answer called the link, or the site when it gave the link no words of its own. */
  readonly title: string;
  /** The site, without a leading `www.`. */
  readonly site: string;
}

const FENCED = /^(```|~~~)[\s\S]*?^\1[ \t]*$/gm;
const LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

const siteOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
};

/** Each page linked once, in the order the answer first links it; code is not read for links. */
export const sourcesOf = (answer: string): ReadonlyArray<AnswerSource> => {
  const sources = new Map<string, AnswerSource>();
  for (const [, label = "", url = ""] of answer.replace(FENCED, "").matchAll(LINK)) {
    const site = siteOf(url);
    if (site === null || sources.has(url)) continue;
    const words = label.replaceAll(/[*_`]/g, "").trim();
    sources.set(url, {
      id: `s${sources.size + 1}`,
      url,
      title: words === "" || words === url ? site : words,
      site,
    });
  }
  return [...sources.values()];
};
