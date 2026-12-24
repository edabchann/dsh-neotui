// Self-host the checkout with the installed DSH CLI's dependencies. Do not
// install packages, write user profiles, or point the CLI at existing data.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const cliArg = process.env.DSH_TUI_TEST_CLI || (process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'lib/bin.js'));
if (!cliArg) throw Error('请先设置 DSH_TUI_TEST_CLI="$(command -v dsh)"');
const cli = realpathSync(cliArg);
const meta = JSON.parse(readFileSync(join(dirname(cli),'../package.json'),'utf8'));
const supportedDsh = /^(?:0\.3\.|0\.4\.)/.test(meta.version ?? '');
if (meta.name !== '@deepseek-ai/dsh' || !supportedDsh) throw Error('开发启动器需要 DSH 0.3.x 或 0.4.x 的 CLI 路径');
const root = dirname(import.meta.dirname);
const home = mkdtempSync(join(tmpdir(),'neotui-dev-'));
const profile = join(home,'profiles/dsh-neotui');
const modules = join(profile,'node_modules');
mkdirSync(modules,{recursive:true});
writeFileSync(join(profile,'package.json'),JSON.stringify({name:'dsh-profile-dsh-neotui',private:true,dependencies:{},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','dsh-neotui-app']}}}));
for (const name of ['cordis.yml','cordis.patch.yml']) writeFileSync(join(profile,name),'[]\n');
writeFileSync(join(profile,'pnpm-workspace.yaml'),'packages: []\n');
for (const name of ['src','cordis.patch.yml','package.json']) cpSync(join(root,'app',name),join(modules,'dsh-neotui-app',name),{recursive:true});
symlinkSync(root,join(modules,'dsh-neotui'),'dir');
for (const name of ['@deepseek-ai/dsh-cmdline','commander','@deepseek-ai/cordis']) {
  const link=join(modules,name);
  mkdirSync(dirname(link),{recursive:true});
  symlinkSync(dirname(findPackageJSON(name,cli)),link,'dir');
}
console.error(`隔离开发目录（退出后保留，可能含会话和凭据）：${home}`);
const result=spawnSync(process.execPath,[cli,'--profile','dsh-neotui',...process.argv.slice(2)],{
  env:{...process.env,DSH_HOME:home},stdio:'inherit',
});
if(result.error) throw result.error;
process.exitCode=result.status ?? 1;
