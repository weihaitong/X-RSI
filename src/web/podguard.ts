// podguard：wbterm 操作前的 pod 身份自动核对（铁律自动化）。
// 触发面：web 层 spawn job 子进程时注入 ERSI_POD_GUARD 环境变量；
// shell.ts 的 runCli 在每次 wbterm 操作前先 hostname 核对，不符即阻断（绝不带病执行）。
// 纯 CLI 使用不设该变量 → 行为与现在完全一致（操作员纪律仍适用）。

import type { TargetProfile } from '../config.ts';
import type { Plan } from '../plan.ts';

/** 由计划候选 pod 角色推导预期 pod 身份；档案未登记 pods → 返回空对象（身份核对停用，告警一次）。 */
export function guardEnvFor(profile: TargetProfile, plan: Plan): NodeJS.ProcessEnv {
  const role = plan.candidates[0]?.pod;
  const expected = role && profile.pods ? profile.pods[role] : undefined;
  if (!expected) {
    process.stderr.write('ersi podguard: target profile has no pods registry — identity check disabled for this run\n');
    return {};
  }
  return { ERSI_POD_GUARD: JSON.stringify({ expected }) };
}
