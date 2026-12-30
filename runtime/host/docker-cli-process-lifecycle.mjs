/**
 * Fail-closed Docker CLI orphan termination.
 * Linux uses pidfds; Windows uses a handle-bound Process object.
 */
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
const execFile = promisify(execFileCallback);

function validText(value, max = 512) {
  return typeof value === "string" && value.length > 0 &&
    value.trim() === value && value.length <= max;
}
function validate(command) {
  if (!command || typeof command !== "object" || Array.isArray(command) ||
      !Number.isSafeInteger(command.pid) || command.pid < 1 ||
      !validText(command.executionRef, 128) ||
      !validText(command.containerName, 128) ||
      !validText(command.imageDigest, 256) ||
      !Number.isSafeInteger(command.graceMs) || command.graceMs < 100 ||
      command.graceMs > 10_000 ||
      !command.expectedLabels || typeof command.expectedLabels !== "object" ||
      Object.keys(command.expectedLabels).length !== 9 ||
      Object.values(command.expectedLabels).some(value => !validText(value, 512)) ||
      command.expectedLabels["cormia.execution-ref"] !== command.executionRef ||
      command.expectedLabels["cormia.image-digest"] !== command.imageDigest) {
    throw new TypeError("Docker CLI process identity command is invalid.");
  }
}

