import { describe, expect, it } from 'vitest';
import {
  assertUniqueBlockIds,
  findBlockIdCollisions,
} from '../lib/translate/blockIdGuard';

describe('blockIdGuard', () => {
  it('唯一 id 通过，空数组通过', () => {
    expect(() => assertUniqueBlockIds([], 'test')).not.toThrow();
    expect(() => assertUniqueBlockIds([
      { id: 'p3-0', text: 'A' },
      { id: 'p3-1', text: 'B' },
    ], 'test')).not.toThrow();
  });

  it('重复 id 抛错，错误信息带上下文、索引与文本，能直接定位串位', () => {
    const blocks = [
      { id: 'p3-0', text: 'Current use is well-' },
      { id: 'p3-1', text: 'Established and broadly positive.' },
      { id: 'p3-0', text: 'Substantial and broadly positive.' },
    ];
    expect(() => assertUniqueBlockIds(blocks, 'translateBlocksViaServer')).toThrow(
      /translateBlocksViaServer.*p3-0 × 2.*index 0\/2.*Current use is well-.*Substantial and broadly positive/,
    );
  });

  it('findBlockIdCollisions 报出全部重复组，不漏报', () => {
    const collisions = findBlockIdCollisions([
      { id: 'a', text: '1' },
      { id: 'b', text: '2' },
      { id: 'a', text: '3' },
      { id: 'b', text: '4' },
      { id: 'a', text: '5' },
    ]);
    expect(collisions.map(({ id, indexes }) => ({ id, indexes }))).toEqual([
      { id: 'a', indexes: [0, 2, 4] },
      { id: 'b', indexes: [1, 3] },
    ]);
  });

  it('缺 text 字段的 block 也能断言', () => {
    expect(() => assertUniqueBlockIds([{ id: 'x' }, { id: 'x' }], 'buildNodeMap')).toThrow(
      /buildNodeMap.*x × 2/,
    );
  });
});
