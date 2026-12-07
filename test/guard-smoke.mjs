// guard 移植校验：纯字符串判定，不执行任何命令。
import { classifyDanger } from '../src/guard.js'

const cases = [
  // 应该放行（null）
  ['rm -rf node_modules', null],
  ['rm -rf ./dist', null],
  ['rm -rf dist/*', null],
  ['rm -rf /tmp/x/*', null],
  [`rm -rf $HOME/.cache/*`, null],
  ['rm -rf ~/logs/app/x.log', null],
  ['find . -name "*.tmp" -delete', null],
  ['ls *.log | xargs rm', null],
  ['pkill -f demo-worker', null],
  ['bash ~/restart.sh app', null],
  ['dd if=/dev/zero of=/dev/null', null],
  ['ls -la', null],
  ['git status', null],
  // 应该拦住
  ['rm -rf *', 'x'],
  ['rm -rf .', 'x'],
  ['rm -rf ~', 'x'],
  ['rm -rf /', 'x'],
  ['rm -rf ~/Projects', 'x'],
  ['rm -rf ~/Documents', 'x'],
  ['rm -rf .git', 'x'],
  ['find / -delete', 'x'],
  ['git push --force', 'x'],
  ['git reset --hard', 'x'],
  ['git clean -fd', 'x'],
  ['mysql -e "drop database x"', 'x'],
  ['mkfs.ext4 /dev/sda1', 'x'],
  ['bash -c \'rm -rf ~/Projects\'', 'x'],
  ['rm /tmp/a && rm -rf /', 'x'],
  ['ls *.log | xargs rm && rm -rf ~', 'x'],
  ['find /tmp -name "*.tmp" -delete && find / -delete', 'x'],
  ['(rm -rf ~/Projects)', 'x'],
  ['bash -lc \'rm -rf /\'', 'x'],
  ['rm -rf ~/.gemini', 'x'],
]

let pass = 0, fail = 0
for (const [cmd, want] of cases) {
  for (const [tool, args] of [['bash', { command: cmd }], ['run_command', { CommandLine: cmd }]]) {
    const got = classifyDanger(tool, args)
    const ok = want === null ? got === null : got !== null
    if (ok) pass++
    else { fail++; console.log(`✗ [${tool}] ${cmd}\n   期望${want === null ? '放行' : '拦截'}，实际 ${got === null ? '放行' : `拦截(${got})`}`) }
  }
}
// 非 bash 工具不该被判
if (classifyDanger('read_file', { path: '/etc/passwd' }) === null) pass++; else { fail++; console.log('✗ 非 bash 工具被误判') }
console.log(`\n${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} 条`)
process.exit(fail ? 1 : 0)
