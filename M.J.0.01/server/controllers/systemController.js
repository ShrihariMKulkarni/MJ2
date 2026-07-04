/**
 * JARVIS AI OS — System Controller
 * Execute shell commands, control volume/brightness, open/close apps,
 * and retrieve real system health metrics. (Cross-platform)
 */

import { Router } from "express";
import { exec } from "child_process";
import { promisify } from "util";
import si from "systeminformation";
import open from "open";
import os from "os";

const router = Router();
const execAsync = promisify(exec);

// Safety: maximum command output length
const MAX_OUTPUT = 8192;
const platform = os.platform();

// ─── System Stats (Real) ───
router.get("/stats", async (_req, res) => {
  try {
    const [cpu, mem, battery, osInfo, time, disk, net, graphics] = await Promise.all([
      si.currentLoad(),
      si.mem(),
      si.battery(),
      si.osInfo(),
      si.time(),
      si.fsSize(),
      si.networkStats(),
      si.graphics().catch(() => ({ controllers: [] })),
    ]);

    // Aggregate network stats
    const netTotal = (net || []).reduce(
      (acc, iface) => ({
        rxSec: acc.rxSec + (iface.rx_sec || 0),
        txSec: acc.txSec + (iface.tx_sec || 0),
      }),
      { rxSec: 0, txSec: 0 }
    );

    // Primary disk
    const primaryDisk = (disk || []).find(d => d.mount === "C:" || d.mount === "/") || disk?.[0] || {};

    // GPU info
    const gpu = graphics.controllers?.[0] || {};

    res.json({
      cpu: {
        usage: Math.round(cpu.currentLoad * 100) / 100,
        cores: cpu.cpus?.length || 0,
      },
      memory: {
        total: mem.total,
        used: mem.used,
        free: mem.free,
        usagePercent: Math.round((mem.used / mem.total) * 10000) / 100,
      },
      battery: {
        percent: battery.percent,
        charging: battery.isCharging,
        timeRemaining: battery.timeRemaining,
        hasBattery: battery.hasBattery,
      },
      gpu: {
        model: gpu.model || "N/A",
        utilizationPercent: gpu.utilizationGpu || 0,
        memoryUsedMB: gpu.memoryUsed || 0,
        memoryTotalMB: gpu.memoryTotal || 0,
        temperatureC: gpu.temperatureGpu || 0,
      },
      disk: {
        mount: primaryDisk.mount || "N/A",
        total: primaryDisk.size || 0,
        used: primaryDisk.used || 0,
        usagePercent: primaryDisk.use || 0,
      },
      network: {
        downloadBytesPerSec: Math.round(netTotal.rxSec),
        uploadBytesPerSec: Math.round(netTotal.txSec),
      },
      os: {
        platform: osInfo.platform,
        distro: osInfo.distro,
        release: osInfo.release,
        hostname: osInfo.hostname,
      },
      uptime: time.uptime,
    });
  } catch (err) {
    res.status(500).json({ error: `Failed to get system stats: ${err.message}` });
  }
});

// ─── Execute Terminal Command ───
router.post("/exec", async (req, res) => {
  const { command } = req.body;
  if (!command || typeof command !== "string") {
    return res.status(400).json({ error: "Missing 'command' string in body" });
  }

  // Block dangerous commands
  const blocked = ["format", "del /s", "rd /s", "rmdir /s", "shutdown", "restart", "reg delete", "rm -rf /"];
  const lower = command.toLowerCase().trim();
  if (blocked.some((b) => lower.startsWith(b))) {
    return res.status(403).json({ error: "Command blocked for safety" });
  }

  try {
    const options = { timeout: 15000, maxBuffer: 1024 * 1024 };
    if (platform === "win32") {
      options.shell = "powershell.exe";
    }
    
    const { stdout, stderr } = await execAsync(command, options);

    const output = (stdout || "").slice(0, MAX_OUTPUT);
    const errors = (stderr || "").slice(0, MAX_OUTPUT);

    res.json({ success: true, output, errors });
  } catch (err) {
    res.json({
      success: false,
      output: (err.stdout || "").slice(0, MAX_OUTPUT),
      errors: err.message.slice(0, MAX_OUTPUT),
      exitCode: err.code,
    });
  }
});

// ─── Open Application ───
router.post("/open-app", async (req, res) => {
  const { app: appName } = req.body;
  if (!appName) {
    return res.status(400).json({ error: "Missing 'app' in body" });
  }

  const appMapWin = {
    notepad: "notepad.exe",
    calculator: "calc.exe",
    explorer: "explorer.exe",
    cmd: "cmd.exe",
    powershell: "powershell.exe",
    chrome: "chrome",
    vscode: "code",
    spotify: "spotify",
  };
  
  const appMapMac = {
    notepad: "TextEdit",
    calculator: "Calculator",
    explorer: "Finder",
    terminal: "Terminal",
    chrome: "Google Chrome",
    vscode: "Visual Studio Code",
    spotify: "Spotify",
  };

  let executable = appName;
  if (platform === "win32") {
    executable = appMapWin[appName.toLowerCase()] || appName;
  } else if (platform === "darwin") {
    executable = appMapMac[appName.toLowerCase()] || appName;
  }

  try {
    if (platform === "darwin") {
      await execAsync(`open -a "${executable}"`);
    } else {
      await open.openApp(executable);
    }
    res.json({ success: true, message: `Opened ${appName}` });
  } catch {
    try {
      if (platform === "win32") {
        await execAsync(`Start-Process "${executable}"`, { shell: "powershell.exe", timeout: 10000 });
      } else if (platform === "linux") {
        await execAsync(`xdg-open "${executable}"`);
      }
      res.json({ success: true, message: `Opened ${appName}` });
    } catch (err2) {
      res.status(500).json({ error: `Could not open ${appName}: ${err2.message}` });
    }
  }
});

