import { describe, it, expect, beforeEach } from 'vitest';
import {
  prepareDocument,
  extractFromDataIsland,
  expandRootForHeader,
  applyGlobalNoiseFromUrl,
  markGlobalNoise,
} from '../lib/translate/contentHelper';
import { matchSiteRule } from '../lib/translate/rules';
import { buildNodeMap } from '../lib/translate/blockExtractor';
import { parseHTML } from 'linkedom';

function setupHTML(html: string): Document {
  document.body.innerHTML = html;
  return document;
}

describe('prepareDocument', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('aggregates sibling content regions on multi-section pages', () => {
    document.body.innerHTML = `
      <nav>Site navigation and unrelated links</nav>
      <main>
        <section>
          <h2>Climate Change</h2>
          <p>European countries that experienced the recent heatwave cited climate change as a major public concern across the region.</p>
        </section>
        <section>
          <h2>Rising Authoritarianism</h2>
          <p>Respondents in several countries are increasingly concerned about authoritarianism and the weakening of democratic institutions.</p>
        </section>
        <aside>Unrelated sidebar promotions and account links.</aside>
      </main>
      <footer>Site footer boilerplate</footer>
    `;

    const { blocks, fullText } = prepareDocument(document, 'https://example.com/results');

    expect(fullText).toContain('Climate Change');
    expect(fullText).toContain('Rising Authoritarianism');
    expect(fullText).toContain('weakening of democratic institutions');
    expect(fullText).not.toContain('Site navigation');
    expect(fullText).not.toContain('Unrelated sidebar');
    expect(fullText).not.toContain('Site footer boilerplate');
    expect(blocks.length).toBeGreaterThan(3);
  });

  it('should use article element as root when present', () => {
    document.body.innerHTML = `
      <nav>Navigation content</nav>
      <article>
        <h1>Article Title</h1>
        <p>Article paragraph one.</p>
        <p>Article paragraph two.</p>
      </article>
      <footer>Footer content</footer>
    `;

    const { blocks, fullText } = prepareDocument(document, "https://example.com/test");

    // 应该只提取 article 内的内容
    expect(fullText).toContain('Article Title');
    expect(fullText).toContain('Article paragraph one');
    expect(fullText).toContain('Article paragraph two');
    expect(fullText).not.toContain('Navigation content');
    expect(fullText).not.toContain('Footer content');
    expect(blocks.length).toBeGreaterThan(0);
  });


  it('should use main element when available', () => {
    document.body.innerHTML = `
      <header>Header</header>
      <main>
        <h1>Main Element Content</h1>
        <p>Paragraph in main.</p>
      </main>
    `;

    const { fullText } = prepareDocument(document, "https://example.com/test");

    expect(fullText).toContain('Main Element Content');
    expect(fullText).not.toContain('Header');
  });

  it('should use class-based article container', () => {
    document.body.innerHTML = `
      <div class="article-content">
        <h1>Class Article</h1>
        <p>Content here.</p>
      </div>
    `;

    const { fullText } = prepareDocument(document, "https://example.com/test");

    expect(fullText).toContain('Class Article');
    expect(fullText).toContain('Content here');
  });

  it('should fallback to body when no article container found', () => {
    document.body.innerHTML = `
      <div>
        <h1>Plain Page</h1>
        <p>Some content.</p>
      </div>
    `;

    const { fullText } = prepareDocument(document, "https://example.com/test");

    expect(fullText).toContain('Plain Page');
    expect(fullText).toContain('Some content');
  });


  it('should keep <article> root when heading lives outside .article-body (bankingdive-style)', () => {
    // bankingdive.com 用 <article> 包裹整页：标题在 .first-page-pdf，
    // 正文在 .article-body。如果直接用 .article-body 作为范围，会把
    // 标题丢掉；如果直接用 <article>，分享菜单/署名等噪声又会污染
    // chunk。当前策略：保留 <article>，但 SKIP_CLASS_PATTERNS 会
    // 过滤掉 share-menu / byline / branding 等，标题和正文都进翻译。
    document.body.innerHTML = `
      <article>
        <div class="first-page-pdf">
          <h1>Page wrapper title (should be translated)</h1>
          <ul class="social-icon-list--inner">
            <li>Copy link (should be filtered)</li>
            <li>Email (should be filtered)</li>
          </ul>
        </div>
        <div class="row">
          <div class="article-body">
            <p>Real article body paragraph one.</p>
            <p>Real article body paragraph two.</p>
          </div>
        </div>
      </article>
    `;

    const { fullText } = prepareDocument(document, "https://example.com/test");

    expect(fullText).toContain('Page wrapper title (should be translated)');
    expect(fullText).toContain('Real article body paragraph one');
    expect(fullText).toContain('Real article body paragraph two');
    expect(fullText).not.toContain('Copy link (should be filtered)');
    expect(fullText).not.toContain('Email (should be filtered)');
  });

  it('should refine to .article-body when heading is inside it (generic CMS)', () => {
    // Generic CMS 把 <article> 标题和正文都放在 .article-body 内时，
    // 仍然下钻到 .article-body 减少噪声。
    document.body.innerHTML = `
      <article>
        <div class="row">
          <div class="article-body">
            <h1>Real article heading</h1>
            <p>Real article body paragraph one.</p>
            <p>Real article body paragraph two.</p>
          </div>
        </div>
      </article>
    `;

    const { fullText } = prepareDocument(document, "https://example.com/test");

    expect(fullText).toContain('Real article heading');
    expect(fullText).toContain('Real article body paragraph one');
  });


  it('should throw when no translatable content found', () => {
    document.body.innerHTML = '<div></div>';

    expect(() => prepareDocument(document, "https://example.com/test")).toThrow('No translatable content found');
  });

  // PDF.js viewer pages render content as <canvas> bitmaps via JavaScript.
  // Server-side fetches only the HTML shell (#viewer.pdfViewer), which has no
  // translatable text. The error should be specific and actionable.
  it('throws PDF.js-specific error for PDF.js viewer pages with no translatable content', () => {
    document.body.innerHTML = `
      <div id="outerContainer">
        <div id="mainContainer">
          <div class="toolbar"></div>
          <div id="viewerContainer">
            <div id="viewer" class="pdfViewer"></div>
          </div>
        </div>
      </div>
    `;

    expect(() => prepareDocument(document, "https://example.com/viewer.html")).toThrow('PDF.js viewer pages render content client-side');
  });


  it('should use .u-rich-text-blog for Webflow sites (claude.com)', () => {
    // claude.com/blog 使用 Webflow，文章内容在 .u-rich-text-blog.w-richtext 内
    document.body.innerHTML = `
      <nav>Navigation</nav>
      <div class="hero">Hero section</div>
      <div class="u-rich-text-blog u-margin-trim w-richtext">
        <h2>Types of skills</h2>
        <p>After cataloging all of our internal skills at Anthropic, we noticed they cluster into nine categories.</p>
        <h3>Research skills</h3>
        <p>Research skills help Claude find and synthesize information.</p>
      </div>
      <footer>Footer</footer>
    `;

    const { fullText } = prepareDocument(document, "https://claude.com/blog/test");

    expect(fullText).toContain('Types of skills');
    expect(fullText).toContain('After cataloging');
    expect(fullText).toContain('Research skills');
    expect(fullText).not.toContain('Navigation');
    expect(fullText).not.toContain('Hero section');
    expect(fullText).not.toContain('Footer');
  });



  it('should reach main.page_main through 7-layer nesting (claude.com real structure)', () => {
    // claude.com 真实 DOM：.u-rich-text-blog 到 main.page_main 有 7 层嵌套，
    // h1 在兄弟 section.hero_blog_post_wrap 内。
    // chooseBestRoot 必须向上扫描到含 h1 的 main.page_main，而非停在 3 层内的 .blog_post_wrap。
    document.body.innerHTML = `
      <main class="page_main">
        <section class="hero_blog_post_wrap u-section">
          <div class="hero_stories_heading_wrap">
            <h1>The advisor strategy: Give agents an intelligence boost</h1>
            <p>Pair Opus as an advisor with Sonnet or Haiku as an executor, and get near Opus-level intelligence in your agents at a fraction of the cost.</p>
          </div>
        </section>
        <section class="blog_post_section_wrap u-section u-zindex-2">
          <div class="blog_post_contain u-container">
            <div class="blog_post_component">
              <div class="blog_post_wrap u-grid-custom">
                <div class="blog_post_layout u-column-custom">
                  <div class="blog_post_content_wrap">
                    <div class="u-rich-text-blog u-margin-trim w-richtext">
                      <h2>Types of skills</h2>
                      <p>After cataloging all of our internal skills at Anthropic, we noticed they cluster into nine categories.</p>
                      <h3>Research skills</h3>
                      <p>Research skills help Claude find and synthesize information.</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
        <section class="blog_related_section_wrap u-section">
          <p>Related article link that should be filtered</p>
        </section>
      </main>
    `;

    const { fullText } = prepareDocument(document, 'https://claude.com/blog/the-advisor-strategy');

    // h1 标题必须进入翻译（在 hero section，不在 .u-rich-text-blog 内）
    expect(fullText).toContain('The advisor strategy');
    // 导语（第一段）必须进入翻译
    expect(fullText).toContain('Pair Opus as an advisor');
    // 正文也进入翻译
    expect(fullText).toContain('After cataloging');
    // 相关文章 class 是 LOW_PRIORITY（降权）非 SKIP，不在此断言范围
  });

  it('should keep <article> with h1 via h1 guard (openai.com real structure)', () => {
    // openai.com 真实 DOM：<article> 用 Tailwind CSS（class 含 @md:gap-16 等），
    // article 自带 h1。h1 守卫应直接返回 article，无需向上评分。
    // Tailwind class 的 : 和 [ 不应干扰选择。
    document.body.innerHTML = `
      <main class="@container relative z-1 outline-none">
        <article class="flex min-w-0 flex-col gap-12 @md:gap-16 mt-10">
          <div class="relative z-10 flex w-full flex-col gap-5 md:gap-6">
            <h1 class="text-h2 text-white-100 w-full text-balance">Introducing Sora</h1>
            <p>All videos on this page are directly generated by Sora without modification.</p>
          </div>
          <div class="prose prose-invert max-w-none">
            <p>Sora is a text-to-video model that understands the physical world in motion.</p>
            <p>It can create videos up to a minute long with high visual quality.</p>
            <h2>Capabilities</h2>
            <p>The model can generate complex scenes with multiple characters.</p>
          </div>
        </article>
      </main>
    `;

    const { fullText } = prepareDocument(document, 'https://openai.com/blog/sora/');

    // h1 标题进入翻译（h1 守卫保留 article）
    expect(fullText).toContain('Introducing Sora');
    // 导语进入翻译
    expect(fullText).toContain('directly generated by Sora');
    // 正文进入翻译
    expect(fullText).toContain('text-to-video model');
    expect(fullText).toContain('complex scenes');
  });

  it('should reach container with h1 when article.prose lacks h1 (tailwindcss.com real structure)', () => {
    // tailwindcss.com 真实 DOM：<article class="prose prose-blog"> 有正文但无 h1，
    // h1 在外的 hero div。article 和 h1 同在 DIV.grid 内。
    // chooseBestRoot 应向上找到含 h1 的 DIV.grid（类似 claude.com 但层级浅）。
    document.body.innerHTML = `
      <div class="text-gray-950 dark:text-white">
        <div class="grid grid-cols-1 xl:grid-cols-[22rem_2.5rem_auto]">
          <div class="mb-6 px-4 lg:px-2 xl:mb-16 relative">
            <h1 class="inline-block max-w-(--breakpoint-md) text-[2.5rem]">Tailwind CSS v4.0</h1>
          </div>
          <article class="prose prose-blog max-w-(--breakpoint-md)">
            <p>Holy shit it's actually done — we just tagged Tailwind CSS v4.0.</p>
            <p>This is the first major version of Tailwind CSS since the initial release.</p>
            <h2>What's new</h2>
            <p>A new high-performance build engine.</p>
            <p>Updated design tokens and CSS-first configuration.</p>
          </article>
        </div>
      </div>
    `;

    const { fullText } = prepareDocument(document, 'https://tailwindcss.com/blog/tailwindcss-v4');

    // h1 标题进入翻译（在 article 外，chooseBestRoot 向上找到含 h1 的 container）
    expect(fullText).toContain('Tailwind CSS v4.0');
    // 正文进入翻译
    expect(fullText).toContain("Holy shit it's actually done");
    expect(fullText).toContain('high-performance build engine');
  });

  it('should expand to include h1 title outside .entry-content (towardsdatascience-style)', () => {
    // towardsdatascience.com: .entry-content 不含标题，标题在 <main> 内但不在 .entry-content 内
    document.body.innerHTML = `
      <main class="wp-block-group">
        <div class="wp-block-group">
          <a href="/category">LLM Applications</a>
        </div>
        <h1 class="wp-block-post-title">When PyMuPDF Can't See the Table</h1>
        <div class="wp-block-tds-post-sub-heading">
          <p>Enterprise Document Intelligence [Vol.1 #5bis]</p>
        </div>
        <div class="entry-content wp-block-post-content">
          <p>This article is a parsing companion in Enterprise Document Intelligence.</p>
          <p>PyMuPDF (fitz) is fast, free, and exact on clean prose.</p>
        </div>
      </main>
    `;

    const { blocks, fullText } = prepareDocument(document, "https://towardsdatascience.com/test");

    // 标题应该被提取
    const titleBlock = blocks.find(b => b.tag === 'h1' && b.text.includes('PyMuPDF'));
    expect(titleBlock).toBeDefined();
    expect(titleBlock!.text).toContain('When PyMuPDF');

    // 副标题应该被提取
    const subtitleBlock = blocks.find(b => b.text.includes('Enterprise Document Intelligence'));
    expect(subtitleBlock).toBeDefined();

    // 正文应该被提取
    expect(fullText).toContain('parsing companion');
    expect(fullText).toContain('PyMuPDF (fitz)');
  });

  it('expands to sibling <header> when root lacks h1 (mitsloan.mit.edu real structure)', () => {
    // MIT Sloan 真实 DOM：
    //   <article>
    //     <header class="article_header">   ← h1 标题 + "What you'll learn" 摘要框在这里
    //       <h1>...</h1>
    //       <h2>What you'll learn</h2>
    //       <ul><li>...</li></ul>
    //     </header>
    //     <div class="article--body">       ← 被 content detector 选为 article root（含 h2 但无 h1）
    //       <p>正文...</p>
    //       <h2>How the study was conducted</h2>
    //     </div>
    //   </article>
    // h1 在「兄弟 <header>」里（不是 .article--body 的祖先），chooseBestRoot 向上找 h1 找不到，
    // 只能靠 Header Expansion（向前找含标题的兄弟 header）把 root 上溯到 <article>。
    // 修复前：.article--body 被选为 root，header 不在其内 → 标题与摘要框漏翻。
    document.body.innerHTML = `
      <article class="article">
        <header class="article_header">
          <h1>AI financial advice is surprisingly good — especially if you ask the right questions</h1>
          <div class="article_subheading">New research from MIT Sloan examines when AI outperforms human advisors.</div>
          <div class="article_learn">
            <h2>What you'll learn</h2>
            <ul>
              <li>Why AI advice beats humans in some studies</li>
              <li>How to phrase questions for better answers</li>
              <li>When to verify AI recommendations</li>
            </ul>
          </div>
        </header>
        <div class="article--body">
          <p>People are increasingly turning to AI for financial guidance.</p>
          <p>A new study from MIT Sloan finds the quality of advice depends heavily on the question.</p>
          <h2>How the study was conducted</h2>
          <p>Researchers recruited participants to compare AI and human recommendations.</p>
        </div>
      </article>
    `;

    const { blocks, fullText } = prepareDocument(document, "https://mitsloan.mit.edu/ideas-made-to-matter/ai-financial-advice");

    // 主标题（在兄弟 header 里）必须进入翻译
    const h1Block = blocks.find(b => b.tag === 'h1' && b.text.includes('AI financial advice'));
    expect(h1Block).toBeDefined();
    expect(h1Block!.text).toContain('surprisingly good');

    // "What you'll learn" 摘要框必须进入翻译
    const wylearnHeading = blocks.find(b => b.tag === 'h2' && b.text.includes("What you'll learn"));
    expect(wylearnHeading).toBeDefined();
    const wylearnItem = blocks.find(b => b.text.includes('Why AI advice beats humans'));
    expect(wylearnItem).toBeDefined();

    // 正文段落必须进入翻译
    expect(fullText).toContain('People are increasingly turning to AI');
    expect(fullText).toContain('How the study was conducted');
  });

  it('does NOT expand when root lacks h1 but has no preceding header sibling with headings', () => {
    // 反例：选中的 root 无 h1，但前面的兄弟是导航/侧栏（无标题元素），
    // Header Expansion 不应触发，避免把无关内容（nav/aside）一并纳入。
    document.body.innerHTML = `
      <article class="article">
        <nav class="article_toc">
          <a href="#sec1">Section one</a>
          <a href="#sec2">Section two</a>
        </nav>
        <div class="article--body">
          <p>Body paragraph without an h1 anywhere in this subtree.</p>
          <p>Another paragraph that should still be extracted.</p>
          <h2>A subsection heading lives inside the body</h2>
          <p>More body content.</p>
        </div>
      </article>
    `;

    const { fullText } = prepareDocument(document, "https://example.com/no-header-expand");

    // 正文照常提取
    expect(fullText).toContain('Body paragraph without an h1');
    expect(fullText).toContain('A subsection heading lives inside the body');
    // 前置 nav 的链接文案不应被当作正文块纳入（walker 的 SKIP_SET 过滤 nav）
    expect(fullText).not.toContain('Section one');
  });
});

