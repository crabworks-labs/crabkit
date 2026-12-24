'use strict'
// The SDK owns installer generation. These tests pin the renderer contract for generated projects
// (unset options) and the declarative options products use instead of a hand-written .iss.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { testTempRoot } = require('../helpers/project-temp.cjs')
const {
  renderInnoScript, compileInnoSetup, buildWindowsInstaller, isccCandidates, findIscc, deterministicGuid,
} = require('../../project/scaffold-bundle.cjs')

const ROOT = require('../helpers/repository-root.cjs')
const META = Object.freeze({ name: 'Notes', identifier: 'com.acme.notes', version: '1.2.0', binaryName: 'notes', publisher: 'Acme', copyright: '© Acme' })
const render = (installer = {}, meta = META) => renderInnoScript({ meta, candidateDir: path.join(ROOT, 'target', 'package', 'candidate'), outputDir: path.join(ROOT, 'target', 'bundle', 'windows'), installer })
const line = (script, prefix) => script.split('\n').find(row => row.startsWith(prefix))

test('ISCC discovery falls back to the profile directory when LOCALAPPDATA is empty', t => {
  const home = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'iscc-home-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const empty = { LOCALAPPDATA: '', ProgramFiles: '', 'ProgramFiles(x86)': '' }
  // RED sample: an empty LOCALAPPDATA used to report an installed compiler as missing.
  assert.equal(findIscc(empty, { homedir: home }), null)
  assert.equal(isccCandidates(empty, { homedir: home }).length, 1)
  const installed = path.join(home, 'AppData', 'Local', 'Programs', 'Inno Setup 6')
  fs.mkdirSync(installed, { recursive: true })
  fs.writeFileSync(path.join(installed, 'ISCC.exe'), 'fixture')
  assert.equal(findIscc(empty, { homedir: home }), path.join(installed, 'ISCC.exe'))
  // An explicit LOCALAPPDATA still wins over the profile fallback.
  const local = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'iscc-local-'))
  t.after(() => fs.rmSync(local, { recursive: true, force: true }))
  fs.mkdirSync(path.join(local, 'Programs', 'Inno Setup 6'), { recursive: true })
  fs.writeFileSync(path.join(local, 'Programs', 'Inno Setup 6', 'ISCC.exe'), 'fixture')
  assert.equal(findIscc({ ...empty, LOCALAPPDATA: local }, { homedir: home }), path.join(local, 'Programs', 'Inno Setup 6', 'ISCC.exe'))
  // An explicit ISCC_EXE wins over every discovered location.
  assert.equal(isccCandidates({ ...empty, ISCC_EXE: 'custom-iscc' }, { homedir: home })[0], 'custom-iscc')
})

test('generated projects keep the default installer contract without any option', () => {
  const script = render()
  assert.equal(line(script, 'AppId='), `AppId={{${deterministicGuid('com.acme.notes')}`)
  assert.equal(line(script, 'AppName='), 'AppName=Notes')
  assert.equal(line(script, 'AppVersion='), 'AppVersion=1.2.0')
  assert.equal(line(script, 'AppPublisher='), 'AppPublisher=Acme')
  assert.equal(line(script, 'DefaultDirName='), 'DefaultDirName={autopf}\\Notes')
  assert.equal(line(script, 'DefaultGroupName='), 'DefaultGroupName=Notes')
  assert.equal(line(script, 'UninstallDisplayIcon='), 'UninstallDisplayIcon={app}\\notes.exe')
  assert.equal(line(script, 'UninstallDisplayName='), 'UninstallDisplayName=Notes')
  assert.equal(line(script, 'OutputBaseFilename='), 'OutputBaseFilename=notes-v1.2.0-setup')
  assert.equal(line(script, 'PrivilegesRequired='), 'PrivilegesRequired=lowest')
  assert.equal(line(script, 'SetupIconFile='), undefined, 'no icon is claimed when the project declares none')
  assert.equal(script.includes('[Languages]'), false)
  assert.equal(line(script, 'Compression='), 'Compression=lzma2/fast')
  assert.equal(line(script, 'SolidCompression='), 'SolidCompression=no')
  const files = script.slice(script.indexOf('[Files]'), script.indexOf('[Icons]'))
  assert.ok(files.includes(`Source: "${path.join(ROOT, 'target', 'package', 'candidate')}\\crabpad-native.exe"; DestDir: "{app}"; DestName: "notes.exe"; Flags: ignoreversion`), files)
  assert.ok(files.includes('Excludes: "crabpad-native.exe,run.cmd"; Flags: ignoreversion recursesubdirs createallsubdirs'), files)
  assert.equal(files.includes('nocompression'), false)
  assert.equal(line(script, 'Name: "{group}\\Uninstall Notes";'), 'Name: "{group}\\Uninstall Notes"; Filename: "{uninstallexe}"')
  assert.ok(line(script, 'Name: "{autodesktop}\\Notes";').endsWith('; Tasks: desktopicon'))
  assert.ok(script.includes('Parameters: "--root ""{app}"""'), 'the prebuilt host is launched with its package root')
  assert.equal(script.includes('[UninstallDelete]'), false)
  assert.ok(script.endsWith('Flags: nowait postinstall skipifsilent\n'))
})

