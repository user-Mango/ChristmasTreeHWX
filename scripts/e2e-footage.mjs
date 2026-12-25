// 真实手部照片回放入口：先构建，再带着 FOOTAGE=1 运行 footage.spec.ts。
//   npm run e2e:footage
import { spawnSync } from 'node:child_process';

const run = (args, env = process.env) => {
  const result = spawnSync('npx', args, { stdio: 'inherit', shell: true, env });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

run(['vite', 'build']);
run(['playwright', 'test', 'tests/e2e/footage.spec.ts'], { ...process.env, FOOTAGE: '1' });
