import { describe, expect, it } from "vitest";
import {
  renderTelegramHtml,
  splitTelegramHtml,
  splitTelegramText,
  telegramVisibleLength
} from "../src/telegram/markdown.js";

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

  it("splits code blocks and bold text without losing wrappers or characters", () => {
    const code = splitTelegramHtml(`<pre><code>${"x".repeat(5000)}</code></pre>`);
    expect(code).toHaveLength(2);
    expect(code[0]?.endsWith("</code></pre>")).toBe(true);
    expect(code[1]?.startsWith("<pre><code>")).toBe(true);
    expect(code.every(part => telegramVisibleLength(part) <= 4096)).toBe(true);

    const bold = splitTelegramHtml(`<b>${"y".repeat(5000)}</b>`);
    expect(bold).toHaveLength(2);
    expect(bold[0]?.endsWith("</b>")).toBe(true);
    expect(bold[1]?.startsWith("<b>")).toBe(true);
  });

  it("counts HTML entities as one character and preserves Unicode text while splitting", () => {
    const html = `&lt;${"😀".repeat(5000)}&gt;`;
    const parts = splitTelegramHtml(html);
    expect(parts.every(part => telegramVisibleLength(part) <= 4096)).toBe(true);

    const raw = splitTelegramText("α".repeat(4097));
    expect(raw).toHaveLength(2);
    expect(raw.join("")).toBe("α".repeat(4097));
  });
});
