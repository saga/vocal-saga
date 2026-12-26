import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import {
  ARTICLE_PREFIX_WORDS, COMPOUND_NAME_PATTERN, JAPANESE_KATAKANA_NAME_PATTERN, JAPANESE_NAME_PATTERN,
  NAME_PATTERN, NAME_STOP_WORDS, JAPANESE_NAMED_ORGANISM_INTRO_PATTERN,
  SPANISH_COMPOUND_NAME_PATTERN, SPANISH_NAME_PARTICLES,
  SPANISH_TITLED_NAME_PATTERN, TITLE_PREFIX_WORDS, TITLED_NAME_PATTERN,
} from './bookScanNameLexicon.ts';
import { SPEECH_VERBS_BY_LANGUAGE } from './bookScanSpeechLexicon.ts';
import {
  CHINESE_QUANTITY_PATTERN, CHINESE_UNIT_MAP, ENGLISH_QUANTITY_PATTERN, LOCALIZED_QUANTITY_PATTERNS, QUANTITY_UNITS,
} from './bookScanQuantityLexicon.ts';
import { LANGUAGE_ALIASES, LANGUAGE_DETECTION_WORDS } from './bookScanLanguageLexicon.ts';

/**
 * 确定性的、零依赖的源文特征索引，服务于文学预分析。
 * 这是词面索引与自适应抽样计划，不是 NER，也不是语义解析器。
 * 每个候选都保留稳定的源文片段 ID 与 UTF-16 字符偏移。
 */

/**
 * 扫描输入的单个片段。`ordinal` 决定排序，也是「早/中/晚」三分区的依据（按首尾 ordinal 归一化位置判断）；
 * `contextPath` 是归章依据，章节 key 直接取自它。
 */
export interface BookScanSegment {
  id: string;
  ordinal: number;
  text: string;
  kind?: string;
  contextPath?: string;
}
/** 一章的锚点信息。`key` 来自 contextPath；三个 segmentId 是首/中/尾代表段，供抽样阶段直接取用。 */
export interface BookScanChapter {
  key: string; title: string; order: number; segmentCount: number; charCount: number;
  dialogueSegmentCount: number; firstSegmentId: string; middleSegmentId: string; lastSegmentId: string;
}
/**
 * 一次实体提及。`start`/`end` 是相对片段原文的 UTF-16 偏移；`kind` 记录命中哪条人名正则
 * （单名 / 复合名 / 带称谓），用于回溯判定来源；`dialogue` 表示该片段本身是否被判为对白。
 */
export interface BookEntityMention {
  segmentId: string; ordinal: number; chapterKey: string; surface: string; normalized: string;
  start: number; end: number; kind: 'single-name' | 'compound-name' | 'titled-name' | 'organism'; dialogue: boolean;
}
/** 切句/切引语的最小单元，供重复表达检测按单元计数，避免整段文本参与比较。 */
export interface BookTextUnit {
  segmentId: string; ordinal: number; chapterKey: string; unitType: 'sentence' | 'quotation';
  normalized: string; start: number; end: number;
}
/**
 * 逐段对白判定结果。`signals` 是命中的信号种类，`score` 是对白密度分而非概率：
 * `min(10, 引号数) + 引语动词 ? 2 + 破折号 ? 2`，只用于同章内排序挑样本。
 */
export interface BookDialogueIndex {
  segmentId: string; ordinal: number; chapterKey: string; isDialogue: boolean; quoteCount: number;
  signals: Array<'quotation' | 'speech-verb' | 'em-dash'>;
  quoteSpans: Array<{ start: number; end: number }>; score: number;
}
/** 一次度量提及。`unit` 是归一后的单位名，`unitFamily` 是量纲（长度/时长/重量/体积/角度/计数）。 */
export interface BookQuantityMention {
  segmentId: string; ordinal: number; chapterKey: string; surface: string; normalized: string;
  start: number; end: number; unit: string; unitFamily: string;
}
/**
 * 大写名称候选。可用于人物或具名非人物对象的抽样定位；`score` 只是覆盖率排序分，不是实体类型置信度：
 * `log2(提及数+1) + 章节数×1.8 + 对白段数×1.4 + 覆盖区数×2.5 + 词数加成`。
 * `regionCount` 为早/中/晚中出现的区间数；`early/middle/lateSegmentId` 是各区间内最接近
 * 目标位置的提及（优先取对白段），供抽样直接定位。
 */
export interface BookNameCandidate {
  name: string; normalized: string; tokenCount: number; mentions: number; chapterCount: number;
  dialogueSegmentCount: number; regionCount: number; score: number; chapterKeys: string[];
  segmentIds: string[]; dialogueSegmentIds: string[];
  earlySegmentId: string | null; middleSegmentId: string | null; lateSegmentId: string | null;
}
/** 跨段复现的句子或引语。`segmentIds` 有上限，被截断时 `segmentIdsTruncated` 置真。 */
export interface RepeatedPhraseCandidate {
  text: string; normalized: string; unitType: 'sentence' | 'quotation'; count: number;
  firstSegmentId: string | null; lastSegmentId: string | null; segmentIds: string[];
  segmentIdsTruncated: boolean; chapterKeys: string[];
}
/**
 * 全书索引结果。`entityMentions` / `textUnits` / `quantityMentions` 三个明细列表各有上限，
 * 超限时停止收集并把对应的 `xxxTruncated` 置真——截断只影响明细，不影响上方各类候选的统计量。
 */
export interface BookScanResult {
  segmentCount: number; charCount: number; chapterCount: number; dialogueSegmentCount: number;
  chapters: BookScanChapter[]; nameCandidates: BookNameCandidate[]; repeatedPhrases: RepeatedPhraseCandidate[];
  entityMentions: BookEntityMention[]; textUnits: BookTextUnit[]; dialogueIndex: BookDialogueIndex[];
  quantityMentions: BookQuantityMention[];
  indexDiagnostics: {
    entityMentionCount: number; entityMentionLimit: number; entityMentionsTruncated: boolean;
    textUnitCount: number; textUnitLimit: number; textUnitsTruncated: boolean;
    quantityMentionCount: number; quantityMentionLimit: number; quantityMentionsTruncated: boolean;
  };
}
/** 选中送模型的一个样本。`reasons` 是它被选中的理由标签（形如 `entity-early:名字`），便于排查抽样偏差。 */
export interface PlannedBookSample { segment: BookScanSegment; reasons: string[]; }
/** 抽样计划。`diagnostics.selectedReasonCounts` 按理由前缀统计命中数，用来看各类覆盖是否失衡。 */
export interface BookSamplePlan {
  samples: PlannedBookSample[]; scan: BookScanResult;
  diagnostics: { sampleLimit: number; selectedSampleCount: number; targetedNameCount: number; selectedReasonCounts: Record<string, number> };
}

