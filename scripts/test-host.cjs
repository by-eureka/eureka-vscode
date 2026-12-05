// Uses an isolated VS Code profile and workspace. No model or Docker calls.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runTests, downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } = require('@vscode/test-electron');
(async () => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-host-')));
  const workspace = path.join(temporary, 'workspace'), result = path.join(temporary, 'result.txt');
  await fs.mkdir(workspace);
  try {
    const install = process.env.EUREKA_INSTALL_EXTENSION;
    const version = process.env.EUREKA_VSCODE_VERSION || '1.95.3';
    const executable = process.env.EUREKA_VSCODE_EXECUTABLE || await downloadAndUnzipVSCode(version);
    const extensions = path.join(temporary, 'extensions');
    const profile = path.join(temporary, 'profile');
    if (install) {
      const [cli, ...args] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
      execFileSync(cli, [...args, '--user-data-dir', profile, '--extensions-dir', extensions, '--install-extension', install, '--force', ...(process.env.EUREKA_MARKETPLACE_PREVIEW ? ['--pre-release'] : [])], { stdio: 'inherit' });
    }
    if (process.env.EUREKA_PROOF_IMAGE) {
      await fs.cp(path.resolve(__dirname, '../test/fixtures/core'), workspace, { recursive: true });
    }
    await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath: path.resolve(__dirname, install ? '../test/driver' : '..'),
      extensionTestsPath: path.resolve(__dirname, '../dist/test/host.js'),
      extensionTestsEnv: { EUREKA_SMOKE_WORKSPACE: workspace, EUREKA_SMOKE_RESULT: result, EUREKA_INSTALLED_ROOT: install ? extensions : '', EUREKA_SMOKE_PROFILE: profile },
      launchArgs: [workspace, '--user-data-dir=' + path.join(temporary, 'profile'), '--extensions-dir=' + path.join(temporary, 'extensions'), '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu', '--no-sandbox'],
    });
    process.stdout.write(await fs.readFile(result, 'utf8'));
    await fs.rm(temporary, { recursive: true, force: true });
  } catch (error) {
    console.error(error); console.error('Isolated test logs retained at ' + temporary); process.exitCode = 1;
  }
})();
