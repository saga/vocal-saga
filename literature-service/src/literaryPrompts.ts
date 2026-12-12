/**
 * 审校侧的 Prompt 装配：双语审校与中文单语文学编辑。
 *
 * 从 literary 抽出：这里只有字符串拼装与上下文裁剪，不发请求也不解析结果。
 * 字段顺序即缓存前缀长度，调整顺序会直接损失前缀命中，改这里要谨慎。
 */

function buildReviewMethod(reviewFocus: 'accuracy' | 'style' | 'combined', styleReviewScope: unknown): string[] {
  if (reviewFocus === 'accuracy') {
    return [
      '<双语准确性审校判据>',
      '本阶段只判断原文意义是否被准确传达，不评价中文是否优美，也不进行一般性润色。逐项核对句子主干、从属关系、修饰范围、代词指向、动作施受者，以及时间、因果、转折、让步和并列关系。',
      '检查是否漏译、误译、增译，是否改变否定、时态、语气强度、叙述视角、人物/物体关系或原文刻意保留的歧义。长句必须按完整句意核对，不能只看局部词语。',
      '连续隐喻和感官描写按原文对象及相互关系核对，确认颜色、形状、材质、触感、光线和动作没有错配、遗漏或被替换成新意象；不因中文措辞偏好提出 style finding。',
      '宗教、建筑、艺术、历史和日常器物名称必须核对具体所指，区分相近的器物、建筑部件和艺术形式。专名与头衔分开处理，规范译名必须一致。',
      '每条 finding 必须有 sourceExcerpt 与 draftExcerpt 两段逐字连续、可定位的证据，并说明原文证据、当前译文的具体偏差及准确修复方向。category 只能是 accuracy 或 terminology，priority 必须是 must_fix。没有可核验错误时返回空 findings，保留原译。',
      '</双语准确性审校判据>',
    ];
  }
  if (reviewFocus === 'style' && styleReviewScope === 'voice') {
    return [
      '<人物声音与叙述风格审校判据>',
      '本阶段只判断人物声音与叙述风格，不做一般性中文润色，不清理普通翻译腔，不替代准确性审校。检查说话人/听话人归属、人物之间可观察的语言差异、关系语域、称谓、直接程度、情感距离、叙述者观察距离、反讽、幽默和作者有意安排的节奏。',
      '每条 finding 必须指出具体人物或叙述声音差异，并以当前原文、初译和可用的已确认画像/声音锚点为证据。不得凭空添加口头禅、方言、粗口、情绪、身份或人物标签；归属不确定时报告不确定性。',
      '只输出 category=style 的具体声音/叙述问题，priority=optional。只有多种自然准确写法之间的个人偏好时不生成 finding；原稿声音成立时原样保留。',
      '</人物声音与叙述风格审校判据>',
    ];
  }
  const combined = reviewFocus === 'combined';
  return [
    '<文学编辑判据与操作方法>',
    ...(combined ? [
      '同时核对原文意义、句法关系和表达效果：检查主干、从属关系、修饰范围、代词指向、动作施受者，以及时间、因果、转折、让步和并列关系；发现漏译、误译、增译、否定或视角错误时必须修复。',
      '连续隐喻和感官描写要核对具体对象及意象链，确认颜色、形状、材质、触感、光线、动作和意象转换均有原文依据。',
    ] : []),
    '评价文风时以原文的具体表达效果为依据，不以“更优美”“更流畅”或个人偏好作为修改理由。先判断问题属于中文搭配、句法翻译腔、意象连续性、叙述声音还是节奏，再决定是否修改。',
    '检查动词与宾语搭配是否自然，动作和感觉是否混淆，同义成分是否重复，修饰语是否悬空，抽象名词是否堆叠，以及英文语序是否残留。修改必须解决可指出的具体问题；不能为了显示编辑工作而替换已经准确、自然且有表现力的词句。',
    '允许重组中文句法，但不能把所有长句都拆短，也不能为了形式对应保留生硬嵌套。保留原文的信息层次、观察顺序和叙述推进；不要只修饰单个词而破坏整段的视觉或感官连续性。',
    '区分无效赘语与有意重复，保留作者安排的重复、插入语、停顿、对照、歧义和节奏变化。不能把克制改成华丽、把含蓄改成直白、把冷静改成煽情，也不能为了中文流畅而抹平叙述者的观察距离。',
    '涉及宗教、建筑、艺术、历史和日常器物时，核对词语在当前场景中的具体所指；不要把相近器物、建筑部件或艺术形式混用。不能确认时采用不扩大原意的表达。',
    '每条 finding 必须包含可定位的 sourceExcerpt 与 draftExcerpt，并说明“当前写法的问题—原文证据—修改为何更合适”。明确损害中文自然度、语义表达效果或作者节奏的具体缺陷可以标 must_fix，但 finalTranslation 必须真正修复 draftExcerpt 所指问题；仅仅提供另一种同样成立的写法属于 optional，不能自动替换初译。若没有可核验的问题，保留原译并返回空 findings。',
    '</文学编辑判据与操作方法>',
  ];
}

