#!/usr/bin/env node
// 设备保障服务入口：默认在进程内启动合成台架（fixtures/session.json），
// 同时提供 HTTP(/api) 与 JSON 行控制端口。第一行 stdout 打印地址 JSON。
// 也可用 --bench-address '<json>' 或 --bench-address-file 连接已运行的 `npm run equipment`。
// 作为模块被 import 时不自动启动（与 tools/equipment.mjs 的主模块守卫一致）。
import { pathToFileURL } from 'node:url';
import { startFromCli, AssuranceService } from '../src/service.mjs';

export { AssuranceService, startFromCli };

export async function main(argv = process.argv.slice(2)) {
  const service = await startFromCli(argv);
  const shutdown = async () => {
    try { await service.close(); } catch {}
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return service;
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    console.error('[service] 启动失败：', err);
    process.exit(1);
  });
}
