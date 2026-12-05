// Isolated desktop profile; release qualification can enable the real runtime with a scripted provider.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runTests, downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } = require('@vscode/test-electron');
(async () => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-host-')));
  const workspace = path.join(temporary, 'workspace'), result = path.join(temporary, 'result.txt');
  await fs.mkdir(workspace);
  const workspaceFile = path.join(temporary, 'integration.code-workspace');
  await fs.writeFile(workspaceFile, JSON.stringify({ folders: [{ path: workspace }] }));
  try {
    const install = process.env.EUREKA_INSTALL_EXTENSION;
    const version = process.env.EUREKA_VSCODE_VERSION || '1.95.3';
    const executable = process.env.EUREKA_VSCODE_EXECUTABLE || await downloadAndUnzipVSCode(version);
    const extensions = path.join(temporary, 'extensions');
    const profile = path.join(temporary, 'profile');
    function installPackage(file) {
      const [cli, ...args] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
      execFileSync(cli, [...args, '--user-data-dir', profile, '--extensions-dir', extensions, '--install-extension', file, '--force', ...(process.env.EUREKA_MARKETPLACE_PREVIEW ? ['--pre-release'] : [])], { stdio: 'inherit' });
    }
    if (process.env.EUREKA_PROOF_IMAGE) {
      const fixture = process.env.EUREKA_PROOF_FIXTURE || path.resolve(__dirname, '../test/fixtures/core');
      await fs.cp(fixture, workspace, { recursive: true });
    }
    function launch(phase) {
      // The multi-file proof test operates the two visible workbench prompts.
      const workbenchDriver = process.env.EUREKA_PROOF_IMAGE && phase !== 'seed'
        ? ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'] : [];
      return runTests({
        vscodeExecutablePath: executable,
        extensionDevelopmentPath: path.resolve(__dirname, install ? '../test/driver' : '..'),
        extensionTestsPath: path.resolve(__dirname, '../dist/test/host.js'),
        extensionTestsEnv: { EUREKA_SMOKE_WORKSPACE: workspace, EUREKA_SMOKE_RESULT: result, EUREKA_INSTALLED_ROOT: install ? extensions : '', EUREKA_SMOKE_PROFILE: profile, EUREKA_UPGRADE_PHASE: phase },
        launchArgs: [workspaceFile, ...workbenchDriver, '--user-data-dir=' + profile, '--extensions-dir=' + extensions, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu', '--no-sandbox'],
      });
    }
    const previous = process.env.EUREKA_UPGRADE_FROM;
    if (previous) {
      if (!install || !process.env.EUREKA_PROOF_IMAGE) throw new Error('Upgrade tests require both packages and a proof runtime');
      installPackage(previous);
      await launch('seed');
    }
    if (install) installPackage(install);
    await launch(previous ? 'check' : '');
    process.stdout.write(await fs.readFile(result, 'utf8'));
    await fs.rm(temporary, { recursive: true, force: true });
  } catch (error) {
    console.error(error); console.error('Isolated test logs retained at ' + temporary); process.exitCode = 1;
  }
})();