// =============================================================================
// expandRootForHeader（Header Expansion 纯函数）
// 直接对选中的 root 元素做确定性单元测试，绕过 selectBestRoot，
// 确保 jsdom 与 linkedom 的 content-detector 评分差异不会影响分支覆盖。
// =============================================================================
describe('expandRootForHeader', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });



  it('does NOT expand when root already contains h1', () => {
    document.body.innerHTML = `
      <article class="article">
        <header><h1>Title</h1></header>
        <div class="article--body">
          <h1>Body also has an h1</h1>
          <p>Content.</p>
        </div>
      </article>
    `;
    const body = document.querySelector('.article--body') as Element;
    expect(body.querySelector('h1')).not.toBeNull();

    const { root, expanded } = expandRootForHeader(body);

    expect(expanded).toBe(false);
    expect(root).toBe(body); // 原样返回，不修改
  });


});

// =============================================================================
// body-fallback：L1/L2 候选质量分 < 阈值时，selectBestRoot 返回 doc.body 作兜底根，
// walker 自身的 SKIP_SET / SEMANTIC_SKIP_TAGS 过滤 nav/aside/footer 等。
// P1-3 后 fallback 整合到 selectBestRoot，contentHelper 不再单独实现 L3。
// =============================================================================

describe('body-fallback (selectBestRoot integration)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('L1/L2 fail on hostile class names → body-fallback extracts via walker', () => {
    // 场景：class 同时含正文+负向 token，detector 拒绝，
    // ARTICLE_SELECTORS 也不命中，但 walker 仍能抓出 <p>/<h2> 文本。
    // 这是搜索结果页 / 评论流 / 无主文章容器的典型场景。
    // 文本故意做短（每个 wrapper < 50 chars）以确保 Text Density < 300。
    document.body.innerHTML = `
      <header>Site Header Navigation</header>
      <div class="article-nav">
        <h2>Result One</h2>
        <p>First short text.</p>
      </div>
      <div class="article-nav">
        <h2>Result Two</h2>
        <p>Second short text.</p>
      </div>
      <footer>Site Footer Copyright</footer>
    `;

    const { blocks, fullText, report } = prepareDocument(document, "https://example.com/results");

    // 验证 walker 在 body-fallback 模式下抓到了内容（不依赖 L1/L2 的容器识别）
    expect(blocks.length).toBeGreaterThan(0);
    expect(fullText).toContain('Result One');
    expect(fullText).toContain('Result Two');

    // walker 的噪声过滤仍然生效
    expect(fullText).not.toContain('Site Header Navigation');
    expect(fullText).not.toContain('Site Footer Copyright');

    // P1-3：fallback 路径现在由 selectBestRoot 内部触发，strategy 应反映
    expect(report.strategy).toBe('body-fallback');
  });

});

