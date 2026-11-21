import { describe, expect, it } from "vitest";
import { renderTelegramHtml } from "../src/telegram/markdown.js";

describe("Telegram Markdown rendering", () => {
  it("renders headings, emphasis, links and inline code", () => {
    expect(renderTelegramHtml("# Title\n\n**Bold** and _italic_ with `code` and [docs](https://example.com)"))
      .toBe("<b>Title</b>\n\n<b>Bold</b> and <i>italic</i> with <code>code</code> and <a href=\"https://example.com\">docs</a>");
  });

  it("escapes HTML in text and code blocks", () => {
    expect(renderTelegramHtml("Use <tag> & `x < y`\n\n```html\n<div>&</div>\n```"))
      .toBe("Use &lt;tag&gt; &amp; <code>x &lt; y</code>\n\n<pre><code>&lt;div&gt;&amp;&lt;/div&gt;</code></pre>");
  });

  it("renders lists and blockquotes", () => {
    expect(renderTelegramHtml("> note\n\n- one\n- two\n\n1. first"))
      .toBe("<blockquote>note</blockquote>\n\n• one\n• two\n\n1. first");
  });
});