/** 单次模型请求携带的样本上限。再多会撑爆上下文，收益也很小。 */
const MAX_SAMPLES = 72;
/** 抽样阶段最多为多少名称候选安排定位样本，避免头部候选吃光样本预算。 */
const MAX_NAME_CANDIDATES_FOR_SAMPLING = 18;
/** 单个样本送入模型的字符上限，超出部分直接截断。 */
const SAMPLE_TEXT_LIMIT = 850;
/** 三类明细索引的上限：只约束明细列表长度，候选统计不受影响。 */
const MAX_ENTITY_MENTIONS = 100_000;
const MAX_TEXT_UNITS = 160_000;
const MAX_QUANTITY_MENTIONS = 40_000;

/**
 * 归一化源语言代码。显式代码走别名表；未声明（或 auto/unknown/und）时按原文推断：
 * 假名 → ja，ñ/¿/¡ → es，否则按功能词命中数投票，平票再退到变音符号。
 */
function sourceLanguageCode(value: string | undefined, text = ''): string {
  const raw = String(value || '').trim().toLocaleLowerCase();
  const primary = raw.split(/[-_]/u)[0] || 'en';
  if (!raw || ['auto', 'unknown', 'und'].includes(raw)) {
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja';
    const sample = text.toLocaleLowerCase();
    if (/[ñ¿¡]/u.test(sample)) return 'es';
    const scores: Record<string, number> = {};
    for (const [language, pattern] of Object.entries(LANGUAGE_DETECTION_WORDS)) {
      scores[language] = (sample.match(pattern) || []).length;
    }
    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    if (ranked[0] && ranked[0][1] >= 2 && ranked[0][1] > (ranked[1]?.[1] || 0)) return ranked[0][0]!;
    if (/[ßäöü]/u.test(sample)) return 'de';
    if (/[çœéèêëàâîïôùûüÿ]/u.test(sample)) return 'fr';
    if (/[òì]/u.test(sample)) return 'it';
    return 'en';
  }
  return LANGUAGE_ALIASES[raw] || LANGUAGE_ALIASES[primary] || primary;
}

/** 从全书日文源文中提取明确由物种介绍句引出的片假名名称，按首次出现顺序去重。 */
function discoverJapaneseOrganismNames(
  segments: BookScanSegment[],
  sourceLang = 'en',
): string[] {
  const names = new Map<string, string>();
  for (const segment of segments) {
    if (sourceLanguageCode(sourceLang, segment.text) !== 'ja') continue;
    JAPANESE_NAMED_ORGANISM_INTRO_PATTERN.lastIndex = 0;
    for (const match of segment.text.matchAll(JAPANESE_NAMED_ORGANISM_INTRO_PATTERN)) {
      const name = String(match[1] || '').trim();
      if (name) names.set(name.normalize('NFKC'), name);
      if (names.size >= 500) break;
    }
    if (names.size >= 500) break;
  }
  return Array.from(names.values());
}

/** 归一化比较键：NFKC 折叠全角/兼容字符，小写，压缩空白。匹配统计与去重都用它。 */
function normalizeText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}
/** 更激进的归一化：在 normalizeText 基础上把标点全部换成空格，用于重复表达的跨段比对。 */
function normalizePhrase(value: string): string {
  return normalizeText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}
/** 取片段所属章节名；没有 contextPath 的片段统一归入「正文」。 */
function chapterTitle(segment: BookScanSegment): string {
  return (segment.contextPath || '').trim() || '正文';
}
/**
 * 按 contextPath 分组生成章节，首次出现顺序即章节顺序。
 * 每组取首/中/尾三个片段作为锚点，供抽样直接取用，避免下游再算一遍。
 */
function getChapters(segments: BookScanSegment[], sourceLang = 'en'): BookScanChapter[] {
  const grouped = new Map<string, BookScanSegment[]>();
  for (const segment of segments) {
    const key = chapterTitle(segment);
    const group = grouped.get(key) || [];
    group.push(segment);
    grouped.set(key, group);
  }
  return Array.from(grouped.entries()).map(([key, items], order) => ({
    key, title: key, order,
    segmentCount: items.length,
    charCount: items.reduce((sum, item) => sum + item.text.length, 0),
    dialogueSegmentCount: items.filter((item) => isDialogueSegment(item, sourceLang)).length,
    firstSegmentId: items[0]!.id,
    middleSegmentId: items[Math.floor((items.length - 1) / 2)]!.id,
    lastSegmentId: items[items.length - 1]!.id,
  }));
}
/**
 * 找出所有引号内容区间。八种引号形态覆盖中日英法德俄式写法，
 * 单引号要求至少 8 字符才认（撇号与缩写会大量误命中）；重叠区间按起点去重。
 */
function quoteSpans(text: string): Array<{ start: number; end: number }> {
  const patterns = [
    /“([^”]{1,2000})”/gu, /"([^"]{1,2000})"/gu, /「([^」]{1,2000})」/gu, /『([^』]{1,2000})』/gu,
    /‘([^’]{8,2000})’/gu, /'([^']{8,2000})'/gu, /«([^»]{1,2000})»/gu, /„([^“”]{1,2000})[“”"]/gu,
  ];
  const spans: Array<{ start: number; end: number }> = [];
  const seenSpans = new Set<string>();
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) {
    const start = (match.index ?? 0) + match[0].indexOf(match[1] || '');
    const end = start + (match[1] || '').length;
    const key = `${start}:${end}`;
    if (end > start && !seenSpans.has(key)) {
      seenSpans.add(key);
      spans.push({ start, end });
    }
  }
  return spans.sort((a, b) => a.start - b.start || a.end - b.end);
}
/**
 * 判断片段是否为对白段：引号成对出现、破折号起句，或命中该语言的引语动词，任一成立即算。
 * 无引号语言（法/德/意/西）几乎全靠引语动词，词表缺词会直接体现为漏判。
 */