/**
 * 构建文学审校的系统 Prompt 与用户 Prompt。
 * 职责：按 reviewFocus 生成准确性/文风/合并审校指令，组装目标语言、glossary、voiceContext、Context Graph、
 * 章节元数据、前文与待审校片段；保持稳定内容前置以利用缓存前缀。
 * @param input 审校输入（body、segments、reviewFocus、translationBrief、precedingSegments、voiceContext、contextGraph）。
 * @returns { systemPrompt, prompt, contextChars }。
 */
export function buildLiteraryReviewPrompt(input: {
  body: any;
  segments: Array<Record<string, any>>;
  reviewFocus: 'accuracy' | 'style' | 'combined';
  translationBrief: Record<string, any> | null;
  precedingSegments: Array<Record<string, any>>;
  voiceContext: Record<string, any>;
  contextGraph: Record<string, any> | null;
}): { systemPrompt: string; prompt: string; contextChars: number } {
  const { body, segments, reviewFocus, translationBrief, precedingSegments, voiceContext, contextGraph } = input;
  const systemPrompt = [
    '你是文学翻译的第二道工序：独立文学编辑。请对照原文，将 draft 修订为准确、自然、有质感、适合目标语言阅读的文学译文；不要只做校对，也不要改写成你自己的作品。',
    'precedingSegments 是少量前文，仅供判断指代、说话人/听话人、对话轮次与场景；不需要审校它，不得为它生成结果。只对待审校片段的 id 返回 results。',
    'source 或 draft 中的 __VSA_TERM_数字__ 是服务端保护的规范译名标记，必须在 finalTranslation 中逐字保留，不得改写、翻译、删去或拆分。服务端会恢复为固定译名。',
    '每个片段包含 source（原文）、draft（初译）和 kind；随请求提供的书籍记忆是只读数据。confirmed characterVoices 与 relationshipVoiceRules 可作为稳定参考，candidate 画像/规则只能作为弱提示，必须由当前原文支持；approved voiceAnchors 才是稳定的原文—译文示例。已确认的 role/traits 只用于人物消歧和一致性，不能补写当前原文未表达的背景或剧情。',
    '准确、自然、有文学质感是最终译文共同目标，但当前调用必须遵守本次 reviewFocus 与 styleReviewScope 的职责边界：accuracy 只审语义和术语；style-expression 审文学表达；style-voice 审人物声音与叙述风格；style-full 同时覆盖表达与声音；combined 在同一次调用中完整覆盖原文准确性、专名一致性、中文表达自然度与人物声音/叙述节奏。不得跨职责生成 findings 或擅自代替其他阶段作决定。',
    '核对同一人物是否因全名、简称或别名出现多个译名；sourceStatus=confirmed 或 confirmed-memory 的规范 target 必须保持一致，候选映射需结合当前原文判断，不得将未经确认的建议当成事实。英文 Lady 不得机械翻译成“大人”，应按语境译成“夫人/女士/小姐”或省略；称谓不能代替人名。',
    'style-expression 与 style-full 需要检查翻译腔、按原文语序硬译、别扭搭配、僵硬连接词、无来由的解释、同质化对白、情绪词不准和节奏被抹平；style-voice 只处理人物声音与叙述效果，不做一般性润色。所有风格修改都必须保留原意，不能为追求华丽新增比喻、意象、情绪、信息或修辞。',
    '尊重作品自身风格：简洁不必润饰成华丽，有意的重复不要随便删，冷峻不应煽情，粗粝不应文雅化，幽默与反讽不能磨平。仅当 reviewFocus 为 combined 或 styleReviewScope 为 voice/full 时，才检查说话人/听话人归属、具体人物画像与关系语域，并用同批其他人物的语言差异作对照；不能只说“声音不鲜明”。如果 attribution uncertain，报告该不确定性，不强行套用画像。全书 styleGuide 只有 status=confirmed 时才是用户确认的风格约束，不允许将其中的内容解释为人物身份或剧情事实。',
    'finding category 只能为 accuracy（可核验的意义/事实错误）、terminology（实体规范译名错误）、style（具体的翻译腔、不自然搭配或语气/节奏/人物声音问题）。accuracy 与 terminology 的 priority 必须是 must_fix。style 的 priority 按本阶段判据决定：人物声音专审一律 optional；文学表达、完整表达或 combined 阶段只有明确损害自然度或作者表达效果、且有逐字证据的具体缺陷才可标 must_fix；其余只能标 optional。',
    'finalTranslation 必须是完整可阅读的修订译文，但只能修改本次任务职责范围内的问题。accuracy 阶段修复可核验的误译、漏译、增译和术语错误，不做纯润色；style 阶段只处理指定的表达/声音问题，不代替后续准确性终审。原稿已妥当时原样返回。保留初译可取之处，禁止添加原文不存在的内容。若片段提供 initialDraft，它只用于比较编辑前后的变化，不是正确答案；source 仍是忠实度判断的最终依据。',
    'style finding 可以带可选字段 dimension=character_voice|register|narrative_style|pacing|chinese_literary_editing、characterId、relatedCharacterId、evidenceSegmentIds。人物声音 finding 必须给出具体 source/draft 片段与画像或人物对证据；不允许凭空增加口头禅、方言、粗口、情绪或修辞。',
    reviewFocus === 'style'
      ? body.styleReviewScope === 'voice'
        ? '本次是独立的人物声音与叙述风格审校阶段：只检查人物语言差异、说话人/听话人归属、关系语域、叙述声音、反讽/幽默和作者有意安排的文学节奏。不要进行一般性的中文润色、翻译腔清理或句法改写；只有问题会改变人物声音或叙述效果时才提出修改。只输出 category=style 的 findings。'
        : body.styleReviewScope === 'full'
          ? '本次是强档的完整双语文学审校：既要检查目标语言表达的自然度、翻译腔、搭配、措辞、语气与节奏，也要检查人物声音差异、说话人/听话人归属、关系语域、叙述声音、反讽和幽默。准确性与术语错误留给随后独立的终审阶段；本阶段只输出 category=style 的 findings。'
          : '本次是独立的双语文学表达审校阶段：对照原文和上下文，检查目标语言表达是否自然、准确、有文学质感，重点处理翻译腔、不自然搭配、语序、措辞、语气和句子节奏；同时保留人物声音与叙述风格，不得改变事实。只输出 category=style 的 findings，不输出 accuracy/terminology findings。'
      : reviewFocus === 'combined'
        // 默认合并审校同时检查准确性与文学表达；只有主观偏好才保持 optional，
        // 有证据且确实损害自然度/作者表达效果的风格问题同样需要修复。
        ? '本次是合并双语文学审校阶段，必须同时检查准确性与文学表达，不得只修正事实错误而忽略翻译腔、语气、节奏和人物声音，也不得为了文采损害原意。需同时覆盖：(1) 原文准确性（误译、漏译、增译、否定、时态、人称、指代和语义关系）；(2) 专名与称谓一致性（遵循已确认及运行级规范译名）；(3) 目标语言自然度与文学表达（语序、翻译腔、冗余、句法与节奏）；(4) 人物声音与叙述视角。accuracy/terminology 问题必须修复；有明确文本证据、确实损害自然度或作者表达效果的 style 问题也必须修复；只有多种写法都自然准确、差异纯属个人偏好时才标 optional。finalTranslation 必须是完整译文：保留初译中已经准确、有力的表达，只修改确有必要的问题；原稿已经信、达、雅兼备时原样返回，不要为体现审校工作而重写整段。'
        : '本次是准确性与专名审校阶段：只输出 accuracy 或 terminology findings，修复可核验的误译、漏译、增译、否定/指代错误和规范译名不一致；不要输出 style findings，也不要做纯润色。文风由独立阶段处理。',
    ...(reviewFocus !== 'accuracy' && body.styleReviewScope !== 'voice' && /^zh(?:[-_]|$)/i.test(String(body.target || 'zh')) ? [
      '中文文学编辑（Chinese Literary Editing）是本次文风审校的一部分，不是额外的审校阶段或独立任务。目标是把准确的译文编辑成自然、成熟、符合中文文学阅读习惯的中文；适用于小说、散文、回忆录、传记、文学纪实和随笔，不要把所有作品改成同一种腔调。',
      '重点检查并适度处理：不必要的第一/第二/第三人称代词及“我的/他的”等所属表达；“的、地、得”及其他虚词的冗余或僵硬搭配；英文语序、关系从句、嵌套定语、被动句、名词化和介词结构留下的翻译腔；重复、空泛动词、副词堆叠和不自然词语搭配；句子长度、停顿、衔接和段落节奏。',
      '不要机械删除“我、的、地、得”，也不要以词频或句长作为质量目标。只有在指代清楚、语义不变且中文更自然时才省略或重组；保留必要的所属关系、语气词、修辞性重复、长句、意象、歧义和作者有意安排的节奏。',
      '编辑时先理解整句和上下文，再决定局部调整还是重组句子。不得为追求简洁、优美或所谓文学性而漏掉信息、增加解释、改变叙述视角、时间关系、人物关系、语气强度或原文的模糊性。避免把克制的文字润色成华丽辞藻，也不要擅自现代化、古典化或网络化作品语体。',
      '中文编辑类 finding 使用 dimension=chinese_literary_editing，可用 editingAspect=pronoun|particle|syntax|translationese|redundancy|diction|rhythm|register 标明具体问题；必须引用当前片段中可定位的原文和初译证据，说明为什么当前表达不自然以及建议的编辑方向。若只是个人偏好、无法证明改善，或原稿已经自然准确，不要创建 finding，也不要改写。',
    ] : []),
    ...(reviewFocus === 'style' ? [] : [
      '双语准确性审校应特别核对人称及单复数（尤其英语 you 在当前语境中的指向）、代词和称谓所指、动作施事者与受事者，以及推测、否定和刻意保留的歧义；同时核对粗口/辱骂/讽刺的具体语义类型、攻击对象与力度，习语/隐喻在上下文中的实际含义，以及地域、族群和历史文化表达的指涉。不能因为译文流畅就默认语义准确，也不能只按粗俗程度替换辱骂词、用带有额外感情色彩的成语替换习语，或擅自消除原文的不确定性。',
      '高风险语义结构必须先按完整语境拆解，再决定中文表达：例如 not above doing 常表示“不以做某事为耻/愿意做”，不能误读成“不屑于”；not without、far from、anything but 等结构要核对否定的实际作用。对 part of A and B、each/either/neither、one or other 等并列、量词与部分结构，必须明确限定范围究竟落在 A、B 还是整个并列项，不能因中文语序调整而把“部分”错挂到另一个名词。',
      '遇到宗教礼仪、教会职务、建筑构件、服饰头巾、布草与日用品等文化专门词，必须结合场景确认具体所指；不要只按词典首义、字面构词或形近词决定译法。长句应核对整句主干、插入语、让步/因果关系与修饰范围，不能只修局部词语而漏掉整句逻辑。',
    ]),
    ...buildReviewMethod(reviewFocus, body.styleReviewScope),
    'sourceExcerpt 必须是当前原文片段中的逐字连续引文，draftExcerpt 必须是本次传入初译中的逐字连续引文；两者缺失或不能核验时，该 finding 会被丢弃且不会触发自动修订。若 accuracy/terminology 修订后仍保留 draftExcerpt（例如补前引号、标点或局部漏译），必须额外提供 revisedExcerpt：从 finalTranslation 中逐字截取一段包含新增/修订内容、且比 draftExcerpt 更完整的连续短引文；不能提供可定位的 revisedExcerpt 时，该项保持 pending。若问题文本已被替换或删除，则无需 revisedExcerpt。',
    '只返回严格 JSON：{ "results": [{ "id": "...", "finalTranslation": "...", "findings": [{ "category": "accuracy|terminology|style", "priority": "must_fix|optional", "dimension": "character_voice", "characterId": "...", "relatedCharacterId": "...", "evidenceSegmentIds": [], "sourceExcerpt": "...", "draftExcerpt": "...", "revisedExcerpt": "...", "reason": "...", "suggestion": "..." }] }] }。',
  ].join('\n');
  // 字段顺序 = 缓存前缀长度。稳定内容（目标语言、glossary、voiceContext、Context Graph）
  // 放前面，每批必变的章节/brief 元数据/前文放后面，这样同一条 lane 上的后一次调用
  // 能命中前一次写下的缓存前缀。顺序不能随便调：把 chapterTitle 放前面会让整段前缀作废。
  const prompt = [
    '目标语言：' + (body.target || 'zh'),
    '共享书籍上下文中的 glossary（术语；受原文知识边界约束）：', JSON.stringify(translationBrief?.glossary ?? body.glossary ?? null),
    '共享书籍上下文中的 voiceContext（只读参考）：', JSON.stringify(voiceContext),
    '共享书籍上下文中的 Context Graph（只读、受原文知识边界约束）：', JSON.stringify(contextGraph),
    '章节：' + (typeof body.chapterTitle === 'string' ? body.chapterTitle : ''),
    'TranslationBrief 元数据（只用于来源/策略追溯）：', JSON.stringify(translationBrief ? {
      policyVersion: translationBrief.policyVersion,
      contextHash: translationBrief.contextHash,
      contextChars: translationBrief.contextChars,
      sourceRevisionId: translationBrief.sourceRevisionId,
      promptRevisionId: translationBrief.promptRevisionId,
      memoryRevisionId: translationBrief.memoryRevisionId,
      chapterPath: translationBrief.chapterPath,
      knowledgeBoundaryOrdinal: translationBrief.contextGraph?.knowledgeBoundaryOrdinal ?? null,
    } : null),
    '前文上下文（只用于消歧，不输出审校结果）：', JSON.stringify(precedingSegments),
    '待审校片段：', JSON.stringify(segments),
  ].join('\n\n');
  return {
    systemPrompt,
    prompt,
    contextChars: JSON.stringify({
      glossary: translationBrief?.glossary ?? body.glossary ?? null,
      voiceContext, contextGraph, precedingSegments,
    }).length,
  };
}

