import { describe, expect, it } from "vitest";

import { htmlToPlainText } from "./html";

describe("htmlToPlainText", () => {
  it("does not double line breaks between paragraphs with source newlines", () => {
    const input = "<p>背景:xxx</p>\n\n<p>现状:yyy</p>\n\n<p>验证:zzz</p>";
    expect(htmlToPlainText(input)).toBe("背景:xxx\n\n现状:yyy\n\n验证:zzz");
  });

  it("adds a line break after paragraph endings", () => {
    expect(htmlToPlainText("<p>段落一</p><p>段落二</p>")).toBe("段落一\n段落二");
  });

  it("adds line breaks for divs and list items", () => {
    const input = "<div>内容A</div><div>内容B</div><ul><li>项1</li><li>项2</li></ul>";
    expect(htmlToPlainText(input)).toBe("内容A\n内容B\n项1\n项2");
  });

  it("converts br tags to a single newline", () => {
    expect(htmlToPlainText("<p>第一行<br />第二行<br/>第三行</p>")).toBe("第一行\n第二行\n第三行");
  });

  it("strips scripts, images and inline tags", () => {
    expect(
      htmlToPlainText(
        '<script>window.bad = true</script><p>点 <b>这里</b> 看 <img src="/x.png" alt="截图" /> 截图</p>',
      ),
    ).toBe("点 这里 看 [图片: 截图 - /x.png] 截图");
  });

  it("decodes common entities and trims whitespace", () => {
    expect(htmlToPlainText("  a &lt;b&gt; &amp; c&nbsp;&nbsp;d  ")).toBe("a <b> & c  d");
    expect(htmlToPlainText("&amp;nbsp; &amp;quot; &amp;#39;")).toBe("&nbsp; &quot; &#39;");
  });
});
