/**
 * 块 ID 唯一性 gate。
 *
 * block.id 是译文回填的唯一键：DOM 的 data-fanyi-block-id、服务端 JSON、
 * 缓存 HTML 都按它建 Map。Map.set 遇到重复 key 是静默覆盖，症状表现为
 * 「段落没译文」或「中英对不上」，从结果看不出是 ID 撞车。
 *
 * 因此所有产出 blocks 的抽取路径、所有按 id 建 Map 的消费路径都必须过这道 gate。
 */

export interface BlockLike {
  id: string;
  text?: string;
}

export interface BlockIdCollision {
  id: string;
  indexes: number[];
  texts: string[];
}

export function findBlockIdCollisions(
  blocks: ReadonlyArray<BlockLike>,
): BlockIdCollision[] {
  const positions = new Map<string, number[]>();
  blocks.forEach((block, index) => {
    const list = positions.get(block.id);
    if (list) list.push(index);
    else positions.set(block.id, [index]);
  });
  return Array.from(positions.entries())
    .filter(([, indexes]) => indexes.length > 1)
    .map(([id, indexes]) => ({
      id,
      indexes,
      texts: indexes.map((index) => (blocks[index]!.text ?? '').replace(/\s+/g, ' ').slice(0, 80)),
    }));
}

export function formatBlockIdCollisions(
  collisions: BlockIdCollision[],
  context: string,
): string {
  const details = collisions
    .map(({ id, indexes, texts }) =>
      `${id} × ${indexes.length} (index ${indexes.join('/')}): ${texts.map((text) => `"${text}"`).join(' | ')}`,
    )
    .join('; ');
  return `[BlockIdGuard] ${context}: duplicate block ids — ${details}`;
}

/**
 * 严格断言：重复 ID 直接抛错。
 *
 * 宁可让翻译明确失败，也不要静默串位——串位只能靠肉眼逐段比对才发现。
 */
export function assertUniqueBlockIds(
  blocks: ReadonlyArray<BlockLike>,
  context: string,
): void {
  const collisions = findBlockIdCollisions(blocks);
  if (collisions.length) {
    throw new Error(formatBlockIdCollisions(collisions, context));
  }
}