const LINUX = String.raw\`
import json, os, select, signal, sys
pid = int(sys.argv[1])
p = json.loads(sys.argv[2])
def emit(status, reason):
    print(json.dumps({"status": status, "reasonCode": reason}))
if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
    emit("blocked", "DOCKER_CLI_PIDFD_UNAVAILABLE"); sys.exit(0)
try:
    fd = os.pidfd_open(pid, 0)
except ProcessLookupError:
    emit("already_exited", "DOCKER_CLI_PROCESS_ALREADY_EXITED"); sys.exit(0)
except Exception:
    emit("blocked", "DOCKER_CLI_PROCESS_INSPECTION_FAILED"); sys.exit(0)
try:
    try:
        exe = os.readlink("/proc/%d/exe" % pid)
        argv = [x.decode("utf-8", "strict") for x in open("/proc/%d/cmdline" % pid, "rb").read().split(bytes([0])) if x]
    except ProcessLookupError:
        emit("already_exited", "DOCKER_CLI_PROCESS_ALREADY_EXITED"); sys.exit(0)
    except Exception:
        emit("blocked", "DOCKER_CLI_PROCESS_INSPECTION_FAILED"); sys.exit(0)
    expected = p["expectedLabels"]
    marker = p["containerName"] in argv or any(v in argv for v in expected.values())
    if not marker:
        emit("pid_reused", "DOCKER_CLI_PID_NO_LONGER_OWNED"); sys.exit(0)
    valid = (os.path.basename(exe) == "docker" and
             ["--context", "default", "run"] == next((argv[i:i+3] for i in range(len(argv)-2) if argv[i] == "--context"), []) and
             "--pull=never" in argv and "--name" in argv and
             p["containerName"] in argv and p["imageDigest"] in argv and
             all(v in argv for v in expected.values()))
    if not valid:
        emit("blocked", "DOCKER_CLI_PROCESS_IDENTITY_MISMATCH"); sys.exit(0)
    try:
        signal.pidfd_send_signal(fd, signal.SIGTERM)
    except ProcessLookupError:
        emit("already_exited", "DOCKER_CLI_PROCESS_ALREADY_EXITED"); sys.exit(0)
    except Exception:
        emit("blocked", "DOCKER_CLI_PROCESS_TERMINATION_FAILED"); sys.exit(0)
    poller = select.poll(); poller.register(fd, select.POLLIN)
    if poller.poll(p["graceMs"]):
        emit("terminated", "DOCKER_CLI_PROCESS_TERMINATED"); sys.exit(0)
    try:
        signal.pidfd_send_signal(fd, signal.SIGKILL)
    except ProcessLookupError:
        emit("terminated", "DOCKER_CLI_PROCESS_TERMINATED"); sys.exit(0)
    except Exception:
        emit("blocked", "DOCKER_CLI_PROCESS_FORCE_TERMINATION_FAILED"); sys.exit(0)
    if poller.poll(5000):
        emit("terminated", "DOCKER_CLI_PROCESS_TERMINATED")
    else:
        emit("blocked", "DOCKER_CLI_PROCESS_EXIT_NOT_CONFIRMED")
finally:
    os.close(fd)
\`;

const WINDOWS = String.raw\`
$ErrorActionPreference = 'Stop'
$targetPid = [int]$env:CORMIA_DOCKER_CLI_PID
$p = $env:CORMIA_DOCKER_CLI_PAYLOAD | ConvertFrom-Json
function Emit([string]$s, [string]$r) {
  @{ status = $s; reasonCode = $r } | ConvertTo-Json -Compress | Write-Output
}
try { $proc = [Diagnostics.Process]::GetProcessById($targetPid) }
catch [ArgumentException] { Emit 'already_exited' 'DOCKER_CLI_PROCESS_ALREADY_EXITED'; exit 0 }
catch { Emit 'blocked' 'DOCKER_CLI_PROCESS_INSPECTION_FAILED'; exit 0 }
try {
  $native = Get-CimInstance Win32_Process -Filter "ProcessId = $targetPid" -ErrorAction Stop
  if ($null -eq $native) { Emit 'already_exited' 'DOCKER_CLI_PROCESS_ALREADY_EXITED'; exit 0 }
  $cmd = [string]$native.CommandLine
  $exe = [string]$native.ExecutablePath
  $marker = $cmd.Contains([string]$p.containerName)
  foreach ($value in $p.expectedLabels.PSObject.Properties.Value) {
    if ($cmd.Contains([string]$value)) { $marker = $true }
  }
  if (-not $marker) { Emit 'pid_reused' 'DOCKER_CLI_PID_NO_LONGER_OWNED'; exit 0 }
  $valid = ([IO.Path]::GetFileName($exe) -ieq 'docker.exe') -and
    $cmd.Contains('--context') -and $cmd.Contains('default') -and
    $cmd.Contains('run') -and $cmd.Contains('--pull=never') -and
    $cmd.Contains('--name') -and $cmd.Contains([string]$p.containerName) -and
    $cmd.Contains([string]$p.imageDigest)
  foreach ($property in $p.expectedLabels.PSObject.Properties) {
    if (-not $cmd.Contains([string]$property.Value)) { $valid = $false }
  }
  if (-not $valid) { Emit 'blocked' 'DOCKER_CLI_PROCESS_IDENTITY_MISMATCH'; exit 0 }
  $proc.Kill()
  if ($proc.WaitForExit([int]$p.graceMs + 5000)) {
    Emit 'terminated' 'DOCKER_CLI_PROCESS_TERMINATED'
  } else { Emit 'blocked' 'DOCKER_CLI_PROCESS_EXIT_NOT_CONFIRMED' }
} catch { Emit 'blocked' 'DOCKER_CLI_PROCESS_TERMINATION_FAILED' }
finally { if ($null -ne $proc) { $proc.Dispose() } }
\`;

function normalizeOutput(stdout, platform) {
  const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1);
  try {
    const value = JSON.parse(line);
    if (!value || !["already_exited", "terminated", "pid_reused", "blocked"].includes(value.status) ||
        typeof value.reasonCode !== "string") throw new Error("invalid");
    return Object.freeze({ ...value, platform });
  } catch {
    return Object.freeze({ status: "blocked", reasonCode: "DOCKER_CLI_PROCESS_HELPER_OUTPUT_INVALID", platform });
  }
}

export async function terminateDockerCliProcess(command, {
  executeFile = execFile,
  platform = process.platform
} = {}) {
  validate(command);
  const payload = JSON.stringify({
    executionRef: command.executionRef,
    containerName: command.containerName,
    imageDigest: command.imageDigest,
    expectedLabels: command.expectedLabels,
    graceMs: command.graceMs
  });
  let result;
  try {
    if (platform === "linux") {
      result = await executeFile("python3", ["-c", LINUX, String(command.pid), payload], {
        encoding: "utf8", timeout: command.graceMs + 7000,
        maxBuffer: 16384, shell: false, windowsHide: true
      });
    } else if (platform === "win32") {
      const encoded = Buffer.from(WINDOWS, "utf16le").toString("base64");
      result = await executeFile("powershell.exe", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-EncodedCommand", encoded
      ], {
        encoding: "utf8", timeout: command.graceMs + 10000,
        maxBuffer: 16384, shell: false, windowsHide: true,
        env: {
          ...process.env,
          CORMIA_DOCKER_CLI_PID: String(command.pid),
          CORMIA_DOCKER_CLI_PAYLOAD: payload
        }
      });
    } else {
      return Object.freeze({ status: "blocked", reasonCode: "DOCKER_CLI_PROCESS_PLATFORM_UNSUPPORTED", platform });
    }
  } catch {
    return Object.freeze({ status: "blocked", reasonCode: "DOCKER_CLI_PROCESS_HELPER_UNAVAILABLE", platform });
  }
  return normalizeOutput(result.stdout, platform);
}
