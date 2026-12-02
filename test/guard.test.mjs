// 命名守卫：E-RSI 全仓库（代码/文档/命名）不得出现任何其他 Agent 编排框架的品牌名
// （Global Constraints）。禁令字面量本身会触发正则，故按拼接构造（见 ledger Ruling）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const scanRoots = ['src', 'bin', 'docs', 'test', 'config'];
const forbiddenBrand = new RegExp('Loop' + 'Agent', 'i');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = lstatSync(p); // 不跟随符号链接：悬空链接不再 ENOENT（fixtures 历史残留的防御）
    if (st.isDirectory() && !st.isSymbolicLink()) walk(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

test('no forbidden naming anywhere in the repo', () => {
  const files = [join(repoRoot, 'package.json')];
  for (const d of scanRoots) {
    if (!existsSync(join(repoRoot, d))) continue;
    files.push(...walk(join(repoRoot, d)));
  }
  const offenders = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (forbiddenBrand.test(text)) offenders.push(f);
  }
  assert.deepEqual(offenders, [], `forbidden naming found in: ${offenders.join(', ')}`);
});
