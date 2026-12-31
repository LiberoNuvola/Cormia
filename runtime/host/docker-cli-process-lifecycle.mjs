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
      !validText(command.expectedExecutable, 256) ||
      /[\\/]/.test(command.expectedExecutable) ||
      !Number.isSafeInteger(command.graceMs) || command.graceMs < 100 ||
      command.graceMs > 10_000 ||
      (command.contextName !== undefined &&
        (typeof command.contextName !== "string" ||
         !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(command.contextName))) ||
      !command.expectedLabels || typeof command.expectedLabels !== "object" ||
      Object.keys(command.expectedLabels).length !== 9 ||
      Object.values(command.expectedLabels).some(value => !validText(value, 512)) ||
      command.expectedLabels["cormia.execution-ref"] !== command.executionRef ||
      command.expectedLabels["cormia.image-digest"] !== command.imageDigest) {
    throw new TypeError("Docker CLI process identity command is invalid.");
  }
}

const LINUX = "import json, os, select, signal, sys\npid = int(sys.argv[1])\np = json.loads(sys.argv[2])\ndef emit(status, reason):\n    print(json.dumps({\"status\": status, \"reasonCode\": reason}))\nif not hasattr(os, \"pidfd_open\") or not hasattr(signal, \"pidfd_send_signal\"):\n    emit(\"blocked\", \"DOCKER_CLI_PIDFD_UNAVAILABLE\"); sys.exit(0)\ntry:\n    fd = os.pidfd_open(pid, 0)\nexcept ProcessLookupError:\n    emit(\"already_exited\", \"DOCKER_CLI_PROCESS_ALREADY_EXITED\"); sys.exit(0)\nexcept Exception:\n    emit(\"blocked\", \"DOCKER_CLI_PROCESS_INSPECTION_FAILED\"); sys.exit(0)\ntry:\n    try:\n        exe = os.readlink(\"/proc/%d/exe\" % pid)\n        argv = [x.decode(\"utf-8\", \"strict\") for x in open(\"/proc/%d/cmdline\" % pid, \"rb\").read().split(bytes([0])) if x]\n    except ProcessLookupError:\n        emit(\"already_exited\", \"DOCKER_CLI_PROCESS_ALREADY_EXITED\"); sys.exit(0)\n    except Exception:\n        emit(\"blocked\", \"DOCKER_CLI_PROCESS_INSPECTION_FAILED\"); sys.exit(0)\n    expected = p[\"expectedLabels\"]\n    marker = p[\"containerName\"] in argv or p[\"executionRef\"] in argv\n    if not marker:\n        emit(\"pid_reused\", \"DOCKER_CLI_PID_NO_LONGER_OWNED\"); sys.exit(0)\n    label_args = [key + \"=\" + value for key, value in expected.items()]\n    valid = (os.path.basename(exe) == p[\"expectedExecutable\"] and\n             [\"--context\", p[\"contextName\"], \"run\"] == next((argv[i:i+3] for i in range(len(argv)-2) if argv[i] == \"--context\"), []) and\n             \"--pull=never\" in argv and \"--name\" in argv and\n             p[\"containerName\"] in argv and p[\"imageDigest\"] in argv and\n             all(value in argv for value in label_args))\n    if not valid:\n        emit(\"blocked\", \"DOCKER_CLI_PROCESS_IDENTITY_MISMATCH\"); sys.exit(0)\n    try:\n        signal.pidfd_send_signal(fd, signal.SIGTERM)\n    except ProcessLookupError:\n        emit(\"already_exited\", \"DOCKER_CLI_PROCESS_ALREADY_EXITED\"); sys.exit(0)\n    except Exception:\n        emit(\"blocked\", \"DOCKER_CLI_PROCESS_TERMINATION_FAILED\"); sys.exit(0)\n    poller = select.poll()\n    poller.register(fd, select.POLLIN)\n    if poller.poll(p[\"graceMs\"]):\n        emit(\"terminated\", \"DOCKER_CLI_PROCESS_TERMINATED\"); sys.exit(0)\n    try:\n        signal.pidfd_send_signal(fd, signal.SIGKILL)\n    except ProcessLookupError:\n        emit(\"terminated\", \"DOCKER_CLI_PROCESS_TERMINATED\"); sys.exit(0)\n    except Exception:\n        emit(\"blocked\", \"DOCKER_CLI_PROCESS_FORCE_TERMINATION_FAILED\"); sys.exit(0)\n    if poller.poll(5000):\n        emit(\"terminated\", \"DOCKER_CLI_PROCESS_TERMINATED\")\n    else:\n        emit(\"blocked\", \"DOCKER_CLI_PROCESS_EXIT_NOT_CONFIRMED\")\nfinally:\n    os.close(fd)";
const WINDOWS = "$ErrorActionPreference = 'Stop'\n$targetPid = [int]$env:CORMIA_DOCKER_CLI_PID\n$p = $env:CORMIA_DOCKER_CLI_PAYLOAD | ConvertFrom-Json\nfunction Emit([string]$status, [string]$reasonCode) {\n  @{ status = $status; reasonCode = $reasonCode } | ConvertTo-Json -Compress | Write-Output\n}\ntry { $proc = [Diagnostics.Process]::GetProcessById($targetPid) }\ncatch [ArgumentException] { Emit 'already_exited' 'DOCKER_CLI_PROCESS_ALREADY_EXITED'; exit 0 }\ncatch { Emit 'blocked' 'DOCKER_CLI_PROCESS_INSPECTION_FAILED'; exit 0 }\ntry {\n  # Cache one process handle before validation; StartTime and Kill both reuse it.\n  $null = $proc.Handle\n  $native = Get-CimInstance Win32_Process -Filter \"ProcessId = $targetPid\" -ErrorAction Stop\n  if ($null -eq $native) { Emit 'already_exited' 'DOCKER_CLI_PROCESS_ALREADY_EXITED'; exit 0 }\n  $procStart = $proc.StartTime.ToUniversalTime().Ticks\n  $wmiStart = ([DateTime]$native.CreationDate).ToUniversalTime().Ticks\n  if ([Math]::Abs($procStart - $wmiStart) -gt 20000000) {\n    Emit 'pid_reused' 'DOCKER_CLI_PID_NO_LONGER_OWNED'; exit 0\n  }\n  $cmd = [string]$native.CommandLine\n  $exe = [string]$native.ExecutablePath\n  $marker = $cmd.Contains([string]$p.containerName) -or $cmd.Contains([string]$p.executionRef)\n  if (-not $marker) { Emit 'pid_reused' 'DOCKER_CLI_PID_NO_LONGER_OWNED'; exit 0 }\n  $valid = ([IO.Path]::GetFileName($exe) -ieq [string]$p.expectedExecutable) -and\n    $cmd.Contains('--context') -and $cmd.Contains([string]$p.contextName) -and\n    $cmd.Contains('run') -and $cmd.Contains('--pull=never') -and\n    $cmd.Contains('--name') -and $cmd.Contains([string]$p.containerName) -and\n    $cmd.Contains([string]$p.imageDigest)\n  foreach ($property in $p.expectedLabels.PSObject.Properties) {\n    $label = [string]$property.Name + '=' + [string]$property.Value\n    if (-not $cmd.Contains($label)) { $valid = $false }\n  }\n  if (-not $valid) { Emit 'blocked' 'DOCKER_CLI_PROCESS_IDENTITY_MISMATCH'; exit 0 }\n  $proc.Kill()\n  if ($proc.WaitForExit([int]$p.graceMs + 5000)) {\n    Emit 'terminated' 'DOCKER_CLI_PROCESS_TERMINATED'\n  } else { Emit 'blocked' 'DOCKER_CLI_PROCESS_EXIT_NOT_CONFIRMED' }\n} catch {\n  if ($proc.HasExited) { Emit 'already_exited' 'DOCKER_CLI_PROCESS_ALREADY_EXITED' }\n  else { Emit 'blocked' 'DOCKER_CLI_PROCESS_TERMINATION_FAILED' }\n} finally {\n  if ($null -ne $proc) { $proc.Dispose() }\n}";