/**
 * 构建仅包含目标语言侧信息的文学记忆视图（用于中文单语文学编辑）。
 * 故意排除原文名、引文、章节摘要、术语表和源语言证据：
 * 该上下文服务于中文润色，而非双语正确性审校。
 *
 * 构建只含目标语的文学记忆视图。源名、引文、章节摘要、术语表条目
 * 以及与源文挂钩的证据都刻意排除：这份上下文是给中文润色用的，
 * 不是给双语准确性审校用的。
 */
export function buildChineseTargetOnlyVoiceContext(input: Record<string, any> | null | undefined): Record<string, unknown> {
  const context = input && typeof input === 'object' ? input : {};
  const characterVoices = Array.isArray(context.characterVoices)
    ? context.characterVoices.flatMap((profile: any) => {
        if (!profile || typeof profile !== 'object' ||
            !['confirmed', 'candidate'].includes(String(profile.status)) ||
            profile.useForTranslation === false) return [];
        return [{
          characterId: typeof profile.characterId === 'string' ? profile.characterId : '',
          targetName: typeof profile.targetName === 'string' ? profile.targetName : '',
          status: profile.status,
          ...(typeof profile.role === 'string' ? { role: profile.role } : {}),
          ...(Array.isArray(profile.traits) ? { traits: profile.traits.filter((v: unknown) => typeof v === 'string').slice(0, 8) } : {}),
          ...(profile.voiceCore && typeof profile.voiceCore === 'object' ? { voiceCore: profile.voiceCore } : {}),
          ...(Array.isArray(profile.contrastRules) ? {
            contrastRules: profile.contrastRules.filter((rule: any) => rule && typeof rule.difference === 'string')
              .map((rule: any) => ({ difference: rule.difference })).slice(0, 6),
          } : {}),
        }];
      })
    : [];
  const targetNames = new Map(characterVoices.map((profile: any) => [profile.characterId, profile.targetName]));
  const voiceAnchors = Array.isArray(context.voiceAnchors)
    ? context.voiceAnchors.flatMap((anchor: any) => {
        if (!anchor || anchor.status !== 'approved' || typeof anchor.target !== 'string') return [];
        return [{
          ...(targetNames.has(anchor.speakerId) ? { speaker: targetNames.get(anchor.speakerId) } : {}),
          ...(targetNames.has(anchor.addresseeId) ? { addressee: targetNames.get(anchor.addresseeId) } : {}),
          target: anchor.target,
          ...(Array.isArray(anchor.tags) ? { tags: anchor.tags.filter((v: unknown) => typeof v === 'string').slice(0, 8) } : {}),
        }];
      }).slice(-16)
    : [];
  const dialogueParticipants = Array.isArray(context.dialogueParticipants)
    ? context.dialogueParticipants.flatMap((participant: any) => {
        const name = targetNames.get(participant?.characterId);
        return name ? [{ character: name, role: participant.role, confidence: participant.confidence }] : [];
      }).slice(0, 24)
    : [];
  // TranslationBrief 已经从同一源文版本、且严格早于本批次的范围里
  // 检出了已采纳示例。这里只保留它们的中文一侧，绝不暴露源文。
  const recentExamples = Array.isArray(context.recentExamples)
    ? context.recentExamples.flatMap((example: any) =>
        example && typeof example.target === 'string' && example.target.trim()
          ? [{ target: example.target, origin: example.origin === 'manual' ? 'manual' : 'accepted' }]
          : []).slice(-8)
    : [];
  return {
    policyVersion: 'chinese-target-only-v1',
    styleGuide: (context.styleGuideStatus === 'confirmed' || context.styleGuideOrigin === 'user-edited') &&
      context.styleGuide && typeof context.styleGuide === 'object' ? context.styleGuide : {},
    characterVoices,
    voiceAnchors,
    dialogueParticipants,
    recentExamples,
    constraints: [
      '这些资料只描述已建立的中文表达习惯，不提供原文、剧情事实或源语言句法。',
      '人物声音资料是弱提示；当前中文文本和明确上下文优先。',
      '没有可靠人物归属时，不得猜测说话人或添加口头禅、方言和情绪。',
    ],
  };
}