// =============================================================================
// Data Island fallback —— SPA 站点（Next.js / Nuxt / SvelteKit）首屏 DOM 是
// 骨架，正文塞在 __NEXT_DATA__ / __NUXT_DATA__ / application/json 里。
// 这些测试覆盖 extractFromDataIsland 的核心路径 + prepareDocument 集成。
// 对 vocal-saga 服务端尤其重要：fetch 拿到的初始 HTML 通常 DOM 是骨架，
// 客户端 hydrate 之前 walker 抓不到任何块。
// =============================================================================

describe('extractFromDataIsland', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });


  it('extracts from generic application/json script', () => {
    const text =
      'Generic application/json script with long content that should be picked up as data island fallback.';
    document.body.innerHTML = `
      <script type="application/json">${JSON.stringify({ body: text })}</script>
    `;

    const blocks = extractFromDataIsland(document);

    expect(blocks.some((b) => b.text === text)).toBe(true);
  });

  it('does not double-count __NEXT_DATA__ as generic application/json', () => {
    // __NEXT_DATA__ 也是 type="application/json"，但已在优先级 1 收集，
    // 通用扫描时应跳过，避免重复提取。
    const body =
      'Content in __NEXT_DATA__ should not be extracted twice when scanning generic application/json scripts.';
    document.body.innerHTML = `
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({ props: { articleBody: body } })}
      </script>
    `;

    const blocks = extractFromDataIsland(document);
    const matches = blocks.filter((b) => b.text === body);

    expect(matches.length).toBe(1);
  });


  it('extracts priority fields regardless of length (description/summary)', () => {
    // description / summary 是优先字段，短文本也采集
    document.body.innerHTML = `
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({
          description: 'Short desc.',
          summary: 'Tiny summary.',
          articleBody:
            'Long body content exceeding fifty characters threshold for normal fields.',
        })}
      </script>
    `;

    const blocks = extractFromDataIsland(document);
    const texts = blocks.map((b) => b.text);

    expect(texts).toContain('Short desc.');
    expect(texts).toContain('Tiny summary.');
  });

  it('filters short non-priority strings (<50 chars)', () => {
    document.body.innerHTML = `
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({
          customField: 'Short text under 50 chars threshold',
          articleBody:
            'Long body content exceeding fifty characters threshold for normal fields.',
        })}
      </script>
    `;

    const blocks = extractFromDataIsland(document);
    const texts = blocks.map((b) => b.text);

    expect(texts.every((t) => !t.includes('Short text under 50'))).toBe(true);
  });




});