test('installer options restyle the script for a product that ships its own executable', t => {
  const icon = path.join(fs.mkdtempSync(path.join(testTempRoot(ROOT), 'setup-icon-')), 'app.ico')
  fs.writeFileSync(icon, 'fixture')
  const script = render({
    appId: '{9C4E7A31-2F6B-4D18-8A55-7E0B1D6C2F4A}',
    displayName: 'Notes Pro',
    uninstallDisplayName: 'Notes Pro（预览）',
    publisher: 'Acme Ltd.',
    defaultDirName: '{autopf}\\NotesPro',
    defaultGroupName: 'Notes Pro',
    setupIcon: icon,
    outputBaseFilename: 'notes-pro-v1.2.0',
    privileges: 'admin',
    languages: [{ name: 'chinesesimplified', file: 'ChineseSimplified.isl' }],
    tasks: [{ name: 'desktopicon', description: '创建桌面快捷方式', groupDescription: '附加选项:' }],
    excludes: ['Data\\*'],
    uncompressed: ['asr\\*', 'media/*'],
    executable: null,
    launchParameters: '',
    labels: { shortcut: 'Notes Pro', uninstall: '卸载 Notes Pro', run: '装完就打开 Notes Pro' },
    uninstallDelete: ['{app}\\Data'],
  })
  assert.equal(line(script, 'AppId='), 'AppId={{9C4E7A31-2F6B-4D18-8A55-7E0B1D6C2F4A', 'a fixed AppId keeps upgrades in place')
  assert.equal(line(script, 'AppName='), 'AppName=Notes Pro')
  assert.equal(line(script, 'UninstallDisplayName='), 'UninstallDisplayName=Notes Pro（预览）')
  assert.equal(line(script, 'DefaultDirName='), 'DefaultDirName={autopf}\\NotesPro')
  assert.equal(line(script, 'SetupIconFile='), `SetupIconFile=${icon}`)
  assert.equal(line(script, 'OutputBaseFilename='), 'OutputBaseFilename=notes-pro-v1.2.0')
  assert.equal(line(script, 'PrivilegesRequired='), 'PrivilegesRequired=admin')
  assert.ok(script.includes('[Languages]\nName: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"'), script)
  assert.ok(script.includes('Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加选项:"'), script)
  const files = script.slice(script.indexOf('[Files]'), script.indexOf('[Icons]'))
  assert.equal(files.includes('DestName:'), false, 'the product executable is just part of the payload tree')
  assert.ok(files.includes('Excludes: "Data\\*,asr\\*,media/*";'), files)
  assert.ok(files.includes(`Source: "${path.join(ROOT, 'target', 'package', 'candidate')}\\asr\\*"; DestDir: "{app}\\asr"; Flags: ignoreversion recursesubdirs createallsubdirs nocompression`), files)
  assert.ok(files.includes(`\\media/*"; DestDir: "{app}\\media"; Flags: ignoreversion recursesubdirs createallsubdirs nocompression`), files)
  assert.equal(script.includes('Parameters:'), false, 'an empty launch command carries no Parameters')
  assert.equal(line(script, 'Name: "{group}\\Notes Pro";'), 'Name: "{group}\\Notes Pro"; Filename: "{app}\\notes.exe"; WorkingDir: "{app}"')
  assert.equal(line(script, 'Name: "{group}\\卸载 Notes Pro";'), 'Name: "{group}\\卸载 Notes Pro"; Filename: "{uninstallexe}"')
  assert.ok(script.includes('Description: "装完就打开 Notes Pro"; Flags: nowait postinstall skipifsilent'))
  assert.ok(script.endsWith('[UninstallDelete]\nType: filesandordirs; Name: "{app}\\Data"\n'), script)
})