// ─── Close Application ───
router.post("/close-app", async (req, res) => {
  const { app: appName } = req.body;
  if (!appName) {
    return res.status(400).json({ error: "Missing 'app' in body" });
  }

  try {
    if (platform === "win32") {
      const processName = appName.toLowerCase().endsWith(".exe") ? appName : `${appName}.exe`;
      await execAsync(`taskkill /IM "${processName}" /F`, { shell: "powershell.exe", timeout: 10000 });
    } else {
      await execAsync(`pkill -f -i "${appName}"`);
    }
    res.json({ success: true, message: `Closed ${appName}` });
  } catch (err) {
    res.status(500).json({ error: `Could not close ${appName}: ${err.message}` });
  }
});

// ─── Volume Control ───
router.post("/volume", async (req, res) => {
  const { action, level } = req.body;

  try {
    if (platform === "win32") {
      const commands = {
        mute: `(New-Object -ComObject WScript.Shell).SendKeys([char]173)`,
        unmute: `(New-Object -ComObject WScript.Shell).SendKeys([char]173)`,
        up: `(New-Object -ComObject WScript.Shell).SendKeys([char]175)`,
        down: `(New-Object -ComObject WScript.Shell).SendKeys([char]174)`,
        set: `
          Add-Type -TypeDefinition @"
          using System.Runtime.InteropServices;
          public class Audio {
            [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);
          }
"@
          $wshell = New-Object -ComObject WScript.Shell
          1..50 | ForEach-Object { $wshell.SendKeys([char]174) }
          1..${Math.round((level || 50) / 2)} | ForEach-Object { $wshell.SendKeys([char]175) }
        `,
      };
      const cmd = commands[action];
      if (!cmd) return res.status(400).json({ error: "Invalid volume action" });
      await execAsync(cmd, { shell: "powershell.exe", timeout: 10000 });
      
    } else if (platform === "darwin") {
      if (action === "mute") await execAsync(`osascript -e "set volume with output muted"`);
      else if (action === "unmute") await execAsync(`osascript -e "set volume without output muted"`);
      else if (action === "set") await execAsync(`osascript -e "set volume output volume ${level}"`);
      else return res.status(400).json({ error: "Action not supported on macOS yet" });
    } else {
      return res.status(501).json({ error: "Volume control not implemented for this OS" });
    }
    
    res.json({ success: true, message: `Volume ${action}${level !== undefined ? ` to ${level}%` : ""}` });
  } catch (err) {
    res.status(500).json({ error: `Volume control failed: ${err.message}` });
  }
});

// ─── Brightness Control ───
router.post("/brightness", async (req, res) => {
  const { level } = req.body;
  if (level === undefined || level < 0 || level > 100) {
    return res.status(400).json({ error: "Brightness 'level' must be 0-100" });
  }

  try {
    if (platform === "win32") {
      const cmd = `(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1,${level})`;
      await execAsync(cmd, { shell: "powershell.exe", timeout: 10000 });
    } else if (platform === "darwin") {
      // macOS brightness via brightness CLI if available, otherwise just error
      return res.status(501).json({ error: "Brightness requires third-party tool on macOS" });
    }
    res.json({ success: true, message: `Brightness set to ${level}%` });
  } catch (err) {
    res.status(500).json({ error: `Brightness control failed: ${err.message}` });
  }
});

// ─── Screenshot ───
router.post("/screenshot", async (req, res) => {
  try {
    const timestamp = Date.now();
    const filePath = `${os.tmpdir()}/jarvis_screenshot_${timestamp}.png`;
    
    if (platform === "win32") {
      const cmd = `
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $bitmap = New-Object System.Drawing.Bitmap($screen.Width, $screen.Height)
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
        $bitmap.Save("${filePath.replace(/\\/g, "\\\\")}")
        $graphics.Dispose()
        $bitmap.Dispose()
        Write-Output "${filePath.replace(/\\/g, "\\\\")}"
      `;
      await execAsync(cmd, { shell: "powershell.exe", timeout: 15000 });
    } else if (platform === "darwin") {
      await execAsync(`screencapture -x "${filePath}"`);
    } else if (platform === "linux") {
      await execAsync(`scrot "${filePath}"`);
    }
    
    res.json({ success: true, filePath });
  } catch (err) {
    res.status(500).json({ error: `Screenshot failed: ${err.message}` });
  }
});

export default router;
