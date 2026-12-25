// 联动测试：auto 的 solver 客户端 <-> solver 网关的 /v1 协议。
//
// 需要一个跑着的求解服务（本地假内核也行，只要 /v1/* 可用）：
//   SOLVER_BASE=http://127.0.0.1:18880 SOLVER_TOKEN=test-token node test/solver-client.test.mjs
// 没设 SOLVER_BASE 时整段跳过（CI 里不会因为没起服务而红）。

import assert from 'node:assert/strict';
import {
  SolverError, solverConfig, solverHealth, solverEgress, solverRegisterEgress,
  solverUnregisterEgress, solverSubmitJob, solverGetJob, solverRunJob,
  solveXiaomiCheckinTokenViaSolver, describeSolverError, solverOverview,
} from '../src/solver.js';

const BASE = process.env.SOLVER_BASE || '';
const TOKEN = process.env.SOLVER_TOKEN || 'test-token';

if (!BASE) {
  console.log('SKIP: 未设置 SOLVER_BASE');
  process.exit(0);
}

function makeCtx() {
  return {
    env: { CAPTCHA_API_BASE: BASE, CAPTCHA_API_KEY: TOKEN, SOLVER_POLL_INTERVAL_MS: '300' },
    fetch: (...args) => fetch(...args),
    now: () => Date.now(),
  };
}

const ctx = makeCtx();
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log('  PASS  ' + name);
  } catch (err) {
    failures.push(name);
    console.log('  FAIL  ' + name + ' -> ' + String((err && err.stack) || err).split('\n').slice(0, 3).join(' | '));
  }
}

assert.equal(solverConfig(ctx).apiBase, BASE);

await check('health 返回 kernel/egress/jobs', async () => {
  const data = await solverHealth(ctx);
  assert.equal(data.service, 'miclub-checkin-solver');
  assert.ok(data.kernel && data.egress && data.jobs);
});

await check('注册/列出/注销手机出口', async () => {
  await solverRegisterEgress(ctx, { name: 'phone-smoke', endpoint: '127.0.0.1:10808', kind: 'phone', ttlSec: 60 });
  const data = await solverEgress(ctx);
  assert.ok(data.nodes.some((n) => n.name === 'phone-smoke' && n.kind === 'phone'));
  const removed = await solverUnregisterEgress(ctx, 'phone-smoke');
  assert.equal(removed.removed, true);
});

await check('提交作业拿到 jobId，轮询到终态', async () => {
  const submitted = await solverSubmitJob(ctx, 'xiaomi.checkin-token', { locale: 'zh_CN', timeoutMs: 20000 });
  assert.ok(submitted.job.id.startsWith('job_'));
  let job = submitted.job;
  for (let i = 0; i < 100 && !['done', 'failed', 'cancelled'].includes(job.state); i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    job = (await solverGetJob(ctx, submitted.job.id)).job;
  }
  assert.ok(['done', 'failed', 'cancelled'].includes(job.state), '作业没有进入终态：' + job.state);
  if (job.state === 'failed') {
    assert.ok(job.error && job.error.code, '失败必须带 error.code');
    assert.notEqual(job.error.code, 'E_INTERNAL', '本地没有内核时不该是 E_INTERNAL');
  }
});

await check('Idempotency-Key 复用同一作业', async () => {
  const key = 'smoke-' + Date.now();
  const a = await solverSubmitJob(ctx, 'egress.refresh', {}, { idempotencyKey: key });
  const b = await solverSubmitJob(ctx, 'egress.refresh', {}, { idempotencyKey: key });
  assert.equal(a.job.id, b.job.id);
  assert.equal(b.reused, true);
});

await check('未知作业类型报 E_BAD_REQUEST', async () => {
  await assert.rejects(
    () => solverSubmitJob(ctx, 'not-a-job', {}),
    (err) => err instanceof SolverError && err.code === 'E_BAD_REQUEST',
  );
});

await check('solverRunJob 失败时抛 SolverError 且带 code', async () => {
  await assert.rejects(
    () => solverRunJob(ctx, 'xiaomi.checkin-token', { timeoutMs: 20000 }, { timeoutMs: 30000 }),
    (err) => {
      assert.ok(err instanceof SolverError);
      assert.ok(['E_KERNEL', 'E_NO_EGRESS', 'E_EGRESS_FAIL'].includes(err.code), 'code=' + err.code);
      return true;
    },
  );
});

await check('solveXiaomiCheckinTokenViaSolver 把失败包成 AppError(UPSTREAM)', async () => {
  await assert.rejects(
    () => solveXiaomiCheckinTokenViaSolver(ctx, { timeoutMs: 30000 }),
    (err) => {
      assert.equal(err.code, 'UPSTREAM');
      assert.equal(err.captcha, true);
      assert.ok(typeof err.message === 'string' && err.message.includes('获取签到校验 token 失败'));
      return true;
    },
  );
});

await check('describeSolverError 给出中文提示', async () => {
  const text = describeSolverError(new SolverError('E_NO_EGRESS', '出口池为空'));
  assert.ok(text.includes('出口池为空'));
  assert.ok(text.includes('手机出口 App'));
});

await check('solverOverview 聚合 health + egress', async () => {
  const overview = await solverOverview(ctx);
  assert.equal(overview.configured, true);
  assert.ok(overview.health && overview.egress);
});

if (failures.length) {
  console.log(`\nFAILED ${failures.length}: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('\nALL PASS');