describe('prepareDocument data island integration', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('falls back to data island when DOM is empty skeleton', () => {
    // SPA 首屏：DOM 是空骨架，正文全在 __NEXT_DATA__
    const articleBody =
      'This is a long article body that lives only in __NEXT_DATA__ and is not rendered to DOM skeleton.';
    document.body.innerHTML = `
      <div id="__next"></div>
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({ props: { pageProps: { articleBody } } })}
      </script>
    `;

    const { blocks, fullText } = prepareDocument(document, 'https://example.com/spa');

    expect(blocks.length).toBeGreaterThan(0);
    expect(fullText).toContain(articleBody);
    expect(blocks.every((b) => b.xpath.startsWith('/data-island/'))).toBe(true);
  });

  it('does NOT trigger data island when DOM has content', () => {
    // DOM 有内容时正常走 DOM 提取，不读 data island
    const domContent = 'This is DOM-rendered content that should be extracted normally.';
    const islandContent =
      'This is data island content that should NOT be extracted when DOM has content.';
    document.body.innerHTML = `
      <article>
        <h1>Real Article</h1>
        <p>${domContent}</p>
      </article>
      <script id="__NEXT_DATA__" type="application/json">
        ${JSON.stringify({ props: { articleBody: islandContent } })}
      </script>
    `;

    const { fullText } = prepareDocument(document, 'https://example.com/normal');

    expect(fullText).toContain(domContent);
    expect(fullText).not.toContain(islandContent);
  });

  // ── ExtractionReport ─────────────────────────────────────
  it('prepareDocument returns ExtractionReport with extractionQuality', () => {
    setupHTML(`
      <article>
        <h1>Test Article</h1>
        <p>This is a paragraph with enough text for translation testing purposes.</p>
        <p>Another paragraph with sufficient content for the extraction pipeline.</p>
      </article>
    `);
    const result = prepareDocument(document, "https://example.com/test");
    expect(result.report).toBeTruthy();
    expect(result.report.blockCount).toBeGreaterThanOrEqual(2);
    // P1-3：字段从 confidence 改名为 extractionQuality，语义更明确
    expect(result.report.extractionQuality).toBeGreaterThan(0);
    expect(result.report.textLength).toBeGreaterThan(0);
    expect(['selector', 'heuristic', 'readability', 'data-island', 'body-fallback']).toContain(result.report.strategy);
  });

  // ── hasArticleLikeHeading: 短文本 h1 不停止向上扫描 ──────────
  it('chooseBestRoot does not stop at short h1 (e.g. "Home")', () => {
    setupHTML(`
      <header><h1>Home</h1></header>
      <main>
        <article>
          <h1>This is a Long Article Title</h1>
          <p>This is the real article body with enough text.</p>
        </article>
      </main>
    `);
    const result = prepareDocument(document, "https://example.com/test");
    // 确保正文被翻译, 不因 header 里的 <h1>Home</h1> 停止
    expect(result.fullText).toContain('real article body');
  });

  // ── Block merge: 相邻 inline 块合并 ────────────────────────

  // ── Table layout fallback: 老式 CMS 用 table 做页面布局 ─────────────
  it('unwraps table root when content is inside <table>', () => {
    document.body.innerHTML = `
      <table>
        <tr>
          <td>
            <h1>Red Flag Act 1865</h1>
            <p>This is the first paragraph inside a table cell.</p>
            <p>This is the second paragraph inside a table cell.</p>
          </td>
        </tr>
      </table>
    `;

    const result = prepareDocument(document, 'https://example.com/table-layout');

    expect(result.fullText).toContain('Red Flag Act 1865');
    expect(result.fullText).toContain('first paragraph inside a table cell');
    expect(result.fullText).toContain('second paragraph inside a table cell');
    expect(result.blocks.length).toBeGreaterThan(0);
    expect(result.report.strategy).toContain('table-unwrap');
  });


  it('正文抽取预检会跳过无法遍历的高分候选，并继续尝试后续候选', () => {
    const editorText = 'EDITOR_ONLY_SENTENCE '.repeat(45);
    const paragraphOne = 'The actual article explains the architecture and its trade-offs in detail. '.repeat(8);
    const paragraphTwo = 'A second paragraph describes the implementation and the resulting behavior. '.repeat(8);
    document.body.innerHTML = `
      <main class="main-content">
        <div class="article-content">
          <div contenteditable="true">
            <h1>Editor chrome only</h1><p>${editorText}</p>
          </div>
        </div>
        <article class="post-content">
          <h1>Actual article headline</h1>
          <p>${paragraphOne}</p><p>${paragraphTwo}</p>
        </article>
      </main>`;

    const result = prepareDocument(document, 'https://new-publisher.example/article');
    expect(result.fullText).toContain('Actual article headline');
    expect(result.fullText).toContain('actual article explains the architecture');
    expect(result.fullText).not.toContain('EDITOR_ONLY_SENTENCE');
  });

  it('样式快照失败时聚焦正文根，并隐藏与阅读无关的兄弟区域', () => {
    document.documentElement.setAttribute('data-fanyi-render-mode', 'reader');
    document.body.innerHTML = `
      <header><nav>Site navigation</nav></header>
      <main><article><h1>Reader title</h1>
        <p>${'A complete article paragraph for the reader layout. '.repeat(12)}</p>
      </article></main>
      <aside>Related links</aside>`;

    try {
      prepareDocument(document, 'https://publisher.example/article');
      expect(document.querySelector('[data-fanyi-reader-content="true"]')).not.toBeNull();
      expect(document.querySelector('header')?.getAttribute('data-fanyi-reader-hidden')).toBe('true');
      expect(document.querySelector('aside')?.getAttribute('data-fanyi-reader-hidden')).toBe('true');
    } finally {
      document.documentElement.removeAttribute('data-fanyi-render-mode');
    }
  });
});

