/**
 * 文档翻译 —— 类型定义（纯类型，无运行时依赖）。
 *
 * 设计要点（参考 FluentRead 文档翻译的分层思路，独立实现，不含其源码）：
 *   1. 所有格式的解析产物统一压平成「segment 列表」，与具体格式解耦。
 *      这样翻译管线可以完全复用网页翻译已有的 chunkBuilder / cacheKey /
 *      chunkRetry，不必为每种格式重写一遍。
 *   2. segment.id 必须稳定 —— 译文按 id 回填，同一文件重开能命中缓存。
 *   3. kind 让导出时还原层级（标题 / 正文 / 列表 / 字幕），而不是糊成纯文本。
 *   4. 本层不依赖任何浏览器 API，便于同步到服务端（vocal-saga）。
 */

/** 支持的文档格式。 */
export type DocumentFormat =
  | 'txt'
  | 'md'
  | 'html'
  | 'srt'
  | 'vtt'
  | 'json'
  | 'pdf'
  | 'docx'
  | 'epub';

/** 片段语义类型，导出时用于还原结构。 */
export type SegmentKind =
  | 'heading'
  | 'paragraph'
  | 'list-item'
  | 'caption'
  | 'code'
  | 'quote'
  | 'other';

/** 一个待翻译片段。 */
export interface DocumentSegment {
  /** 稳定 id，译文按此回填。 */
  id: string;
  index: number;
  /** 待翻译原文（已 trim）。 */
  text: string;
  kind: SegmentKind;
  /** 源文件内路径（EPUB spine href / DOCX part），导出回填用。 */
  path?: string;
  /** 标题层级 1-6，仅 heading。 */
  level?: number;
  /** PDF 列表的原始编号/项目符号；翻译正文不包含该标记。 */
  marker?: string;
  /** PDF 源页，仅用于诊断与追踪，不参与最终文档排版。 */
  page?: number;
  /** 当前章节路径，用于翻译模型理解跨批次片段的语境。 */
  contextPath?: string;
  /** 字幕起止时间码（SRT/VTT），导出双语字幕时用。 */
  start?: string;
  end?: string;
  /** EPUB spine 章节序号，仅用于阅读分页按章节顺序排序。 */
  chapterIndex?: number;
}

/**
 * 文档中的插图（当前仅 EPUB 解析产出）。
 *
 * 图片二进制不放进 ParsedDocument（避免 IndexedDB 会话快照膨胀），
 * 阅读器用原始 File + JSZip 按 path 现取现转 blob URL。
 */
export interface DocumentImage {
  /** 图片在源容器内的路径（EPUB 为 ZIP 内路径）。 */
  path: string;
  alt?: string;
  /** 所属章节 path（EPUB）。 */
  chapterPath?: string;
  /** 所属章节标题（EPUB，纯图片章节分页标题用）。 */
  chapterTitle?: string;
  /** 所属章节在 spine 中的顺序。 */
  chapterIndex?: number;
  /** 插在该 segment id 之前；缺省表示章节末尾（或纯图片章节）。 */
  beforeSegmentId?: string;
}

export interface ParsedDocument {
  format: DocumentFormat;
  title: string;
  segments: DocumentSegment[];
  /** EPUB 插图列表，按阅读顺序排列；其他格式缺省。 */
  images?: DocumentImage[];
  meta: {
    charCount: number;
    segmentCount: number;
    /** PDF 总页数（受解析页数上限约束），用于在阅读器展示无文字页的原页图片。 */
    pageCount?: number;
    /**
     * 解析过程中的非致命提示，例如
     * "PDF 第 3 页无可提取文字，可能是扫描件"。
     * UI 直接展示，让用户知道为什么不完整。
     */
    warnings: string[];
  };
}

/** 解析入口的最小输入：文件名 + 内容。二进制格式走 arrayBuffer。 */
export interface DocumentInput {
  fileName: string;
  mime?: string;
  text?: string;
  arrayBuffer?: ArrayBuffer;
}
