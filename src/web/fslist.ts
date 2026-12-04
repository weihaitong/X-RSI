// 只读文件列表：为输入框 @ 引用候选提供两个仓库的路径列表。绝不读文件内容。
// 匹配：q 空 → 全收；否则路径子串（忽略大小写）。排序：q 开头在前 → 路径长度升序 → 字典序。

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export type FsRepo = 'ersi' | 'llm-rsi';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const MAX_VISITED = 10000;

export async function listRepoFiles(
  q: string,
  roots: ReadonlyArray<{ repo: FsRepo; root: string }>,
  limit = 50,
): Promise<Array<{ repo: FsRepo; path: string }>> {
  const needle = q.trim().toLowerCase();
  const out: Array<{ repo: FsRepo; path: string }> = [];
  let visited = 0;
  for (const { repo, root } of roots) {
    if (out.length >= limit) break;
    const matched: string[] = [];
    async function walk(dir: string, rel: string): Promise<void> {
      if (matched.length >= limit || ++visited > MAX_VISITED) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return; // root 不存在 / 不可读 → 该仓库空结果
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (matched.length >= limit) return;
        if (ent.name.startsWith('.')) continue; // 隐藏文件/目录（含 .git）
        if (ent.isSymbolicLink()) continue; // 不跟进，防列表逃出仓库边界
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name)) continue;
          await walk(join(dir, ent.name), rel ? `${rel}/${ent.name}` : ent.name);
        } else {
          const path = rel ? `${rel}/${ent.name}` : ent.name;
          if (needle && !path.toLowerCase().includes(needle)) continue;
          matched.push(path);
        }
      }
    }
    await walk(root, '');
    matched.sort((a, b) => {
      const ap = a.toLowerCase().startsWith(needle) ? 0 : 1;
      const bp = b.toLowerCase().startsWith(needle) ? 0 : 1;
      if (ap !== bp) return ap - bp;
      if (a.length !== b.length) return a.length - b.length;
      return a.localeCompare(b);
    });
    for (const p of matched) {
      if (out.length >= limit) break;
      out.push({ repo, path: p });
    }
  }
  return out;
}