// =============================================================================
// applyGlobalNoiseFromUrl — 缓存命中路径重新应用 noise 标记
// =============================================================================

describe('applyGlobalNoiseFromUrl', () => {
  it('对 x.com URL 重新标记 sidebarColumn 和左导航 header', () => {
    // 模拟"早期翻译"的脏缓存：x.com 页面的侧边栏元素没有任何 fanyi-remove 标记。
    const dirtyCache = `<!doctype html>
<html>
  <body>
    <header>
      <nav aria-label="主要"><a>主页</a><a>探索</a></nav>
    </header>
    <main>
      <div data-testid="primaryColumn">
        <article><p>正文段落</p></article>
      </div>
      <div data-testid="sidebarColumn">
        <span>趋势</span>
      </div>
    </main>
  </body>
</html>`;

    const out = applyGlobalNoiseFromUrl(dirtyCache, 'https://x.com/some/status/1');

    // 解析输出后再断言，避免受属性顺序影响
    const { document: doc } = parseHTML(out) as unknown as { document: Document };
    // 左导航被重新打标
    expect(doc.querySelector('header')?.getAttribute('data-fanyi-remove')).toBe('true');
    // 右 sidebar 被重新打标
    expect(doc.querySelector('[data-testid="sidebarColumn"]')?.getAttribute('data-fanyi-remove')).toBe('true');
    // 中间内容列未被打标
    expect(doc.querySelector('[data-testid="primaryColumn"]')?.getAttribute('data-fanyi-remove')).toBeNull();
  });



});

