/**
 * Jira's wiki markup and the Markdown the rest of T3 Code reads and writes. Covers headings, bold,
 * italic, inline code, code blocks, links, bullet and numbered lists, and block quotes; anything
 * else, such as `{panel}` macros and tables, passes through unchanged.
 */

const HOLD = "\u0000";

/** Swaps matches for tokens that no later rule touches, and puts them back at the end. */
function stash() {
  const held: string[] = [];
  return {
    hold: (text: string) => `${HOLD}${held.push(text) - 1}${HOLD}`,
    release: (text: string) =>
      text.replace(
        new RegExp(`${HOLD}(\\d+)${HOLD}`, "g"),
        (_, index: string) => held[Number(index)]!,
      ),
  };
}

const URL_TEXT = /https?:\/\/[^\s\]|)>]+/g;
const BOLD_WIKI = /(^|[^\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g;
const ITALIC_WIKI = /(^|[^\w])_(?=\S)([^_\n]+?)(?<=\S)_(?![\w])/g;
const ITALIC_MD = /(^|[^\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g;

export function wikiToMarkdown(wiki: string): string {
  const { hold, release } = stash();
  let text = wiki.replaceAll("\r\n", "\n");
  text = text.replace(
    /(?<!\{)\{(?:code(?::([^}|]*)[^}]*)?|noformat[^}]*)\}\n?([\s\S]*?)\n?\{(?:code|noformat)\}/g,
    (_, language: string | undefined, code: string) =>
      hold(`\`\`\`${language?.trim() ?? ""}\n${code}\n\`\`\``),
  );
  text = text.replace(/\{\{([^}\n]+)\}\}/g, (_, code: string) => hold(`\`${code}\``));
  text = text.replace(/\[([^\]|\n]+)\|(https?:\/\/[^\]\s]+|mailto:[^\]\s]+)\]/g, (_, label, url) =>
    hold(`[${label}](${url})`),
  );
  text = text.replace(/\[(https?:\/\/[^\]\s]+)\]/g, (_, url) => hold(`<${url}>`));
  text = text.replace(URL_TEXT, hold);
  return release(
    text
      .split("\n")
      .map((line) => {
        const heading = /^h([1-6])\.\s+(.*)$/.exec(line);
        if (heading !== null)
          return `${"#".repeat(Number(heading[1]))} ${inlineWikiToMarkdown(heading[2]!)}`;
        const item = /^([*#]+)\s+(.*)$/.exec(line);
        if (item !== null) {
          const [, markers, content] = item;
          const marker = markers!.endsWith("#") ? "1." : "-";
          return `${"   ".repeat(markers!.length - 1)}${marker} ${inlineWikiToMarkdown(content!)}`;
        }
        const quote = /^bq\.\s+(.*)$/.exec(line);
        if (quote !== null) return `> ${inlineWikiToMarkdown(quote[1]!)}`;
        return inlineWikiToMarkdown(line);
      })
      .join("\n"),
  );
}

function inlineWikiToMarkdown(text: string): string {
  return text.replace(BOLD_WIKI, "$1**$2**").replace(ITALIC_WIKI, "$1*$2*");
}

export function markdownToWiki(markdown: string): string {
  const { hold, release } = stash();
  let text = markdown.replaceAll("\r\n", "\n");
  text = text.replace(
    /^```([^\n`]*)\n([\s\S]*?)\n?```[ \t]*$/gm,
    (_, language: string, code: string) =>
      hold(`{code${language.trim() === "" ? "" : `:${language.trim()}`}}\n${code}\n{code}`),
  );
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`{{${code}}}`));
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, url) => hold(`[${label}|${url}]`));
  text = text.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => hold(`[${url}]`));
  text = text.replace(URL_TEXT, hold);
  const levels: Array<{ indent: number; marker: string }> = [];
  const nest = (indent: number, marker: string) => {
    while (levels.length > 0 && levels.at(-1)!.indent > indent) levels.pop();
    if (levels.length === 0 || levels.at(-1)!.indent < indent) levels.push({ indent, marker });
    else levels[levels.length - 1] = { indent, marker };
    return levels.map((level) => level.marker).join("");
  };
  return release(
    text
      .split("\n")
      .map((line) => {
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        const item = /^([ \t]*)(?:([-*+])|\d+[.)])\s+(.*)$/.exec(line);
        const quote = /^>\s?(.*)$/.exec(line);
        if (item === null && line.trim() !== "") levels.length = 0;
        if (heading !== null) return `h${heading[1]!.length}. ${inlineMarkdownToWiki(heading[2]!)}`;
        if (item !== null) {
          const indent = item[1]!.replaceAll("\t", "  ").length;
          return `${nest(indent, item[2] === undefined ? "#" : "*")} ${inlineMarkdownToWiki(item[3]!)}`;
        }
        if (quote !== null) return `bq. ${inlineMarkdownToWiki(quote[1]!)}`;
        return inlineMarkdownToWiki(line);
      })
      .join("\n"),
  );
}

/** Bold becomes a private marker first, so the single stars left are the italics. */
function inlineMarkdownToWiki(text: string): string {
  return text
    .replace(
      /\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g,
      (_, star, underscore) => `\u0001${star ?? underscore}\u0001`,
    )
    .replace(ITALIC_MD, "$1_$2_")
    .replaceAll("\u0001", "*");
}
