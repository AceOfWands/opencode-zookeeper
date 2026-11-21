const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function inlineMarkdown(text: string): string {
  const placeholders: string[] = [];
  const placeholder = (html: string): string => {
    const index = placeholders.push(html) - 1;
    return `\u0000${index}\u0000`;
  };

  let rendered = text
    .replace(/`([^`\n]+)`/g, (_match, code: string) =>
      placeholder(`<code>${escapeHtml(code)}</code>`))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g,
      (_match, label: string, url: string) =>
        placeholder(`<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`));

  rendered = escapeHtml(rendered);

  rendered = rendered
    .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/__([^_\n]+)__/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>")
    .replace(/(^|[^_])_([^_\n]+)_/g, "$1<i>$2</i>");

  placeholders.forEach((html, index) => {
    rendered = rendered.replace(`\u0000${index}\u0000`, html);
  });
  return rendered;
}

export function renderTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const output: string[] = [];

  for (let index = 0; index < lines.length;) {
    const line = lines[index] ?? "";
    const fence = /^```([^\n`]*)$/.exec(line);
    if (fence) {
      const code: string[] = [];
      index++;
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) {
        code.push(lines[index] ?? "");
        index++;
      }
      if (index < lines.length) index++;
      output.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      output.push("");
      index++;
      continue;
    }

    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      output.push(`<b>${inlineMarkdown(heading[1] ?? "")}</b>`);
      index++;
      continue;
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      output.push("");
      index++;
      continue;
    }

    const blockquote = /^>\s?(.*)$/.exec(line);
    if (blockquote) {
      output.push(`<blockquote>${inlineMarkdown(blockquote[1] ?? "")}</blockquote>`);
      index++;
      continue;
    }

    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (unordered) {
      output.push(`• ${inlineMarkdown(unordered[1] ?? "")}`);
      index++;
      continue;
    }

    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (ordered) {
      const match = /^(\s*)(\d+)[.)]\s+(.+)$/.exec(line);
      output.push(`${match?.[2] ?? ""}. ${inlineMarkdown(match?.[3] ?? ordered[1] ?? "")}`);
      index++;
      continue;
    }

    output.push(inlineMarkdown(line));
    index++;
  }

  return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
