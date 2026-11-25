import { describe, expect, it } from "@effect/vitest";

import { markdownToWiki, wikiToMarkdown } from "./wikiMarkup.ts";

describe("wikiToMarkdown", () => {
  it("reads headings, emphasis, inline code and links", () => {
    expect(
      wikiToMarkdown(
        "h2. Plan\nSome *bold* and _italic_ text with {{code}} and [the docs|https://docs.example.com/a_b_c].\nsee [https://example.com/x]",
      ),
    ).toBe(
      "## Plan\nSome **bold** and *italic* text with `code` and [the docs](https://docs.example.com/a_b_c).\nsee <https://example.com/x>",
    );
  });

  it("reads nested bullet and numbered lists and block quotes", () => {
    expect(wikiToMarkdown("* one\n** two\n*# three\n# first\n## second\nbq. quoted *x*")).toBe(
      "- one\n   - two\n   1. three\n1. first\n   1. second\n> quoted **x**",
    );
  });

  it("keeps code blocks and snake_case untouched, with the language", () => {
    expect(
      wikiToMarkdown(
        "{code:java|title=A.java}\nint my_var = 1; // *not bold* h1. no\n{code}\nmy_var_name is fine\n{noformat}\n* raw\n{noformat}",
      ),
    ).toBe(
      "```java\nint my_var = 1; // *not bold* h1. no\n```\nmy_var_name is fine\n```\n* raw\n```",
    );
  });

  it("leaves macros it does not know as they are", () => {
    expect(wikiToMarkdown("{panel:title=Note}\nbody *bold*\n{panel}\n{color:red}x{color}")).toBe(
      "{panel:title=Note}\nbody **bold**\n{panel}\n{color:red}x{color}",
    );
  });
});

describe("markdownToWiki", () => {
  it("writes headings, emphasis, inline code and links", () => {
    expect(
      markdownToWiki(
        "## Plan\nSome **bold** and *italic* and __also bold__ with `code` and [the docs](https://docs.example.com/a_b_c).\n<https://example.com/x>",
      ),
    ).toBe(
      "h2. Plan\nSome *bold* and _italic_ and *also bold* with {{code}} and [the docs|https://docs.example.com/a_b_c].\n[https://example.com/x]",
    );
  });

  it("writes nested lists by indentation and block quotes", () => {
    expect(markdownToWiki("- one\n  - two\n    1. three\n1. first\n   - second\n> quoted")).toBe(
      "* one\n** two\n**# three\n# first\n#* second\nbq. quoted",
    );
  });

  it("writes fenced blocks as code macros and leaves their contents alone", () => {
    expect(markdownToWiki("```ts\nconst a = **b**; # not a heading\n```\n\n```\nplain\n```")).toBe(
      "{code:ts}\nconst a = **b**; # not a heading\n{code}\n\n{code}\nplain\n{code}",
    );
  });

  it("keeps Jira macros verbatim", () => {
    expect(markdownToWiki("{panel:title=Note}\nbody **bold**\n{panel}")).toBe(
      "{panel:title=Note}\nbody *bold*\n{panel}",
    );
  });

  it("round-trips what a person writes", () => {
    const markdown =
      "# Title\n\nA **bold** move with `code`.\n\n- one\n  - two\n1. step\n\n```js\nlet a_b = 1;\n```";
    expect(wikiToMarkdown(markdownToWiki(markdown))).toBe(
      "# Title\n\nA **bold** move with `code`.\n\n- one\n   - two\n1. step\n\n```js\nlet a_b = 1;\n```",
    );
  });
});