export function isDialogueSegment(segment: Pick<BookScanSegment, 'text'>, sourceLang = 'en'): boolean {
  const text = segment.text || '';
  const language = sourceLanguageCode(sourceLang, text);
  const quoteCount = (text.match(/[“”„«»「」『』"]/gu) || []).length;
  const emDashDialogue = /(?:^|\s)[—–]\s*\p{L}/u.test(text);
  const speechVerbs = SPEECH_VERBS_BY_LANGUAGE[language] || SPEECH_VERBS_BY_LANGUAGE.en!;
  return quoteCount >= 2 || emDashDialogue || speechVerbs.test(text);
}
/**
 * 剥掉称谓与冠词前缀。冠词只剥一层（`The King Rat` → `King Rat`），
 * 称谓可连续剥（`Mr. Captain Ahab` → `Ahab`）——两者顺序不同是刻意的，见下方注释。
 */
function stripNamePrefix(name: string): string {
  const words = name.trim().split(/\s+/);
  const first = words[0]!.replace(/[.]/g, '').toLocaleLowerCase();
  // 只在前面剥一次冠词，但别把后面那个词也丢掉："The King Rat"
  // 是复合的称谓/名字候选，不是单词候选 "Rat"。
  if (words.length > 1 && ARTICLE_PREFIX_WORDS.has(first)) {
    words.shift();
    return words.join(' ');
  }
  while (words.length > 1 && TITLE_PREFIX_WORDS.has(words[0]!.replace(/[.]/g, '').toLocaleLowerCase())) words.shift();
  return words.join(' ');
}
/**
 * 人名过滤闸门：停用词、长度、语言特例三道，任一不过即丢弃。
 * 德语普通名词首字母也大写，因此德语的单名（`single-name`）一律不认；
 * 西语先剔除 de/la/y 等连接词再查停用词，否则 `Don Quijote de la Mancha` 会被误杀。
 */
function isNameCandidateAllowed(name: string, kind: BookEntityMention['kind'], sourceLang = 'en'): boolean {
  const language = sourceLanguageCode(sourceLang, name);
  const core = stripNamePrefix(name);
  const parts = core.split(/\s+/).filter(Boolean);
  const stopCheckParts = language === 'es'
    ? parts.filter((part) => !SPANISH_NAME_PARTICLES.has(part.replace(/[.]/g, '').toLocaleLowerCase()))
    : parts;
  if (!parts.length || stopCheckParts.some((part) => NAME_STOP_WORDS.has(part.replace(/[.]/g, '').toLocaleLowerCase()))) return false;
  const japaneseName = language === 'ja' && /^[\p{Script=Han}\p{Script=Katakana}ー]{2,}$/u.test(core);
  if (!japaneseName && parts.every((part) => Array.from(part).length < 3)) return false;
  // 德语里普通名词也大写；单个大写词太吵，不能当人物抽样。
  if (language === 'de' && kind === 'single-name') return false;
  return kind !== 'single-name' || japaneseName ||
    (normalizeText(core).length >= 3 && !NAME_STOP_WORDS.has(normalizeText(core)));
}
/**
 * 逐段抓实体提及。匹配顺序是先带称谓、再复合、最后单名，同一起止区间只保留最后一次命中
 * 的类型；输出按起点升序、同起点长者在前，因此下游看到的总是「长形态先出现」。
 *
 * 这里**不做重叠抑制**：`Don Quijote de la Mancha` 会同时产出整串的复合名与其中的单名提及。
 * 去重与取舍发生在 collectNameCandidates 按归一化名字聚合时。
 *
 * `discovered` 是截断前的总命中数，用于区分「本来就没有」和「被上限截断」。
 */
function collectEntityMentions(
  segments: BookScanSegment[],
  sourceLang = 'en',
  discoveredJapaneseOrganismNames?: readonly string[],
): { mentions: BookEntityMention[]; discovered: number } {
  const mentions: BookEntityMention[] = [];
  let discovered = 0;
  // Worker 收到的是全书第一遍发现的名称；串行路径则在当前完整来源上自己发现。
  const japaneseOrganismNames = new Map(
    (discoveredJapaneseOrganismNames || discoverJapaneseOrganismNames(segments, sourceLang))
      .map((name) => [normalizeText(name), name] as const),
  );
  const add = (segment: BookScanSegment, start: number, end: number, surface: string, kind: BookEntityMention['kind'], language: string) => {
    if (!surface || !isNameCandidateAllowed(surface, kind, language)) return;
    discovered++;
    if (mentions.length >= MAX_ENTITY_MENTIONS) return;
    mentions.push({
      segmentId: segment.id, ordinal: segment.ordinal, chapterKey: chapterTitle(segment),
      surface, normalized: normalizeText(surface), start, end, kind,
      dialogue: isDialogueSegment(segment, language),
    });
  };
  for (const segment of segments) {
    const language = sourceLanguageCode(sourceLang, segment.text);
    const matches = new Map<string, {start:number;end:number;surface:string;kind:BookEntityMention['kind']}>();
    for (const match of segment.text.matchAll(TITLED_NAME_PATTERN)) {
      const surface = match[0].trim(), start = match.index ?? 0, end = start + match[0].length;
      matches.set(String(start)+':'+String(end)+':'+normalizeText(surface), {start,end,surface,kind:'titled-name'});
    }
    for (const match of segment.text.matchAll(COMPOUND_NAME_PATTERN)) {
      const surface = match[0].trim(), start = match.index ?? 0, end = start + match[0].length;
      matches.set(String(start)+':'+String(end)+':'+normalizeText(surface), {start,end,surface,kind:'compound-name'});
    }
    if (language === 'es') {
      for (const pattern of [SPANISH_TITLED_NAME_PATTERN, SPANISH_COMPOUND_NAME_PATTERN]) {
        for (const match of segment.text.matchAll(pattern)) {
          const surface = match[0].trim(), start = match.index ?? 0, end = start + match[0].length;
          matches.set(String(start)+':'+String(end)+':'+normalizeText(surface), {start,end,surface,kind: pattern === SPANISH_TITLED_NAME_PATTERN ? 'titled-name' : 'compound-name'});
        }
      }
    }
    for (const match of segment.text.matchAll(NAME_PATTERN)) {
      const surface = match[0].trim(), start = match.index ?? 0, end = start + match[0].length;
      matches.set(String(start)+':'+String(end)+':'+normalizeText(surface), {start,end,surface,kind:'single-name'});
    }
    if (language === 'ja') {
      for (const pattern of [JAPANESE_NAME_PATTERN, JAPANESE_KATAKANA_NAME_PATTERN]) {
        for (const match of segment.text.matchAll(pattern)) {
          const surface = match[0].trim(), start = match.index ?? 0, end = start + match[0].length;
          matches.set(String(start)+':'+String(end)+':'+normalizeText(surface), {start,end,surface,kind:'single-name'});
        }
      }
      // 名称只由明确的物种引介句建立；后续匹配只查这个有限词表，不扩展猜测范围。
      for (const name of japaneseOrganismNames.values()) {
        let start = segment.text.indexOf(name);
        while (start >= 0) {
          const before = start > 0 ? segment.text[start - 1]! : '';
          const after = start + name.length < segment.text.length ? segment.text[start + name.length]! : '';
          const isKatakana = (value: string) => Boolean(value) && /[\p{Script=Katakana}ー]/u.test(value);
          if (!isKatakana(before) && !isKatakana(after)) {
            const end = start + name.length;
            matches.set(String(start)+':'+String(end)+':'+normalizeText(name), {
              start, end, surface: name, kind: 'organism',
            });
          }
          start = segment.text.indexOf(name, start + name.length);
        }
      }
    }
    for (const item of Array.from(matches.values()).sort((a,b)=>a.start-b.start || b.end-a.end)) {
      add(segment,item.start,item.end,item.surface,item.kind,language);
    }
  }
  return { mentions, discovered };
}
/** 切出句子与引语两种文本单元；短于 3 字符的（标点残片、单字）直接丢弃。 */
function collectTextUnits(segments: BookScanSegment[]): { units: BookTextUnit[]; discovered: number } {
  const units: BookTextUnit[] = [];
  let discovered = 0;
  const push = (segment: BookScanSegment, start: number, end: number, unitType: BookTextUnit['unitType']) => {
    if (end <= start) return;
    const raw = segment.text.slice(start, end);
    const surface = raw.trim();
    const normalized = normalizePhrase(surface);
    if (normalized.length < 3) return;
    discovered++;
    if (units.length >= MAX_TEXT_UNITS) return;
    units.push({segmentId:segment.id,ordinal:segment.ordinal,chapterKey:chapterTitle(segment),unitType,normalized,start,end});
  };
  for (const segment of segments) {
    const sentencePattern = /[^.!?。！？\n]+[.!?。！？]?/gu;
    for (const match of segment.text.matchAll(sentencePattern)) {
      const start = match.index ?? 0, raw = match[0];
      const leading = raw.length - raw.trimStart().length, trailing = raw.length - raw.trimEnd().length;
      push(segment,start+leading,start+raw.length-trailing,'sentence');
    }
    for (const span of quoteSpans(segment.text)) push(segment,span.start,span.end,'quotation');
  }
  return {units:units.sort((a,b)=>a.ordinal-b.ordinal || a.start-b.start || a.end-b.end),discovered};
}
/** 逐段记录对白判定与信号构成，score 用于同章内挑对白密集的样本。 */
function collectDialogueIndex(segments: BookScanSegment[], sourceLang = 'en'): BookDialogueIndex[] {
  return segments.map((segment) => {
    const spans = quoteSpans(segment.text), signals: BookDialogueIndex['signals'] = [];
    if (spans.length) signals.push('quotation');
    const language = sourceLanguageCode(sourceLang, segment.text);
    const speechVerbs = SPEECH_VERBS_BY_LANGUAGE[language] || SPEECH_VERBS_BY_LANGUAGE.en!;
    if (speechVerbs.test(segment.text)) signals.push('speech-verb');
    if (/(?:^|\s)[—–]\s*\p{L}/u.test(segment.text)) signals.push('em-dash');
    const quoteCount = (segment.text.match(/[“”„«»「」『』"]/gu) || []).length;
    return {
      segmentId:segment.id,ordinal:segment.ordinal,chapterKey:chapterTitle(segment),isDialogue:isDialogueSegment(segment, language),
      quoteCount,signals,quoteSpans:spans,
      score:Math.min(10,quoteCount)+(signals.includes('speech-verb')?2:0)+(signals.includes('em-dash')?2:0),
    };
  });
}
/**
 * 抓度量提及。单位在 QUANTITY_UNITS 里按顺序 `find` 首个命中，因此该表的顺序有语义；
 * 同段同位置同一单位只记一次，避免同一处被多条模式重复捕获。
 */
function collectQuantityMentions(segments: BookScanSegment[], sourceLang = 'en'): {mentions:BookQuantityMention[];discovered:number} {
  const mentions:BookQuantityMention[]=[]; let discovered=0;
  const seenOccurrences = new Set<string>();
  const add = (segment: BookScanSegment, match: RegExpMatchArray, rawUnit: string) => {
    const unit=QUANTITY_UNITS.find((item)=>item.pattern.test(rawUnit));
    if(!unit) return;
    const occurrenceKey = segment.id + ':' + String(match.index ?? 0) + ':' + unit.unit;
    if (seenOccurrences.has(occurrenceKey)) return;
    seenOccurrences.add(occurrenceKey);
    discovered++;
    if(mentions.length>=MAX_QUANTITY_MENTIONS) return;
    const start=match.index??0,surface=match[0];
    mentions.push({segmentId:segment.id,ordinal:segment.ordinal,chapterKey:chapterTitle(segment),surface,
      normalized:normalizePhrase(surface),start,end:start+surface.length,unit:unit.unit,unitFamily:unit.family});
  };
  for (const segment of segments) {
    ENGLISH_QUANTITY_PATTERN.lastIndex=0;
    for (const match of segment.text.matchAll(ENGLISH_QUANTITY_PATTERN)) add(segment,match,String(match[1]||'').toLocaleLowerCase());
    CHINESE_QUANTITY_PATTERN.lastIndex=0;
    for (const match of segment.text.matchAll(CHINESE_QUANTITY_PATTERN)) {
      const rawUnit=String(match[1]||''), unit=CHINESE_UNIT_MAP[rawUnit];
      if(!unit) continue;
      discovered++;
      if(mentions.length<MAX_QUANTITY_MENTIONS) {
        const surface=match[0],start=match.index??0;
        mentions.push({segmentId:segment.id,ordinal:segment.ordinal,chapterKey:chapterTitle(segment),surface,
          normalized:normalizePhrase(surface),start,end:start+surface.length,unit:unit.unit,unitFamily:unit.family});
      }
    }
    const language=sourceLanguageCode(sourceLang,segment.text);
    const localizedPattern=LOCALIZED_QUANTITY_PATTERNS[language];
    if(localizedPattern){
      localizedPattern.lastIndex=0;
      for(const match of segment.text.matchAll(localizedPattern)) add(segment,match,String(match[1]||''));
    }
  }
  return {mentions,discovered};
}
/**
 * 把提及聚合成名称候选并打分。两条门槛：提及数 ≥ 2，或至少有一次出现在对白段——
 * 只出现一次且不在对白里的名字，绝大多数是章节标题或误命中。
 * 结果按分数降序（同分依次比提及数、词数、名字字典序）取前 160 个。
 */
function collectNameCandidates(segments: BookScanSegment[], mentions: BookEntityMention[]): BookNameCandidate[] {
  // 保留精确的出现位置索引，与「按片段去重」的排序索引分开。
  // 大书上要避免为每个不同拼写都扫一遍完整的提及数组。
  const allBySurface=new Map<string,BookEntityMention[]>();
  const bySurface=new Map<string,BookEntityMention[]>();
  const seenSegmentsBySurface=new Map<string,Set<string>>();
  for(const mention of mentions) {
    const all=allBySurface.get(mention.normalized)||[];
    all.push(mention);
    allBySurface.set(mention.normalized,all);
    let seen=seenSegmentsBySurface.get(mention.normalized);
    if(!seen){seen=new Set<string>();seenSegmentsBySurface.set(mention.normalized,seen);}
    if(!seen.has(mention.segmentId)){
      seen.add(mention.segmentId);
      const entries=bySurface.get(mention.normalized)||[];
      entries.push(mention);
      bySurface.set(mention.normalized,entries);
    }
  }
  const firstOrdinal=segments[0]?.ordinal??0,lastOrdinal=segments[segments.length-1]?.ordinal??firstOrdinal,ordinalRange=Math.max(1,lastOrdinal-firstOrdinal);
  const result:BookNameCandidate[]=[];
  for(const [normalized,entries] of bySurface) {
    const isOrganism = entries.some((entry) => entry.kind === 'organism');
    if(entries.length<2 && !entries.some((entry)=>entry.dialogue) && !isOrganism) continue;
    const chapterKeys=Array.from(new Set(entries.map((entry)=>entry.chapterKey))), dialogueEntries=entries.filter((entry)=>entry.dialogue);
    const regions=new Set(entries.map(({ordinal})=>{const p=(ordinal-firstOrdinal)/ordinalRange;return p<1/3?'early':p>2/3?'late':'middle';}));
    const tokenCount=stripNamePrefix(entries[0]!.surface).split(/\s+/).filter(Boolean).length;
    const score=Math.log2(entries.length+1)+chapterKeys.length*1.8+dialogueEntries.length*1.4+regions.size*2.5+
      Math.min(3,Math.max(0,tokenCount-1))*0.35+(isOrganism?3:0);
    const closest=(target:number)=>{
      const desired=firstOrdinal+ordinalRange*target;
      const inRegion=(ordinal:number)=>{const p=(ordinal-firstOrdinal)/ordinalRange;if(target<1/3)return p<1/3;if(target>2/3)return p>2/3;return p>=1/3&&p<=2/3;};
      let candidates=entries.filter((entry)=>inRegion(entry.ordinal)); if(!candidates.length)candidates=entries;
      const dialogueCandidates=candidates.filter((entry)=>entry.dialogue);if(dialogueCandidates.length)candidates=dialogueCandidates;
      candidates.sort((a,b)=>Math.abs(a.ordinal-desired)-Math.abs(b.ordinal-desired)||a.ordinal-b.ordinal);
      return candidates[0]?.segmentId||null;
    };
    const allOccurrences=allBySurface.get(normalized)||[];
    result.push({
      name:entries[0]!.surface,normalized,tokenCount,mentions:entries.length,chapterCount:chapterKeys.length,
      dialogueSegmentCount:dialogueEntries.length,regionCount:regions.size,score:Math.round(score*100)/100,chapterKeys,
      segmentIds:allOccurrences.map((entry)=>entry.segmentId).filter((id,index,all)=>all.indexOf(id)===index).slice(0,24),
      dialogueSegmentIds:allOccurrences.filter((entry)=>entry.dialogue).map((entry)=>entry.segmentId).filter((id,index,all)=>all.indexOf(id)===index).slice(0,12),
      earlySegmentId:closest(0.12),middleSegmentId:closest(0.5),lateSegmentId:closest(0.88),
    });
  }
  return result.sort((a,b)=>b.score-a.score||b.mentions-a.mentions||b.tokenCount-a.tokenCount||a.name.localeCompare(b.name)).slice(0,160);
}
/**
 * 归并跨段重复的句子/引语。归一后长度 < 12 或实词 < 3 的单元不算——
 * 过短的重复（`Yes.`、`He said.`）噪声太大，会把口头禅和真正反复出现的意象淹没。
 */
function collectRepeatedPhrases(segments:BookScanSegment[],units:BookTextUnit[],maxSegmentIds=16,maxGroups=80):RepeatedPhraseCandidate[] {
  const sourceById=new Map(segments.map((segment)=>[segment.id,segment.text]));
  const seen=new Map<string,{text:string;unitType:BookTextUnit['unitType'];segmentIds:string[];segmentIdSet:Set<string>;chapterKeys:string[];chapterKeySet:Set<string>}>();
  for(const unit of units) {
    const text=(sourceById.get(unit.segmentId)||'').slice(unit.start,unit.end).trim(),normalized=unit.normalized;
    const wordCount=normalized.split(' ').filter(Boolean).length;if(normalized.length<12||wordCount<3)continue;
    const key=normalized+'\u0000'+unit.unitType;
    const current=seen.get(key)||{text:text.slice(0,180),unitType:unit.unitType,segmentIds:[],segmentIdSet:new Set<string>(),chapterKeys:[],chapterKeySet:new Set<string>()};
    if(!current.segmentIdSet.has(unit.segmentId)){current.segmentIds.push(unit.segmentId);current.segmentIdSet.add(unit.segmentId);}
    if(!current.chapterKeySet.has(unit.chapterKey)){current.chapterKeys.push(unit.chapterKey);current.chapterKeySet.add(unit.chapterKey);}
    seen.set(key,current);
  }
  return Array.from(seen.values()).filter((value)=>value.segmentIds.length>1).map((value)=>({
    text:value.text,normalized:normalizePhrase(value.text),unitType:value.unitType,count:value.segmentIds.length,
    firstSegmentId:value.segmentIds[0]||null,lastSegmentId:value.segmentIds[value.segmentIds.length-1]||null,
    segmentIds:value.segmentIds.slice(0,Math.max(1,maxSegmentIds)),segmentIdsTruncated:value.segmentIds.length>Math.max(1,maxSegmentIds),
    chapterKeys:value.chapterKeys.slice(0,12),
  })).sort((a,b)=>b.count-a.count||b.chapterKeys.length-a.chapterKeys.length).slice(0,Math.max(1,maxGroups));
}
/** 扫描选项。`sourceLang` 可为 auto/unknown，此时按原文特征逐段推断语言。 */
export interface BookScanOptions {
  sourceLang?: string;
  maxRepeatedPhraseSegmentIds?: number;
  maxRepeatedPhraseGroups?: number;
  maxEntityMentions?: number;
  maxTextUnits?: number;
  maxQuantityMentions?: number;
}

/** 片段级特征可以各自独立计算，再按源文顺序合并。 */
export interface BookScanFeatureChunk {
  entityMentions: BookEntityMention[];
  entityMentionsDiscovered: number;
  textUnits: BookTextUnit[];
  textUnitsDiscovered: number;
  dialogueIndex: BookDialogueIndex[];
  quantityMentions: BookQuantityMention[];
  quantityMentionsDiscovered: number;
}

/**
 * 对给定片段集合做确定性特征扫描（实体提及、文本单元、对白索引、数量提及），返回可合并的 chunk。
 * 输入按 ordinal 排序，不改变原数组。
 */
export function scanBookSegmentFeatures(
  segmentsInput: BookScanSegment[],
  sourceLang = 'en',
  discoveredJapaneseOrganismNames?: readonly string[],
): BookScanFeatureChunk {
  const segments = segmentsInput.slice().sort((a, b) => a.ordinal - b.ordinal);
  const entities = collectEntityMentions(segments, sourceLang, discoveredJapaneseOrganismNames);
  const units = collectTextUnits(segments);
  const quantities = collectQuantityMentions(segments, sourceLang);
  return {
    entityMentions: entities.mentions,
    entityMentionsDiscovered: entities.discovered,
    textUnits: units.units,
    textUnitsDiscovered: units.discovered,
    dialogueIndex: collectDialogueIndex(segments, sourceLang),
    quantityMentions: quantities.mentions,
    quantityMentionsDiscovered: quantities.discovered,
  };
}

/**
 * 按块顺序拼接各分片的同类明细，达到 `limit` 即停。
 * 顺序即 ordinal 顺序，因此截断丢掉的总是尾部的块，不会让结果依赖调度时序。
 */
function mergeFeatureArrays<T>(
  chunks: readonly BookScanFeatureChunk[],
  select: (chunk: BookScanFeatureChunk) => readonly T[],
  limit: number,
): T[] {
  const merged: T[] = [];
  for (const chunk of chunks) {
    for (const item of select(chunk)) {
      if (merged.length >= limit) return merged;
      merged.push(item);
    }
  }
  return merged;
}

/** 把各分片的特征合并成完整扫描结果，并补齐 diagnostics 与截断标记。 */
function assembleBookScan(
  segments: BookScanSegment[],
  featureChunks: readonly BookScanFeatureChunk[],
  options: BookScanOptions = {},
): BookScanResult {
  // 分块区间连续且有序，因此合并后与串行扫描的顺序完全一致。
  const entityDiscovered = featureChunks.reduce((sum, item) => sum + item.entityMentionsDiscovered, 0);
  const textDiscovered = featureChunks.reduce((sum, item) => sum + item.textUnitsDiscovered, 0);
  const quantityDiscovered = featureChunks.reduce((sum, item) => sum + item.quantityMentionsDiscovered, 0);
  const entityResult = mergeFeatureArrays(featureChunks, (item) => item.entityMentions, MAX_ENTITY_MENTIONS);
  const textResult = mergeFeatureArrays(featureChunks, (item) => item.textUnits, MAX_TEXT_UNITS);
  const quantityResult = mergeFeatureArrays(featureChunks, (item) => item.quantityMentions, MAX_QUANTITY_MENTIONS);
  const entityLimit = Math.max(1, Math.min(MAX_ENTITY_MENTIONS, Math.floor(options.maxEntityMentions ?? MAX_ENTITY_MENTIONS)));
  const textLimit = Math.max(1, Math.min(MAX_TEXT_UNITS, Math.floor(options.maxTextUnits ?? MAX_TEXT_UNITS)));
  const quantityLimit = Math.max(1, Math.min(MAX_QUANTITY_MENTIONS, Math.floor(options.maxQuantityMentions ?? MAX_QUANTITY_MENTIONS)));
  const entityMentions = entityResult.slice(0, entityLimit);
  const textUnits = textResult.slice(0, textLimit);
  const quantityMentions = quantityResult.slice(0, quantityLimit);
  const chapters = getChapters(segments, String(options.sourceLang || 'en'));
  const dialogueIndex = featureChunks.flatMap((item) => item.dialogueIndex);
  return {
    segmentCount: segments.length,
    charCount: segments.reduce((sum, item) => sum + item.text.length, 0),
    chapterCount: chapters.length,
    dialogueSegmentCount: dialogueIndex.filter((item) => item.isDialogue).length,
    chapters,
    nameCandidates: collectNameCandidates(segments, entityMentions),
    repeatedPhrases: collectRepeatedPhrases(
      segments, textUnits,
      options.maxRepeatedPhraseSegmentIds ?? 16,
      options.maxRepeatedPhraseGroups ?? 80,
    ),
    entityMentions,
    textUnits,
    dialogueIndex,
    quantityMentions,
    indexDiagnostics: {
      entityMentionCount: entityMentions.length,
      entityMentionLimit: entityLimit,
      entityMentionsTruncated: entityDiscovered > entityMentions.length,
      textUnitCount: textUnits.length,
      textUnitLimit: textLimit,
      textUnitsTruncated: textDiscovered > textUnits.length,
      quantityMentionCount: quantityMentions.length,
      quantityMentionLimit: quantityLimit,
      quantityMentionsTruncated: quantityDiscovered > quantityMentions.length,
    },
  };
}

const MAX_BOOK_SCAN_WORKERS = 4;
const MIN_PARALLEL_SCAN_SEGMENTS = 12_000;
const MIN_PARALLEL_SCAN_CHARS = 1_000_000;

/**
 * 决定用几个 worker 分片扫描。`VOCAL_SAGA_BOOK_SCAN_WORKERS=0` 表示不起 worker
 * （退回主线程同步扫描）；未设置时取可用核数减一，最多 4 个。
 */
function configuredBookScanWorkers(): number {
  const raw = process.env.VOCAL_SAGA_BOOK_SCAN_WORKERS;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const requested = Number(raw);
    return requested === 0 ? 0 : Math.min(MAX_BOOK_SCAN_WORKERS, Math.max(1, requested));
  }
  return Math.min(MAX_BOOK_SCAN_WORKERS, Math.max(1, availableParallelism() - 1));
}

/**
 * 在独立 worker 里扫描一个分片。worker 用 message 回传结果或错误，
 * 两者任一后即 terminate，避免异常路径下线程悬挂。
 */
async function scanFeatureChunkInWorker(
  segments: BookScanSegment[],
  sourceLang = 'en',
  japaneseOrganismNames: readonly string[] = [],
): Promise<BookScanFeatureChunk> {
  return new Promise<BookScanFeatureChunk>((resolve, reject) => {
    const worker = new Worker(new URL('./bookScanWorker.mjs', import.meta.url), {
      workerData: { segments, sourceLang, japaneseOrganismNames },
    });
    let result: BookScanFeatureChunk | undefined;
    let workerError: Error | undefined;
    worker.on('message', (message: { ok?: boolean; features?: BookScanFeatureChunk; error?: string }) => {
      if (message?.ok && message.features) result = message.features;
      else workerError = new Error(message?.error || 'Book scan worker returned an invalid response.');
    });
    worker.once('error', (error: unknown) => { workerError = error instanceof Error ? error : new Error(String(error)); });
    worker.once('exit', (code) => {
      if (workerError) reject(workerError);
      else if (code !== 0) reject(new Error(`Book scan worker exited with code ${code}.`));
      else if (result) resolve(result);
      else reject(new Error('Book scan worker exited without returning features.'));
    });
  });
}

/**
 * 从持久化的片段特征重建完整 BookScanResult。
 * 聚合名称候选、重复表达和章节统计，但不重新扫描源文；
 * 返回 null 表示索引与当前源片段不完全匹配，调用方必须走完整扫描。
 */
export function assembleBookScanFromStoredFeatures(
  segmentsInput: BookScanSegment[],
  storedSegments: ReadonlyMap<string, {
    entityMentions: Array<{ surface: string; normalized: string; start: number; end: number; kind: string; dialogue: boolean }>;
    textUnits: Array<{ unitType: 'sentence' | 'quotation'; normalized: string; start: number; end: number }>;
    dialogue: { isDialogue: boolean; quoteCount: number; signals: string[]; quoteSpans: Array<{ start: number; end: number }>; score: number };
    quantityMentions: Array<{ surface: string; normalized: string; start: number; end: number; unit: string; unitFamily: string }>;
  }>,
  diagnostics: Record<string, any>,
  options: BookScanOptions = {},
): BookScanResult | null {
  const segments = segmentsInput.slice().sort((a, b) => a.ordinal - b.ordinal);
  if (storedSegments.size !== segments.length || segments.some((segment) => !storedSegments.has(segment.id))) return null;
  const segmentById = new Map(segments.map((segment) => [segment.id, segment]));
  const entityMentions: BookScanFeatureChunk['entityMentions'] = [];
  const textUnits: BookScanFeatureChunk['textUnits'] = [];
  const dialogueIndex: BookScanFeatureChunk['dialogueIndex'] = [];
  const quantityMentions: BookScanFeatureChunk['quantityMentions'] = [];
  for (const [segmentId, features] of storedSegments) {
    const segment = segmentById.get(segmentId)!;
    const common = { segmentId, ordinal: segment.ordinal, chapterKey: segment.contextPath || '正文' };
    entityMentions.push(...features.entityMentions.map((item) =>
      ({ ...common, ...item }) as BookScanFeatureChunk['entityMentions'][number]));
    textUnits.push(...features.textUnits.map((item) =>
      ({ ...common, ...item }) as BookScanFeatureChunk['textUnits'][number]));
    dialogueIndex.push({ ...common, ...features.dialogue } as BookScanFeatureChunk['dialogueIndex'][number]);
    quantityMentions.push(...features.quantityMentions.map((item) =>
      ({ ...common, ...item }) as BookScanFeatureChunk['quantityMentions'][number]));
  }
  const featureChunk: BookScanFeatureChunk = {
    entityMentions,
    entityMentionsDiscovered: Number(diagnostics.entityMentionCount || entityMentions.length) +
      (diagnostics.entityMentionsTruncated ? 1 : 0),
    textUnits,
    textUnitsDiscovered: Number(diagnostics.textUnitCount || textUnits.length) +
      (diagnostics.textUnitsTruncated ? 1 : 0),
    dialogueIndex,
    quantityMentions,
    quantityMentionsDiscovered: Number(diagnostics.quantityMentionCount || quantityMentions.length) +
      (diagnostics.quantityMentionsTruncated ? 1 : 0),
  };
  return assembleBookScan(segments, [featureChunk], options);
}

/**
 * 大书的并行 CPU 特征提取：按配置决定是否启用 Worker，小文档回退到同步实现。
 *
 * Worker 只计算可由原文重现的词项、对白、重复表达与数量特征，最终由主线程按 ordinal
 * 合并；输出必须与 scanBookSegments 的同步实现语义一致，所有 span 与 segmentId
 * 仍指向原文，因此候选排序、偏移与截断上限都是确定的。
 *
 * `VOCAL_SAGA_BOOK_SCAN_WORKERS=0` 关闭 Worker，1..4 限定 worker 数量。
 */
export async function scanBookSegmentsConcurrent(
  segmentsInput: BookScanSegment[],
  options: BookScanOptions = {},
  workerCountOverride?: number,
): Promise<BookScanResult> {
  const segments = segmentsInput.slice().sort((a, b) => a.ordinal - b.ordinal);
  const totalChars = segments.reduce((sum, item) => sum + item.text.length, 0);
  const rawEnvironmentSetting = process.env.VOCAL_SAGA_BOOK_SCAN_WORKERS;
  const validEnvironmentOverride = rawEnvironmentSetting !== undefined && /^\d+$/.test(rawEnvironmentSetting.trim());
  const configuredWorkers = workerCountOverride === undefined
    ? configuredBookScanWorkers()
    : Math.max(0, Math.min(MAX_BOOK_SCAN_WORKERS, Math.floor(workerCountOverride)));
  const forcedByConfig = workerCountOverride !== undefined || validEnvironmentOverride;
  const shouldParallelize = forcedByConfig ||
    segments.length >= MIN_PARALLEL_SCAN_SEGMENTS || totalChars >= MIN_PARALLEL_SCAN_CHARS;
  if (configuredWorkers < 2 || !shouldParallelize || segments.length < 2) {
    return scanBookSegments(segments, options);
  }

  const workerCount = Math.min(configuredWorkers, segments.length);
  const chunkSize = Math.ceil(segments.length / workerCount);
  const chunks: BookScanSegment[][] = [];
  for (let offset = 0; offset < segments.length; offset += chunkSize) {
    chunks.push(segments.slice(offset, offset + chunkSize));
  }
  const sourceLang = options.sourceLang || 'en';
  // 名称发现先基于全书执行一次，再广播给各 Worker，避免跨 chunk 的后续出现丢失实体标注。
  const japaneseOrganismNames = discoverJapaneseOrganismNames(segments, sourceLang);
  const featureChunks = await Promise.all(chunks.map((chunk) =>
    scanFeatureChunkInWorker(chunk, sourceLang, japaneseOrganismNames)));
  return assembleBookScan(segments, featureChunks, options);
}

/**
 * 同步全书扫描：单 chunk 特征提取 + 组装，既是大文档走 Worker 之外的路径，
 * 也是测试基线与并发结果的一致性参照。
 *
 * 该索引是词面/结构特征，不是语义解析器，也不能独立证明人物身份或关系。
 */
export function scanBookSegments(segmentsInput: BookScanSegment[], options: BookScanOptions = {}): BookScanResult {
  const segments = segmentsInput.slice().sort((a, b) => a.ordinal - b.ordinal);
  return assembleBookScan(segments, [scanBookSegmentFeatures(segments, options.sourceLang || 'en')], options);
}

/**
 * 根据全书特征索引制定有界抽样计划：覆盖开头/中部/结尾、分布式章节、高重要性名称，
 * 以及重复表达与对白密集的片段。短文档全量采样；长文档最多 MAX_SAMPLES 个样本，
 * 单样本最多 SAMPLE_TEXT_LIMIT 字符。
 *
 * 所有被选内容最终仍以原文 segment 为证据，统计分数只负责提高覆盖率，
 * 不得被下游当作模型事实。
 */
export function planBookSamples(segmentsInput:BookScanSegment[],scanInput?:BookScanResult,sampleLimit=MAX_SAMPLES):BookSamplePlan {
  const segments=segmentsInput.slice().sort((a,b)=>a.ordinal-b.ordinal),scan=scanInput||scanBookSegments(segments);
  const limit=Math.max(1,Math.min(MAX_SAMPLES,Math.floor(sampleLimit))),byId=new Map(segments.map((segment)=>[segment.id,segment]));
  const picked=new Map<string,{segment:BookScanSegment;reasons:Set<string>}>();let targetedNameCount=0;
  const add=(segment:BookScanSegment|undefined,reason:string,phaseLimit=limit)=>{
    if(!segment)return;const current=picked.get(segment.id);if(current){current.reasons.add(reason);return;}
    if(picked.size>=phaseLimit)return;picked.set(segment.id,{segment,reasons:new Set([reason])});
  };
  if(segments.length<=limit){for(const segment of segments)add(segment,'complete-short-document');}
  else {
    const baseLimit=Math.min(34,limit),first=segments[0],middle=segments[Math.floor((segments.length-1)/2)],last=segments[segments.length-1];
    add(first,'book-anchor:beginning',baseLimit);add(middle,'book-anchor:middle',baseLimit);add(last,'book-anchor:end',baseLimit);
    const targetChapterCount=Math.min(14,scan.chapters.length);
    for(let index=0;index<targetChapterCount;index++){
      const chapterIndex=targetChapterCount<=1?0:Math.round(index*(scan.chapters.length-1)/(targetChapterCount-1)),chapter=scan.chapters[chapterIndex]!;
      add(byId.get(chapter.firstSegmentId),'chapter-distribution:first:'+chapter.key,baseLimit);
      add(byId.get(chapter.middleSegmentId),'chapter-distribution:middle:'+chapter.key,baseLimit);
    }
    const entityPhaseLimit=Math.min(limit-24,48);
    const organismNames = new Set(scan.entityMentions.filter((item) => item.kind === 'organism').map((item) => item.normalized));
    // 物种候选优先进入 Context Graph 样本，避免常见人名占满名称抽样配额。
    const organismCandidates = scan.nameCandidates.filter((item) => organismNames.has(item.normalized)).slice(0, 6);
    const otherNameCandidates = scan.nameCandidates.filter((item) => !organismNames.has(item.normalized))
      .slice(0, MAX_NAME_CANDIDATES_FOR_SAMPLING - organismCandidates.length);
    const nameCandidates = [...organismCandidates, ...otherNameCandidates];
    for(const candidate of nameCandidates){
      if(picked.size>=entityPhaseLimit)break;
      add(byId.get(candidate.earlySegmentId||''),'entity-early:'+candidate.name,entityPhaseLimit);
      add(byId.get(candidate.middleSegmentId||''),'entity-middle:'+candidate.name,entityPhaseLimit);
      add(byId.get(candidate.lateSegmentId||''),'entity-late:'+candidate.name,entityPhaseLimit);
      if(Array.from(picked.values()).some((item)=>Array.from(item.reasons).some((reason)=>reason.endsWith(':'+candidate.name))))targetedNameCount++;
    }
    const phrasePhaseLimit=Math.min(limit-4,68);
    for(const phrase of scan.repeatedPhrases.slice(0,12)){
      if(picked.size>=phrasePhaseLimit)break;
      add(byId.get(phrase.firstSegmentId||phrase.segmentIds[0]||''),'repeated-phrase:first',phrasePhaseLimit);
      add(byId.get(phrase.lastSegmentId||phrase.segmentIds[phrase.segmentIds.length-1]||''),'repeated-phrase:last',phrasePhaseLimit);
    }
    const dialogueLimit=Math.min(limit,MAX_SAMPLES),dialogueByChapter=new Map<string,Array<{segment:BookScanSegment;score:number}>>();
    const dialogueScores=new Map(scan.dialogueIndex.map((item)=>[item.segmentId,item.score]));
    const dialogueIds=new Set(scan.dialogueIndex.filter((item)=>item.isDialogue).map((item)=>item.segmentId));
    for(const segment of segments){
      if(!dialogueIds.has(segment.id))continue;
      const score=dialogueScores.get(segment.id)||0,key=chapterTitle(segment),group=dialogueByChapter.get(key)||[];
      group.push({segment,score});dialogueByChapter.set(key,group);
    }
    for(const group of dialogueByChapter.values())group.sort((a,b)=>b.score-a.score||a.segment.ordinal-b.segment.ordinal);
    const orderedDialogueGroups=scan.chapters.map((chapter)=>dialogueByChapter.get(chapter.key)||[]).filter((group)=>group.length>0);
    let dialogueRank=0;
    while(picked.size<dialogueLimit&&orderedDialogueGroups.some((group)=>group.length>dialogueRank)){
      for(const group of orderedDialogueGroups){const entry=group[dialogueRank];if(!entry||picked.size>=dialogueLimit)continue;add(entry.segment,'dialogue-density:'+chapterTitle(entry.segment),dialogueLimit);}
      dialogueRank++;
    }
    const stride=Math.max(1,Math.floor(segments.length/Math.max(1,limit)));
    for(let index=0;index<segments.length&&picked.size<limit;index+=stride)add(segments[index],'uniform-backfill',limit);
  }
  const samples=Array.from(picked.values()).sort((a,b)=>a.segment.ordinal-b.segment.ordinal).map(({segment,reasons})=>({
    segment:{...segment,text:segment.text.slice(0,SAMPLE_TEXT_LIMIT)},reasons:Array.from(reasons).slice(0,8),
  }));
  const selectedReasonCounts:Record<string,number>={};
  for(const sample of samples)for(const reason of sample.reasons){const key=reason.split(':')[0]||reason;selectedReasonCounts[key]=(selectedReasonCounts[key]||0)+1;}
  return {samples,scan,diagnostics:{sampleLimit:limit,selectedSampleCount:samples.length,targetedNameCount,selectedReasonCounts}};
}
