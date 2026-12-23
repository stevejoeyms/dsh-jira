import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { openMockHost } from './src/mock-host.mjs';
import { syntheticFixture } from './src/fixture.mjs';

const { jira, config, calls, principal, rows } = syntheticFixture();
const service = openMockHost({ jira });
try {
  console.log('仅限模拟：没有真实账号、网络调用或 DSH 审批。');
  console.log('已核验合成配置版本：', service.configure(config).version);
  const model = service.modelFor(principal);
  console.log('查询：', JSON.stringify(model.query('DEMO2-2'), null, 2));
  const viewer = service.hostFor(principal);
  const { batchId } = model.preview(rows);
  const ledger = viewer.ledger(batchId);
  console.log('完整台账（模拟 Host 从服务端快照读取）：', JSON.stringify(ledger, null, 2));
  console.log('批准前模拟写调用数：', calls.length);
  if (!stdin.isTTY || !stdout.isTTY) {
    console.log('非交互终端，不接受批准，只展示预览。');
  } else {
    const io = createInterface({ input:stdin, output:stdout });
    try {
      const reply = await io.question('核对整批台账后，输入“批准”；其他输入拒绝：');
      const result = viewer.decide({ batchId, digest:ledger.digest, decision:reply === '批准' ? 'approve' : 'reject' });
      console.log('回执：', JSON.stringify(result, null, 2));
      console.log('模拟写调用数：', calls.length);
    } finally { io.close(); }
  }
} finally { service.close(); }
