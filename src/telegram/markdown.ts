export const escapeHtml = (text: string): string =>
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

export const TELEGRAM_MESSAGE_MAX_LENGTH = 4096;

interface HtmlToken {
  text: string;
  visible: number;
}

const openingTagPattern = /^<([a-z][a-z0-9]*)(?:\s[^>]*)?>$/i;
const closingTagPattern = /^<\/([a-z][a-z0-9]*)>$/i;

function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const pattern = /<[^>\n]*>|&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);|[\s\S]/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html))) {
    const text = match[0];
    if (text.startsWith("<")) {
      tokens.push({ text, visible: 0 });
    } else if (text.startsWith("&") && text.endsWith(";")) {
      tokens.push({ text, visible: 1 });
    } else {
      for (const character of text) {
        tokens.push({ text: character, visible: 1 });
      }
    }
  }
  return tokens;
}

export function telegramVisibleLength(html: string): number {
  return tokenizeHtml(html).reduce((length, token) => length + token.visible, 0);
}

export function splitTelegramHtml(html: string, maxLength = TELEGRAM_MESSAGE_MAX_LENGTH): string[] {
  if (telegramVisibleLength(html) <= maxLength) return [html];

  const tokens = tokenizeHtml(html);
  const parts: string[] = [];
  let start = 0;
  let visible = 0;
  let carry = "";
  let openStack: Array<{ open: string; close: string }> = [];
  let candidates: Array<{ index: number; position: number; rank: number }> = [];
  const textBefore = (index: number): string =>
    tokens.slice(Math.max(start, index - 2), index)
      .filter(token => token.visible)
      .map(token => token.text)
      .join("");

  while (start < tokens.length) {
    visible = 0;
    candidates = [];
    let end = start;
    let overflow = false;

    for (; end < tokens.length; end++) {
      const token = tokens[end];
      if (!token) throw new Error("Missing Telegram HTML token");
      if (visible + token.visible > maxLength) {
        overflow = true;
        break;
      }
      visible += token.visible;

      if (token.visible) {
        const before = textBefore(end + 1);
        if (before.endsWith("\n\n")) {
          candidates.push({ index: end + 1, position: visible, rank: 3 });
        } else if (token.text === "\n") {
          candidates.push({ index: end + 1, position: visible, rank: 2 });
        } else if (/\s/.test(token.text)) {
          candidates.push({ index: end + 1, position: visible, rank: 1 });
        }
      }
    }

    if (!overflow) {
      end = tokens.length;
    } else if (candidates.length) {
      candidates.sort((a, b) => b.rank - a.rank || b.position - a.position);
      const preferred = candidates[0];
      end = preferred && preferred.position >= maxLength * 0.75
        ? preferred.index
        : end;
    }

    if (end <= start) end = start + 1;

    const stack = [...openStack];
    for (let index = start; index < end; index++) {
      const token = tokens[index];
      if (!token) throw new Error("Missing Telegram HTML token");
      if (!token.text.startsWith("<")) continue;
      const closing = closingTagPattern.exec(token.text);
      if (closing) {
        for (let stackIndex = stack.length - 1; stackIndex >= 0; stackIndex--) {
          if (stack[stackIndex]?.close === token.text) {
            stack.splice(stackIndex, 1);
            break;
          }
        }
      } else {
        const opening = openingTagPattern.exec(token.text);
        if (opening) {
          const name = opening[1]?.toLowerCase();
          if (name) stack.push({ open: token.text, close: `</${name}>` });
        }
      }
    }

    openStack = [...stack];
    const left = carry + tokens.slice(start, end).map(token => token.text).join("");
    const closing = [...stack].reverse().map(tag => tag.close).join("");
    parts.push(left + closing);

    carry = stack.map(tag => tag.open).join("");
    start = end;
  }

  return parts;
}

export function splitTelegramText(text: string, maxLength = TELEGRAM_MESSAGE_MAX_LENGTH): string[] {
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text ? [text] : [];
  const parts: string[] = [];
  let start = 0;

  while (start < characters.length) {
    if (characters.length - start <= maxLength) {
      parts.push(characters.slice(start).join(""));
      break;
    }

    const window = characters.slice(start, start + maxLength);
    let end = window.length;
    const joined = window.join("");
    const paragraph = joined.lastIndexOf("\n\n");
    const line = joined.lastIndexOf("\n");
    const whitespace = [...joined].map((character, index) => /\s/.test(character) ? index + 1 : 0)
      .filter(Boolean)
      .pop();

    if (paragraph >= 0 && paragraph + 2 >= maxLength * 0.75) end = paragraph + 2;
    else if (line >= 0 && line + 1 >= maxLength * 0.75) end = line + 1;
    else if (whitespace && whitespace >= maxLength * 0.75) end = whitespace;

    parts.push(characters.slice(start, start + end).join(""));
    start += end;
  }

  return parts;
}

export function splitTelegramMarkdown(
  markdown: string,
  maxLength = TELEGRAM_MESSAGE_MAX_LENGTH
): string[] {
  return splitTelegramHtml(renderTelegramHtml(markdown), maxLength);
}