function normalizeOutput(stdout, platform) {
  const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1);
  try {
    const value = JSON.parse(line);
    if (!value || !["already_exited", "terminated", "pid_reused", "blocked"].includes(value.status) ||
        typeof value.reasonCode !== "string") throw new Error("invalid");
    return Object.freeze({ ...value, platform });
  } catch {
    return Object.freeze({
      status: "blocked",
      reasonCode: "DOCKER_CLI_PROCESS_HELPER_OUTPUT_INVALID",
      platform
    });
  }
}

export async function terminateDockerCliProcess(command, {
  executeFile = execFile,
  platform = process.platform
} = {}) {
  validate(command);
  const payload = JSON.stringify({
    executionRef: command.executionRef,
    contextName: command.contextName ?? "default",
    containerName: command.containerName,
    imageDigest: command.imageDigest,
    expectedExecutable: command.expectedExecutable,
    expectedLabels: command.expectedLabels,
    graceMs: command.graceMs
  });
  let result;
  try {
    if (platform === "linux") {
      result = await executeFile("python3", [
        "-c", LINUX, String(command.pid), payload
      ], {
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
      return Object.freeze({
        status: "blocked",
        reasonCode: "DOCKER_CLI_PROCESS_PLATFORM_UNSUPPORTED",
        platform
      });
    }
  } catch {
    return Object.freeze({
      status: "blocked",
      reasonCode: "DOCKER_CLI_PROCESS_HELPER_UNAVAILABLE",
      platform
    });
  }
  return normalizeOutput(result.stdout, platform);
}