describe('markGlobalNoise: share/social widget detection', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  function parse(html: string): Document {
    const { document } = parseHTML(html) as unknown as { document: Document };
    return document;
  }

  it('fixed 浮动分享栏被打 data-fanyi-remove', () => {
    const doc = parse(`<!doctype html><html><body>
      <main><article><p>正文</p></article></main>
      <div class="share-buttons" style="position:fixed;left:0;bottom:50px;z-index:9999">
        <a>LinkedIn</a><a>Facebook</a><a>X</a>
      </div>
    </body></html>`);
    markGlobalNoise(doc, 'https://example.com/article');
    const share = doc.querySelector('.share-buttons');
    expect(share?.getAttribute('data-fanyi-remove')).toBe('true');
    // 正文不影响
    expect(doc.querySelector('article p')?.textContent).toContain('正文');
  });



  it('非 fixed/sticky 的社交主体组件保留（不误伤）', () => {
    const doc = parse(`<!doctype html><html><body>
      <main><article><p>正文</p></article></main>
      <div class="share-buttons" style="display:block">
        <span>实际文章里的社交菜单</span>
      </div>
    </body></html>`);
    markGlobalNoise(doc, 'https://example.com/article');
    // 非 fixed/sticky 不应被分享规则命中（但可能仍被其它通用规则打标，例如 aside）
    expect(doc.querySelector('.share-buttons')?.getAttribute('data-fanyi-remove')).toBeNull();
  });

  it('x.com 页面依旧隐藏 sidebarColumn（与之前行为兼容）', () => {
    const doc = parse(`<!doctype html><html><body>
      <main>
        <div data-testid="primaryColumn"><span>正文</span></div>
        <div data-testid="sidebarColumn"><span>右栏</span></div>
      </main>
    </body></html>`);
    markGlobalNoise(doc, 'https://x.com/article');
    expect(doc.querySelector('[data-testid="sidebarColumn"]')?.getAttribute('data-fanyi-remove')).toBe('true');
    expect(doc.querySelector('[data-testid="primaryColumn"]')?.getAttribute('data-fanyi-remove')).toBeNull();
  });
  it('applies State of Devs rules only to the worldview route', () => {
    expect(matchSiteRule('https://2026.stateofdevs.com/en-US/worldview/')).not.toBeNull();
    expect(matchSiteRule('https://2026.stateofdevs.com/en-US/')).toBeNull();
  });

  it('extracts the full State of Devs dashboard instead of only its overview metric', () => {
    document.body.innerHTML = `
      <nav>Site navigation that should not be translated</nav>
      <main>
        <section class="overview">
          <article>
            <p>Percentage of U.S. respondents who cited rising authoritarianism as a concern.</p>
          </article>
        </section>
        <section class="survey-section">
          <h2>Global Issues</h2>
          <p>European countries that experienced a violent heatwave cited climate change as a top concern.</p>
          <p>Another concern is rising authoritarianism, especially in countries such as Sweden, the U.S., France, and Germany.</p>
        </section>
        <section class="survey-section">
          <h2>Political Expression</h2>
          <p>While free speech is protected in most countries, that does not always mean people feel comfortable expressing opinions.</p>
        </section>
      </main>
      <footer>Footer boilerplate that should not be translated</footer>
    `;

    const { blocks, fullText } = prepareDocument(
      document,
      'https://2026.stateofdevs.com/en-US/worldview/',
    );

    expect(fullText).toContain('Percentage of U.S. respondents');
    expect(fullText).toContain('Global Issues');
    expect(fullText).toContain('climate change as a top concern');
    expect(fullText).toContain('rising authoritarianism, especially');
    expect(fullText).toContain('Political Expression');
    expect(fullText).toContain('comfortable expressing opinions');
    expect(fullText).not.toContain('Site navigation');
    expect(fullText).not.toContain('Footer boilerplate');
    expect(blocks.length).toBeGreaterThan(4);
  });

});

