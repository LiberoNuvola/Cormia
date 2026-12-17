param(
    [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
}
catch {
    [System.Windows.Forms.MessageBox]::Show(
        "Windows Forms could not be loaded. " + $_.Exception.Message,
        "Cormia PA-04 compatibility probe",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    exit 2
}

$source = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Cormia.PA04.HostProbe
{
    public sealed class ProbeResult
    {
        public bool Success { get; set; }
        public string Report { get; set; }
    }

    public static class ProcessImageMappingProbe
    {
        private const int ProcessImageFileMapping = 44;
        private const int StatusSuccess = 0;
        private const int StatusUnsuccessful = unchecked((int)0xC0000001);

        private const uint ProcessQueryInformation = 0x0400;
        private const uint Synchronize = 0x00100000;

        private const uint FileExecute = 0x0020;
        private const uint FileReadAttributes = 0x0080;
        private const uint FileShareRead = 0x0001;
        private const uint FileShareWrite = 0x0002;
        private const uint FileShareDelete = 0x0004;
        private const uint OpenExisting = 3;

        private const int FileIdInfoClass = 18;

        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        private delegate int NtQueryInformationProcessDelegate(
            IntPtr processHandle,
            int processInformationClass,
            IntPtr processInformation,
            uint processInformationLength,
            out uint returnLength);

        [StructLayout(LayoutKind.Sequential, Pack = 8)]
        private struct FileIdInfo
        {
            public ulong VolumeSerialNumber;
            public ulong FileIdLow;
            public ulong FileIdHigh;
        }

        public static ProbeResult Run()
        {
            var lines = new List<string>();
            IntPtr processHandle = IntPtr.Zero;
            string temporaryRoot = null;
            bool success = false;

            try
            {
                if (Environment.OSVersion.Platform != PlatformID.Win32NT)
                {
                    throw new PlatformNotSupportedException("This probe requires Windows.");
                }

                Version osVersion = Environment.OSVersion.Version;
                lines.Add("Cormia PA-04 ProcessImageFileMapping compatibility probe");
                lines.Add("OS version: " + osVersion.ToString());
                lines.Add("OS build: " + osVersion.Build.ToString());
                lines.Add("Process architecture: " + (Environment.Is64BitProcess ? "64-bit" : "32-bit"));
                lines.Add("No service, registry, certificate store, DACL or persistent configuration is modified.");
                lines.Add("");

                using (Process current = Process.GetCurrentProcess())
                {
                    uint pid = checked((uint)current.Id);
                    processHandle = OpenProcess(
                        ProcessQueryInformation | Synchronize,
                        false,
                        pid);

                    if (processHandle == IntPtr.Zero || processHandle == new IntPtr(-1))
                    {
                        throw new Win32Exception(
                            Marshal.GetLastWin32Error(),
                            "OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE) failed.");
                    }

                    string imagePath = ReadProcessImagePath(processHandle);
                    string imageName = Path.GetFileName(imagePath);
                    lines.Add("Current process: " + imageName + " (PID " + pid.ToString() + ")");

                    IntPtr ntdll = GetModuleHandle("ntdll.dll");
                    if (ntdll == IntPtr.Zero)
                    {
                        throw new Win32Exception(
                            Marshal.GetLastWin32Error(),
                            "GetModuleHandle(ntdll.dll) failed.");
                    }

                    IntPtr export = GetProcAddress(ntdll, "NtQueryInformationProcess");
                    if (export == IntPtr.Zero)
                    {
                        throw new NotSupportedException(
                            "NtQueryInformationProcess is not exported on this Windows build.");
                    }

                    var query = (NtQueryInformationProcessDelegate)
                        Marshal.GetDelegateForFunctionPointer(
                            export,
                            typeof(NtQueryInformationProcessDelegate));

                    lines.Add("NtQueryInformationProcess export: available");
                    lines.Add("Process information class: 44 (ProcessImageFileMapping)");
                    lines.Add("");

                    using (SafeFileHandle originalHandle = OpenExecutableImage(imagePath))
                    {
                        int selfStatus = QueryImageFileMapping(
                            query,
                            processHandle,
                            originalHandle);

                        lines.Add(
                            "Positive check (current executable): " +
                            FormatStatus(selfStatus));

                        if (selfStatus != StatusSuccess)
                        {
                            throw new InvalidOperationException(
                                "The current process image was not matched by its own open executable handle. " +
                                "NTSTATUS=" + FormatStatus(selfStatus));
                        }

                        FileIdInfo originalId = ReadFileId(originalHandle);

                        temporaryRoot = CreateSameVolumeTemporaryRoot(imagePath);

                        string aliasPath = Path.Combine(
                            temporaryRoot,
                            "hardlink-" + imageName);
                        string copyPath = Path.Combine(
                            temporaryRoot,
                            "copy-" + imageName);

                        if (!CreateHardLink(aliasPath, imagePath, IntPtr.Zero))
                        {
                            int error = Marshal.GetLastWin32Error();
                            throw new Win32Exception(
                                error,
                                "CreateHardLinkW could not create the same-file alias. " +
                                "The probe does not skip this assertion.");
                        }

                        using (SafeFileHandle aliasHandle = OpenExecutableImage(aliasPath))
                        {
                            FileIdInfo aliasId = ReadFileId(aliasHandle);
                            if (!SameFileId(originalId, aliasId))
                            {
                                throw new InvalidOperationException(
                                    "The hard-link alias did not return the same FILE_ID_INFO.");
                            }

                            int aliasStatus = QueryImageFileMapping(
                                query,
                                processHandle,
                                aliasHandle);

                            lines.Add(
                                "Hard-link alias FILE_ID_INFO: identical to image");
                            lines.Add(
                                "Hard-link alias ProcessImageFileMapping: " +
                                FormatStatus(aliasStatus));

                            if (aliasStatus != StatusSuccess)
                            {
                                throw new InvalidOperationException(
                                    "The hard-link alias did not match the process image SectionObjectPointer. " +
                                    "NTSTATUS=" + FormatStatus(aliasStatus));
                            }
                        }

                        File.Copy(imagePath, copyPath, false);
                        using (SafeFileHandle copyHandle = OpenExecutableImage(copyPath))
                        {
                            FileIdInfo copyId = ReadFileId(copyHandle);
                            if (SameFileId(originalId, copyId))
                            {
                                throw new InvalidOperationException(
                                    "The byte-identical copy unexpectedly has the same FILE_ID_INFO.");
                            }

                            int copyStatus = QueryImageFileMapping(
                                query,
                                processHandle,
                                copyHandle);

                            lines.Add(
                                "Byte-identical copy FILE_ID_INFO: distinct file object");
                            lines.Add(
                                "Byte-identical copy ProcessImageFileMapping: " +
                                FormatStatus(copyStatus));

                            if (copyStatus != StatusUnsuccessful)
                            {
                                throw new InvalidOperationException(
                                    "The copied executable was not rejected with STATUS_UNSUCCESSFUL. " +
                                    "NTSTATUS=" + FormatStatus(copyStatus));
                            }
                        }
                    }
                }

                lines.Add("");
                lines.Add("RESULT: PASS");
                lines.Add("The native information class is available and the positive, hard-link and distinct-copy cases behaved as expected.");
                lines.Add("This is an OS compatibility probe only, not a Cormia broker trust decision or production qualification.");
                success = true;
            }
            catch (Exception ex)
            {
                lines.Add("");
                lines.Add("RESULT: BLOCKED");
                lines.Add(ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                if (processHandle != IntPtr.Zero && processHandle != new IntPtr(-1))
                {
                    CloseHandle(processHandle);
                }

                if (!String.IsNullOrEmpty(temporaryRoot) && Directory.Exists(temporaryRoot))
                {
                    try
                    {
                        Directory.Delete(temporaryRoot, true);
                    }
                    catch (Exception cleanupException)
                    {
                        lines.Add("Cleanup warning: " + cleanupException.GetType().Name);
                        success = false;
                    }
                }
            }

            return new ProbeResult
            {
                Success = success,
                Report = String.Join(Environment.NewLine, lines.ToArray())
            };
        }

        private static string CreateSameVolumeTemporaryRoot(string imagePath)
        {
            string imageRoot = Path.GetPathRoot(Path.GetFullPath(imagePath));
            string[] candidates = new string[]
            {
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                Path.GetTempPath()
            };

            foreach (string candidate in candidates)
            {
                if (String.IsNullOrWhiteSpace(candidate))
                {
                    continue;
                }

                string candidateRoot = Path.GetPathRoot(Path.GetFullPath(candidate));
                if (!String.Equals(
                        imageRoot,
                        candidateRoot,
                        StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                string directory = Path.Combine(
                    candidate,
                    "Cormia-PA04-HostProbe-" + Guid.NewGuid().ToString("N"));

                try
                {
                    Directory.CreateDirectory(directory);
                    return directory;
                }
                catch (UnauthorizedAccessException)
                {
                    // Try another user-owned directory on the same volume.
                }
                catch (IOException)
                {
                    // Try another user-owned directory on the same volume.
                }
            }

            throw new InvalidOperationException(
                "No writable per-user temporary directory was available on the executable volume. " +
                "The probe does not create hard links across volumes or use a privileged directory.");
        }

        private static string ReadProcessImagePath(IntPtr processHandle)
        {
            var buffer = new StringBuilder(32768);
            uint length = (uint)buffer.Capacity;

            if (!QueryFullProcessImageName(
                    processHandle,
                    0,
                    buffer,
                    ref length) ||
                length == 0 ||
                length >= (uint)buffer.Capacity)
            {
                throw new Win32Exception(
                    Marshal.GetLastWin32Error(),
                    "QueryFullProcessImageNameW failed.");
            }

            return buffer.ToString();
        }

        private static SafeFileHandle OpenExecutableImage(string path)
        {
            SafeFileHandle handle = CreateFile(
                path,
                FileExecute | FileReadAttributes | Synchronize,
                FileShareRead | FileShareWrite | FileShareDelete,
                IntPtr.Zero,
                OpenExisting,
                0,
                IntPtr.Zero);

            if (handle == null || handle.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                if (handle != null)
                {
                    handle.Dispose();
                }

                throw new Win32Exception(
                    error,
                    "CreateFileW(FILE_EXECUTE | FILE_READ_ATTRIBUTES | SYNCHRONIZE) failed.");
            }

            return handle;
        }

        private static FileIdInfo ReadFileId(SafeFileHandle fileHandle)
        {
            FileIdInfo info;
            if (!GetFileInformationByHandleEx(
                    fileHandle,
                    FileIdInfoClass,
                    out info,
                    (uint)Marshal.SizeOf(typeof(FileIdInfo))))
            {
                throw new Win32Exception(
                    Marshal.GetLastWin32Error(),
                    "GetFileInformationByHandleEx(FileIdInfo) failed.");
            }

            return info;
        }

        private static bool SameFileId(FileIdInfo left, FileIdInfo right)
        {
            return left.VolumeSerialNumber == right.VolumeSerialNumber &&
                left.FileIdLow == right.FileIdLow &&
                left.FileIdHigh == right.FileIdHigh;
        }

        private static int QueryImageFileMapping(
            NtQueryInformationProcessDelegate query,
            IntPtr processHandle,
            SafeFileHandle fileHandle)
        {
            bool addedReference = false;
            IntPtr input = IntPtr.Zero;

            try
            {
                fileHandle.DangerousAddRef(ref addedReference);
                input = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(input, fileHandle.DangerousGetHandle());

                uint returnedLength;
                return query(
                    processHandle,
                    ProcessImageFileMapping,
                    input,
                    (uint)IntPtr.Size,
                    out returnedLength);
            }
            finally
            {
                if (input != IntPtr.Zero)
                {
                    Marshal.FreeHGlobal(input);
                }

                if (addedReference)
                {
                    fileHandle.DangerousRelease();
                }
            }
        }

        private static string FormatStatus(int status)
        {
            return "0x" + unchecked((uint)status).ToString("X8");
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(
            uint desiredAccess,
            [MarshalAs(UnmanagedType.Bool)] bool inheritHandle,
            uint processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "QueryFullProcessImageNameW",
            SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool QueryFullProcessImageName(
            IntPtr processHandle,
            uint flags,
            StringBuilder imageName,
            ref uint size);

        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "CreateFileW",
            SetLastError = true)]
        private static extern SafeFileHandle CreateFile(
            string fileName,
            uint desiredAccess,
            uint shareMode,
            IntPtr securityAttributes,
            uint creationDisposition,
            uint flagsAndAttributes,
            IntPtr templateFile);

        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "CreateHardLinkW",
            SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CreateHardLink(
            string newFileName,
            string existingFileName,
            IntPtr securityAttributes);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetFileInformationByHandleEx(
            SafeFileHandle fileHandle,
            int informationClass,
            out FileIdInfo information,
            uint bufferSize);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetModuleHandleW")]
        private static extern IntPtr GetModuleHandle(string moduleName);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, EntryPoint = "GetProcAddress")]
        private static extern IntPtr GetProcAddress(IntPtr moduleHandle, string procedureName);
    }
}
'@

try {
    Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop
}
catch {
    [System.Windows.Forms.MessageBox]::Show(
        "The compatibility probe could not be compiled. " + $_.Exception.Message,
        "Cormia PA-04 compatibility probe",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    exit 2
}

if ($NonInteractive) {
    $result = [Cormia.PA04.HostProbe.ProcessImageMappingProbe]::Run()
    Write-Output $result.Report
    if (-not $result.Success) {
        exit 2
    }
    exit 0
}

$form = New-Object System.Windows.Forms.Form
$form.Text = "Cormia PA-04 - Windows compatibility probe"
$form.StartPosition = "CenterScreen"
$form.Size = New-Object System.Drawing.Size(820, 600)
$form.MinimumSize = New-Object System.Drawing.Size(720, 480)

$intro = New-Object System.Windows.Forms.Label
$intro.Text = "Verifica locale e temporanea della classe Windows ProcessImageFileMapping (44). Nessun servizio, certificato, registro o criterio di sicurezza viene modificato."
$intro.AutoSize = $false
$intro.Location = New-Object System.Drawing.Point(16, 14)
$intro.Size = New-Object System.Drawing.Size(770, 48)

$status = New-Object System.Windows.Forms.Label
$status.Text = "Premi 'Esegui verifica' per controllare questo PC."
$status.AutoSize = $false
$status.Location = New-Object System.Drawing.Point(16, 68)
$status.Size = New-Object System.Drawing.Size(770, 30)
$status.Font = New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)

$output = New-Object System.Windows.Forms.TextBox
$output.Location = New-Object System.Drawing.Point(16, 108)
$output.Size = New-Object System.Drawing.Size(770, 385)
$output.Anchor = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Bottom -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right
$output.Multiline = $true
$output.ReadOnly = $true
$output.ScrollBars = "Vertical"
$output.WordWrap = $false
$output.Font = New-Object System.Drawing.Font("Consolas", 9)

$runButton = New-Object System.Windows.Forms.Button
$runButton.Text = "Esegui verifica"
$runButton.Location = New-Object System.Drawing.Point(16, 510)
$runButton.Size = New-Object System.Drawing.Size(150, 34)
$runButton.Anchor = [System.Windows.Forms.AnchorStyles]::Bottom -bor [System.Windows.Forms.AnchorStyles]::Left

$copyButton = New-Object System.Windows.Forms.Button
$copyButton.Text = "Copia rapporto"
$copyButton.Location = New-Object System.Drawing.Point(178, 510)
$copyButton.Size = New-Object System.Drawing.Size(150, 34)
$copyButton.Anchor = [System.Windows.Forms.AnchorStyles]::Bottom -bor [System.Windows.Forms.AnchorStyles]::Left
$copyButton.Enabled = $false

$closeButton = New-Object System.Windows.Forms.Button
$closeButton.Text = "Chiudi"
$closeButton.Location = New-Object System.Drawing.Point(636, 510)
$closeButton.Size = New-Object System.Drawing.Size(150, 34)
$closeButton.Anchor = [System.Windows.Forms.AnchorStyles]::Bottom -bor [System.Windows.Forms.AnchorStyles]::Right

$runButton.Add_Click({
    $runButton.Enabled = $false
    $copyButton.Enabled = $false
    $status.Text = "Verifica in corso..."
    $output.Text = "Apertura handle processo/file e confronto NTSTATUS..."
    $form.Refresh()

    try {
        $result = [Cormia.PA04.HostProbe.ProcessImageMappingProbe]::Run()
        $output.Text = $result.Report
        $copyButton.Enabled = $true

        if ($result.Success) {
            $status.Text = "PASS - la classe 44 e disponibile e i casi positivi/negativi corrispondono."
        }
        else {
            $status.Text = "BLOCKED - non usare il risultato come base di fiducia su questo PC."
        }
    }
    catch {
        $status.Text = "BLOCKED - errore non gestito."
        $output.Text = $_.Exception.ToString()
        [System.Windows.Forms.MessageBox]::Show(
            $_.Exception.Message,
            "Cormia PA-04 compatibility probe",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Error
        ) | Out-Null
    }
    finally {
        $runButton.Enabled = $true
    }
})

$copyButton.Add_Click({
    if (-not [string]::IsNullOrWhiteSpace($output.Text)) {
        [System.Windows.Forms.Clipboard]::SetText($output.Text)
        $status.Text = "Rapporto copiato negli appunti."
    }
})

$closeButton.Add_Click({ $form.Close() })

$form.Controls.AddRange(@($intro, $status, $output, $runButton, $copyButton, $closeButton))
[void]$form.ShowDialog()
