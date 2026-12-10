import assert from "node:assert/strict";
import test from "node:test";
import {
  markdownToTelegramHtml,
  redactToken,
  splitMarkdownForTelegram,
  splitMessage,
} from "../telegram-client.js";

test("redactToken masks bot token occurrences", () => {
  assert.equal(
    redactToken("Failed calling bot12345:SECRET/getMe", "12345:SECRET"),
    "Failed calling bot[REDACTED]/getMe"
  );
});

test("markdownToTelegramHtml converts headings, lists, links, and code blocks", () => {
  const html = markdownToTelegramHtml(
    "# Title\n\n- item **one** with `code`\n\n```js\nconst a = 1 < 2;\n```"
  );
  assert.match(html, /<b>Title<\/b>/);
  assert.match(html, /• item <b>one<\/b> with <code>code<\/code>/);
  assert.match(
    html,
    /<pre><code class="language-js">const a = 1 &lt; 2;<\/code><\/pre>/
  );
});

test("splitMarkdownForTelegram keeps fenced code blocks balanced across chunks", () => {
  const md = "```python\n" + "print('hello')\n".repeat(30) + "```";
  const chunks = splitMarkdownForTelegram(md, 150);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const fences = chunk.match(/```/g) || [];
    assert.equal(fences.length % 2, 0);
  }
});

test("splitMessage breaks long text under limit", () => {
  const text = "word ".repeat(300);
  const chunks = splitMessage(text, 200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 200);
  }
});