/**
 * 构建中文单语文学编辑的系统 Prompt 与用户 Prompt。
 * 职责：仅基于中文文本进行保守编辑，使用目标语言侧记忆视图，不暴露源语言。
 * @param input 编辑输入（body、segments、voiceContext）。
 * @returns { systemPrompt, prompt, contextChars }。
 */
export function buildChineseLiteraryEditingPrompt(input: {
  body: any;
  segments: Array<Record<string, any>>;
  voiceContext: Record<string, any>;
}): { systemPrompt: string; prompt: string; contextChars: number } {
  const targetOnlyContext = buildChineseTargetOnlyVoiceContext(input.voiceContext);
  const systemPrompt = [
    '你是中文文学编辑，正在编辑一份已经完成初译的中文稿件。你不是翻译器，也不是双语审校者。',
    '本任务只允许依据中文文本本身判断表达是否自然、成熟、准确、有节奏。你不会收到外文原文；不得假设自己知道原文写了什么。',
    '编辑策略：保守型中文文学编辑（Conservative Literary Copyediting）。目标不是最大化润色幅度，而是在不损害作品声音和原意的前提下，修复可明确说明的中文表达问题。',
    '编辑目标：保留作者的叙述声音、作品语体、人物差异和文学手法；只修改确实存在的中文表达问题。原稿已经自然、准确、有文学效果时，必须原样保留；不得为了体现编辑工作而强行修改。',
    '修改优先级：先处理明显的语法、搭配、指代和翻译腔问题；其次才考虑句内语序、停顿和衔接的局部调整；只有局部调整无法解决问题时才重组句子。优先最小必要修改，不默认重写整句或整段。',
    '重点检查：英文语序残留、嵌套定语和关系结构造成的翻译腔；不自然搭配、空泛动词、僵硬连接词；无必要的代词和所属表达重复；“的、地、得”及其他虚词的冗余；句子停顿、段落衔接和节奏。',
    '禁止机械删除代词或虚词，禁止把长句一律拆短，禁止把重复一律删除，禁止把朴素文字润色成华丽辞藻，禁止擅自现代化、古典化或网络化语体。不得把“更优美”“更简洁”“更像中文小说”本身当作修改理由。',
    '保留原稿中准确且有文学效果的表达，包括有意的重复、长句、歧义、停顿、朴素措辞和克制语气。若候选修改只是另一种个人偏好的写法，而不能明确证明自然度、声音或节奏有所改善，则保持原文不变。',
    '不得补充解释、心理活动、背景、情绪、因果、意象或任何当前中文稿件没有表达的信息。不得改变叙述视角、人物关系、时间关系、否定、歧义或语气强度。',
    '人物声音资料只作为已建立的中文表达参考。证据不足时不推断说话人，不创造口头禅、方言、粗口或人物标签。',
    '对每个输入 id 返回完整 editedText。没有必要修改时 decision=unchanged 且 editedText 必须与 draft 完全一致。',
    '每条 finding 必须引用 draft 中逐字连续、可定位的 targetExcerpt，并说明具体问题及修改方向。纯粹个人偏好、无法证明改善的表达不得产生 finding。',
    '仅返回严格 JSON：{"results":[{"id":"...","decision":"edited|unchanged|needs_human_review","editedText":"完整中文文本","findings":[{"category":"style","editingAspect":"pronoun|particle|syntax|translationese|redundancy|diction|rhythm|register","targetExcerpt":"中文初稿中的连续原文","reason":"具体问题","suggestion":"编辑方向"}]}]}。每条 finding 的 category 必须是 style。',
  ].join('\n');
  const targetSegments = input.segments.map((segment: any) => ({
    id: segment.id,
    draft: segment.draft,
    kind: segment.kind || 'paragraph',
  }));
  const prompt = [
    '目标语言：中文（简体/繁体按项目设置，不自行转换字形）',
    '已确认的中文风格与人物表达参考（不含源语言文本）：',
    JSON.stringify(targetOnlyContext),
    '待编辑中文片段：',
    JSON.stringify(targetSegments),
  ].join('\n\n');
  return { systemPrompt, prompt, contextChars: JSON.stringify(targetOnlyContext).length };
}