test('installer options refuse values that would break the script instead of escaping them', t => {
  assert.throws(() => render({ appId: 'not-a-guid' }), /appId must be a GUID/)
  assert.throws(() => render({ privileges: 'poweruser' }), /Unsupported installer privileges/)
  assert.throws(() => render({ setupIcon: path.join(ROOT, 'assets', 'missing.ico') }), /Setup icon is missing/)
  assert.throws(() => render({ excludes: ['Data\\*"; Flags: malicious'] }), /must be a single unquoted line/)
  assert.throws(() => render({ executable: '..\\evil.exe' }), /plain \.exe file name or null/)
  assert.throws(() => render({ languages: [{ name: 'x' }] }), /need both name and file/)
})

test('compile step never trusts a stale Setup and surfaces compiler failures', t => {
  const dir = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'iscc-compile-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const issPath = path.join(dir, 'app.iss')
  const setupPath = path.join(dir, 'app.exe')
  fs.writeFileSync(issPath, 'fixture')
  fs.writeFileSync(setupPath, 'stale setup from an earlier run')
  const calls = []
  // RED sample: success without output must fail even though an old Setup sits in the output dir.
  assert.throws(() => compileInnoSetup({ iscc: 'fake', issPath, setupPath, cwd: dir, spawn: (...args) => { calls.push(args); return { status: 0 } } }),
    /Installer is missing or not a plain file/)
  assert.equal(fs.existsSync(setupPath), false, 'the stale Setup is removed before compiling')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'fake')
  assert.deepEqual(calls[0][1], [issPath])
  assert.equal(calls[0][2].cwd, dir)
  fs.mkdirSync(setupPath)
  assert.throws(() => compileInnoSetup({ iscc: 'fake', issPath, setupPath, cwd: dir, spawn: () => ({ status: 0 }) }),
    /Refusing to replace non-file installer output/)
  fs.rmdirSync(setupPath)
  assert.throws(() => compileInnoSetup({ iscc: 'fake', issPath, setupPath, cwd: dir, spawn: () => ({ status: 2 }) }), /ISCC failed \(exit=2\)/)
  assert.throws(() => compileInnoSetup({ iscc: 'fake', issPath, setupPath, cwd: dir, spawn: () => ({ status: null, signal: 'SIGTERM' }) }), /ISCC failed \(exit=SIGTERM\)/)
  assert.throws(() => compileInnoSetup({ iscc: 'fake', issPath, setupPath, cwd: dir, spawn: () => ({ error: new Error('spawn ENOENT') }) }), /ISCC could not start: spawn ENOENT/)
  assert.equal(compileInnoSetup({ iscc: 'fake', issPath, setupPath, cwd: dir, spawn: () => { fs.writeFileSync(setupPath, 'fresh'); return { status: 0 } } }), setupPath)
})

test('buildWindowsInstaller writes the script next to the Setup and returns both paths', t => {
  const dir = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'installer-build-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const payload = path.join(dir, 'payload')
  fs.mkdirSync(payload)
  const out = path.join(dir, 'out')
  const result = buildWindowsInstaller({
    payloadDir: payload, outputDir: out, meta: META, installer: { outputBaseFilename: 'notes-setup' },
    iscc: 'fake', spawn: (file, [script]) => { fs.writeFileSync(path.join(out, 'notes-setup.exe'), 'setup'); return { status: 0 } },
  })
  assert.equal(result.setup, path.join(out, 'notes-setup.exe'))
  assert.equal(result.script, path.join(out, 'notes-setup.iss'))
  const script = fs.readFileSync(result.script, 'utf8')
  assert.ok(script.includes(`OutputDir=${out}`), script)
  assert.ok(script.includes(`Source: "${payload}\\*"`), script)
  assert.throws(() => buildWindowsInstaller({ payloadDir: payload, outputDir: out, meta: META }), /ISCC\.exe not found/)
  assert.throws(() => buildWindowsInstaller({ payloadDir: payload, outputDir: out, iscc: 'fake' }), /needs application metadata/)
})