describe('prepareDocument slide deck extraction', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('extracts only the active slide from a has-toc slide deck and maps blocks to DOM', () => {
    document.body.innerHTML = `
      <div class="deck">
        <section class="slide layout-columns has-toc active" style="visibility: visible">
          <nav class="slide-toc"><a href="#slide-2">Contents link list</a></nav>
          <div class="slide-body">
            <header><h1>Active slide title</h1></header>
            <p>The visible slide paragraph that should be translated.</p>
          </div>
          <aside class="notes" hidden><p>Speaker notes should not be translated.</p></aside>
        </section>
        <section class="slide layout-columns has-toc" style="visibility: hidden">
          <div class="slide-body">
            <h1>Hidden next slide</h1>
            <p>Hidden next slide paragraph should not be translated.</p>
          </div>
        </section>
      </div>
    `;

    const { blocks, fullText } = prepareDocument(
      document,
      'https://xerial.org/slides/2026-12-17-ddia2-in-30min/',
    );

    expect(fullText).toContain('Active slide title');
    expect(fullText).toContain('visible slide paragraph');
    expect(fullText).not.toContain('Contents link list');
    expect(fullText).not.toContain('Speaker notes');
    expect(fullText).not.toContain('Hidden next slide');
    expect(buildNodeMap(blocks, document).size).toBe(blocks.length);
  });

  it('accepts a prose root even when most of its text sits in skipped code blocks', () => {
    // 代码密集页面：<pre> 文本被 walker 按规则跳过，不应因此把根候选判成“抽取稀疏”。
    const code = 'const value = computeSomething(42);\n'.repeat(400);
    document.body.innerHTML = `
      <main>
        <h1>Documentation Title</h1>
        <p>This documentation page explains how the configuration loader works in practice.</p>
        <pre><code>${code}</code></pre>
      </main>
    `;

    const { blocks, fullText } = prepareDocument(document, 'https://example.com/docs');

    expect(fullText).toContain('Documentation Title');
    expect(fullText).toContain('configuration loader works in practice');
    expect(fullText).not.toContain('computeSomething');
    expect(buildNodeMap(blocks, document).size).toBe(blocks.length);
  });
});

describe('extractFromDataIsland non-prose filtering', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('ignores chart config JSON whose long strings are CSS values', () => {
    // treasure-deck 幻灯片把 ECharts 配置放在 <script type="application/json"> 里，
    // color-mix(...) 这类 CSS 值不是正文，不能抽成无法回填 DOM 的 data-island 块。
    document.body.innerHTML = `
      <div id="__next"></div>
      <script type="application/json">
        ${JSON.stringify({
          itemStyle: { color: 'color-mix(in srgb, var(--deck-fg) 18%, var(--deck-bg))' },
          series: [{ name: '原著から日本語版の発売まで', type: 'bar', data: [28, 9] }],
        })}
      </script>
    `;

    expect(extractFromDataIsland(document)).toEqual([]);
  });
});
