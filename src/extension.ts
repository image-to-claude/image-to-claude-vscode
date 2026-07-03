import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, exec } from 'child_process';

// Only Claude Code-specific panel commands — no generic chat commands that open Copilot
const CLAUDE_PANEL_COMMANDS = [
  'claude-code.focusChat',
  'claude-code.openChat',
  'anthropic.claude-code.focusChat',
  'workbench.view.extension.claude-code',
];

export function activate(context: vscode.ExtensionContext) {
  const cmd = vscode.commands.registerCommand('image-to-claude.pasteImage', async () => {
    await pasteImageToClaude();
  });
  context.subscriptions.push(cmd);
}

async function pasteImageToClaude(): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showErrorMessage('Image to Claude: No workspace folder open.');
    return;
  }
  const workspaceRoot = workspaceFolders[0].uri.fsPath;

  const config = vscode.workspace.getConfiguration('imageToClaude');
  const saveFolder: string = config.get('saveFolder') ?? '.claude/screenshots';
  const prefix: string = config.get('filenamePrefix') ?? 'screenshot';
  const insertMethod: string = config.get('insertMethod') ?? 'auto';

  const timestamp = buildTimestamp();
  const filename = `${prefix}_${timestamp}.png`;
  const absoluteDir = path.join(workspaceRoot, saveFolder);
  const absolutePath = path.join(absoluteDir, filename);
  const relativePath = path.join(saveFolder, filename).replace(/\\/g, '/');

  try {
    fs.mkdirSync(absoluteDir, { recursive: true });
  } catch (err) {
    vscode.window.showErrorMessage(`Image to Claude: Could not create folder: ${String(err)}`);
    return;
  }

  const ok = saveClipboardImage(absolutePath);
  if (!ok) {
    vscode.window.showWarningMessage('Image to Claude: No image in clipboard. ' + getPlatformHint());
    return;
  }

  // auto mode: if a Claude Code terminal is running, use it — otherwise try panel inject
  const effectiveMethod = insertMethod === 'auto' ? detectBestMethod() : insertMethod;

  if (effectiveMethod === 'terminal') {
    const claudeTerminal = findClaudeTerminal();
    if (claudeTerminal) {
      claudeTerminal.show(); // focus it
      await delay(150);
      claudeTerminal.sendText(relativePath, false);
    } else {
      // no Claude terminal found — create one and send path
      const t = vscode.window.createTerminal('Claude Code');
      t.show();
      await delay(300);
      t.sendText(relativePath, false);
    }
    vscode.window.showInformationMessage(
      `Image to Claude: Saved ${filename} — path sent to terminal. Press Enter to submit.`
    );
    return;
  }

  if (effectiveMethod === 'inject') {
    // Panel inject: restore image to clipboard, focus Claude panel, send Ctrl+V
    restoreImageToClipboard(absolutePath);
    const focused = await focusClaudePanel();
    if (!focused) {
      // Panel not found — fall back to clipboard copy + message
      await vscode.env.clipboard.writeText(relativePath);
      vscode.window.showWarningMessage(
        `Image to Claude: Claude Code panel not found. Path copied to clipboard — paste it manually.`
      );
      return;
    }
    await delay(350);
    sendCtrlV();
    vscode.window.showInformationMessage(`Image to Claude: ${filename} → pasted into Claude panel as [image].`);
    return;
  }

  // clipboard mode
  await vscode.env.clipboard.writeText(relativePath);
  vscode.window.showInformationMessage(`Image to Claude: Saved ${filename} — path copied to clipboard.`);
}

/** Returns 'terminal' if a Claude Code terminal is open, otherwise 'inject'. */
function detectBestMethod(): string {
  return findClaudeTerminal() ? 'terminal' : 'inject';
}

/** Finds the terminal running Claude Code, if any. */
function findClaudeTerminal(): vscode.Terminal | undefined {
  return vscode.window.terminals.find(t =>
    t.name.toLowerCase().includes('claude')
  );
}

/** Tries Claude Code-specific panel commands. Returns true if one succeeded. */
async function focusClaudePanel(): Promise<boolean> {
  for (const cmd of CLAUDE_PANEL_COMMANDS) {
    try {
      await vscode.commands.executeCommand(cmd);
      return true;
    } catch {
      // try next
    }
  }
  return false;
}

/** Saves clipboard image to destPath via platform shell. Returns true on success. */
function saveClipboardImage(destPath: string): boolean {
  try {
    if (process.platform === 'win32') {
      const script = [
        'Add-Type -Assembly System.Windows.Forms',
        '$img = [System.Windows.Forms.Clipboard]::GetImage()',
        'if ($img -eq $null) { exit 1 }',
        '$img.Save([string]$env:IMG_DEST)',
        'exit 0',
      ].join('; ');
      execFileSync(
        'powershell.exe',
        ['-STA', '-NoProfile', '-NonInteractive', '-Command', script],
        { env: { ...process.env, IMG_DEST: destPath }, timeout: 8000 }
      );
      return true;
    }
    if (process.platform === 'darwin') {
      try {
        execFileSync('pngpaste', [destPath], { timeout: 5000 });
        return true;
      } catch {
        execFileSync('osascript', [
          '-e', `set png_data to the clipboard as «class PNGf»`,
          '-e', `set f to open for access POSIX file "${destPath}" with write permission`,
          '-e', `write png_data to f`,
          '-e', `close access f`,
        ], { timeout: 5000 });
        return true;
      }
    }
    if (process.platform === 'linux') {
      try {
        execFileSync('sh', ['-c', `xclip -selection clipboard -t image/png -o > "${destPath}"`], { timeout: 5000 });
      } catch {
        execFileSync('sh', ['-c', `xsel --clipboard --output > "${destPath}"`], { timeout: 5000 });
      }
      const stat = fs.statSync(destPath);
      if (stat.size === 0) { fs.unlinkSync(destPath); return false; }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Restores a saved PNG file back into the OS clipboard as an image (Windows only). */
function restoreImageToClipboard(imagePath: string): void {
  if (process.platform !== 'win32') { return; }
  try {
    const script = [
      'Add-Type -Assembly System.Windows.Forms',
      'Add-Type -Assembly System.Drawing',
      '$img = [System.Drawing.Image]::FromFile([string]$env:IMG_SRC)',
      '[System.Windows.Forms.Clipboard]::SetImage($img)',
      '$img.Dispose()',
    ].join('; ');
    execFileSync(
      'powershell.exe',
      ['-STA', '-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...process.env, IMG_SRC: imagePath }, timeout: 5000 }
    );
  } catch {
    // non-fatal
  }
}

/** Sends Ctrl+V to the currently focused window via OS-level keystroke. */
function sendCtrlV(): void {
  if (process.platform === 'win32') {
    const script = 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^v")';
    exec(`powershell.exe -STA -NoProfile -NonInteractive -WindowStyle Hidden -Command "${script}"`);
    return;
  }
  if (process.platform === 'darwin') {
    exec(`osascript -e 'tell application "System Events" to keystroke "v" using command down'`);
    return;
  }
  if (process.platform === 'linux') {
    exec(`xdotool key ctrl+v`);
  }
}

function getPlatformHint(): string {
  if (process.platform === 'darwin') { return 'Install pngpaste: brew install pngpaste'; }
  if (process.platform === 'linux') { return 'Install xclip: sudo apt install xclip'; }
  return 'Take a screenshot first (Win+Shift+S).';
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildTimestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function deactivate() {}
