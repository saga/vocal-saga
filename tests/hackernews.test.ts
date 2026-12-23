import { describe, it, expect, beforeEach } from 'vitest';
import { parseHTML } from 'linkedom';
import { extractBlocks, extractBlocksFromMarkedHtml } from '../lib/translate/blockExtractor';
import { clearSiteRuleCache } from '../lib/translate/blockExtractor/rules';

const HN_URL = 'https://news.ycombinator.com/item?id=50908326';

describe('Hacker News extraction', () => {
  beforeEach(() => {
    clearSiteRuleCache();
    document.body.innerHTML = '';
  });

  it('extracts div.toptext as one block without nested paragraph blocks', () => {
    document.body.innerHTML = `
      <table>
        <tr><td class="title"><span class="titleline"><a href="item?id=1">Ask HN: A story title</a></span></td></tr>
        <tr><td>
          <div class="toptext" style="margin-top:4px">First paragraph of the story body.<p>Second paragraph with more detail.</p><p>Third paragraph closing it out.</p></div>
        </td></tr>
        <tr><td>
          <div class="comment"><div class="commtext c00">Short comment body with enough text to translate.<p>Second paragraph of that comment.</p></div><div class="reply"><p><font size="1"><u><a href="reply?id=1">reply</a></u></font></p></div></div>
        </td></tr>
      </table>
    `;

    const blocks = extractBlocks(document, HN_URL);
    const toptextBlocks = blocks.filter((b) => b.text.includes('First paragraph of the story body'));
    expect(toptextBlocks).toHaveLength(1);
    expect(toptextBlocks[0]!.text).toBe(
      'First paragraph of the story body.\n\nSecond paragraph with more detail.\n\nThird paragraph closing it out.',
    );
    expect(blocks.some((b) => b.text === 'Second paragraph with more detail.')).toBe(false);
    expect(blocks.some((b) => b.text.startsWith('Short comment body'))).toBe(true);
    expect(blocks).toHaveLength(3);
  });

  it('does not extract nested child blocks for a container with direct text and block children', () => {
    document.body.innerHTML = `
      <main>
        <div class="story-body">Intro line with enough text to translate.<p>Second paragraph of the same block.</p></div>
      </main>
    `;

    const blocks = extractBlocks(document, 'https://example.com/article');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toContain('Intro line with enough text to translate.');
    expect(blocks[0]!.text).toContain('Second paragraph of the same block.');
  });

  it('preserves <br> line breaks and paragraph breaks inside HN comments', () => {
    document.body.innerHTML = `
      <table>
        <tr><td>
          <div class="comment"><div class="commtext c00">Intro paragraph with enough text to translate.<p>Second paragraph first line<br>second line of the same paragraph<br><br>third line after blank break.</p></div></div>
        </td></tr>
      </table>
    `;

    const blocks = extractBlocks(document, HN_URL);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toBe(
      'Intro paragraph with enough text to translate.\n\nSecond paragraph first line\nsecond line of the same paragraph\n\nthird line after blank break.',
    );
  });

  it('reconciles client block snapshot for marked HN HTML', () => {
    const { document: doc } = parseHTML(`
      <div class="toptext" data-fanyi-block-id="b1">First paragraph.<p>Second paragraph.</p></div>
      <div class="commtext c00" data-fanyi-block-id="b2">Comment body text.</div>
    `) as unknown as { document: Document };

    const blocks = extractBlocksFromMarkedHtml(doc, [
      { id: 'b1', tag: 'div', text: 'First paragraph.\n\nSecond paragraph.' },
      { id: 'b2', tag: 'div', text: 'Comment body text.' },
    ]);
    expect(blocks).not.toBeNull();
    expect(blocks).toHaveLength(2);
    expect(blocks![0]!.text).toBe('First paragraph.\n\nSecond paragraph.');
  });
});
