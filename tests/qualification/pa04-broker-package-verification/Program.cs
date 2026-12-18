using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Cryptography.Pkcs;
using System.Diagnostics.CodeAnalysis;
using System.IO.Pipes;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Cormia.PA04.BrokerPackageVerification;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 6 && args.Length != 8)
            {
                throw new ArgumentException(
                    "Expected approved, unsigned and tampered paths, signer SHA-256, product name and minimum version; " +
                    "optionally --powershell-client and a pipe-client script path.");
            }

            string? pipeClientScriptPath = null;
            if (args.Length == 8)
            {
                if (args[6] != "--powershell-client" || !File.Exists(args[7]))
                {
                    throw new ArgumentException("The optional PowerShell pipe-client mode or script path is invalid.");
                }

                pipeClientScriptPath = Path.GetFullPath(args[7]);
            }

            string approvedPath = args[0];
            string unsignedPath = args[1];
            string tamperedPath = args[2];
            string pinnedSignerSha256 = NormalizeFingerprint(args[3]);
            string expectedProduct = args[4];
            if (!TryParseNumericVersion(args[5], out Version? minimumVersion) || minimumVersion is null)
            {
                throw new ArgumentException("Minimum version is invalid.");
            }
            Console.WriteLine("CHECK: approved OS-signed artifact with exact signer/product/version");
            Console.Out.Flush();
            BrokerArtifactIdentity approved = BrokerArtifactVerifier.Verify(
                approvedPath, pinnedSignerSha256, expectedProduct, minimumVersion);
            Console.WriteLine("ProductName and FileVersion read from the same open PE image stream: PASS");
            Assert(approved.FileVersion >= minimumVersion, "Approved artifact must satisfy the version floor.");
            Assert(approved.ProductName == expectedProduct, "Approved artifact must match the product identity.");
            Assert(approved.SignerSha256 == pinnedSignerSha256, "Approved artifact must match the pinned signer.");
            Console.WriteLine("Approved OS signature + signer pin + product + version: PASS");

            string mismatchedPin = CreateMismatchedFingerprint(pinnedSignerSha256);
            Console.WriteLine("CHECK: signed artifact with mismatched Cormia signer pin");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    approvedPath, mismatchedPin, expectedProduct, minimumVersion),
                "BROKER_SIGNER_NOT_PINNED");

            Console.WriteLine("CHECK: unsigned artifact");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    unsignedPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_AUTHENTICODE_NOT_TRUSTED");

            Console.WriteLine("CHECK: modified-after-signing artifact");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    tamperedPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_AUTHENTICODE_NOT_TRUSTED");

            Version higherVersionFloor = NextVersionFloor(approved.FileVersion);
            Console.WriteLine("CHECK: version below approved floor");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    approvedPath, pinnedSignerSha256, expectedProduct, higherVersionFloor),
                "BROKER_VERSION_BELOW_MINIMUM");

            Console.WriteLine("CHECK: wrong product identity");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    approvedPath, pinnedSignerSha256, expectedProduct + " (mismatch)", minimumVersion),
                "BROKER_PRODUCT_IDENTITY_MISMATCH");

            Console.WriteLine("Mismatched signer pin rejected: PASS");
            Console.WriteLine("Unsigned artifact rejected: PASS");
            Console.WriteLine("Modified-after-signing artifact rejected: PASS");
            Console.WriteLine("Higher minimum-version floor enforced: PASS");
            Console.WriteLine("Wrong product identity rejected: PASS");

            Console.WriteLine("CHECK: root-relative open by directory handles + FILE_ID_INFO + handle-bound WinVerifyTrust");
            Console.Out.Flush();
            RunHandleRootedOpenIdentityTest(
                approvedPath,
                pinnedSignerSha256,
                expectedProduct,
                minimumVersion);
            Console.WriteLine("Root-relative file handle identity and WinTrust: PASS");

            Console.WriteLine("CHECK: reject a signed executable reached through a reparse-point parent directory");
            Console.Out.Flush();
            RunReparseAncestorNegativeTest(
                approvedPath,
                pinnedSignerSha256,
                expectedProduct,
                minimumVersion);
            Console.WriteLine("Parent-directory reparse point rejected by handle-rooted verifier open: PASS");

            Console.WriteLine("CHECK: authenticated Named Pipe PID -> retained process handle -> same file handle passed to WinVerifyTrust");
            Console.Out.Flush();
            RunNamedPipeProcessImageBindingTest(
                approvedPath,
                pinnedSignerSha256,
                expectedProduct,
                minimumVersion,
                pipeClientScriptPath);
            Console.WriteLine("Named Pipe process-image/file-handle binding: PASS");
            Console.WriteLine("PA-04 broker package-verification native qualification: file assertions + handle-rooted open + FILE_ID_INFO + reparse/PID/path negatives + ProcessImageFileMapping exact-image, hard-link and distinct-copy tests PASS");
            Console.WriteLine("ProductionEligible=false; the process image is a qualification fixture, not a Cormia broker; no Host Authority wiring.");
            Console.WriteLine("Scope: pipe-derived PID, retained process handle, kernel process-image file mapping comparison, stable open image handle and handle-bound WinVerifyTrust; no revocation/time/rotation qualification or production update policy.");
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine("FAIL: " + exception.GetType().Name + ": " + exception.Message);
            return 1;
        }
    }

    internal static bool TryParseNumericVersion(string? text, [NotNullWhen(true)] out Version? version)
    {
        version = null;
        if (string.IsNullOrWhiteSpace(text))
        {
            return false;
        }

        System.Text.RegularExpressions.Match match =
            System.Text.RegularExpressions.Regex.Match(text, @"^\d+(?:\.\d+){1,3}");
        return match.Success && Version.TryParse(match.Value, out version);
    }

    private static string CreateMismatchedFingerprint(string fingerprint)
    {
        if (fingerprint.Length != 64)
        {
            throw new ArgumentException("Expected a 32-byte SHA-256 fingerprint.");
        }

        char first = fingerprint[0] == '0' ? '1' : '0';
        return first + fingerprint[1..];
    }

    private static Version NextVersionFloor(Version version)
    {
        int nextBuild = version.Build < 0 ? 1 : checked(version.Build + 1);
        return new Version(
            version.Major,
            Math.Max(0, version.Minor),
            nextBuild,
            Math.Max(0, version.Revision));
    }


    private static void RunHandleRootedOpenIdentityTest(
        string approvedExecutablePath,
        string pinnedSignerSha256,
        string expectedProduct,
        Version minimumVersion)
    {
        string fullPath = Path.GetFullPath(approvedExecutablePath);

        using var ordinaryOpen = new FileStream(
            fullPath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read);

        RootedFileIdentity ordinaryIdentity =
            WindowsHandleRootedFileOpen.GetFileIdentity(ordinaryOpen.SafeFileHandle);

        using RootedFileOpenLease rootedOpen =
            WindowsHandleRootedFileOpen.OpenRead(fullPath);

        Assert(rootedOpen.Identity == ordinaryIdentity,
            "The root-relative open must resolve to the same volume serial and 128-bit file ID as the ordinary file handle.");

        BrokerArtifactIdentity verified =
            BrokerArtifactVerifier.VerifyOpenedImage(
                fullPath,
                rootedOpen.Stream,
                pinnedSignerSha256,
                expectedProduct,
                minimumVersion);

        Assert(verified.SignerSha256 == pinnedSignerSha256,
            "WinVerifyTrust on the root-relative file handle must resolve to the pinned signer.");

        Console.WriteLine("Root-relative NtCreateFile open returned the same FILE_ID_INFO as ordinary open: PASS");
        Console.WriteLine("WinVerifyTrust accepted the root-relative open file handle: PASS");
        Console.WriteLine("The volume serial + 128-bit file ID were read from the exact retained file handle: PASS");
    }



    private static void RunReparseAncestorNegativeTest(
        string approvedExecutablePath,
        string pinnedSignerSha256,
        string expectedProduct,
        Version minimumVersion)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Windows is required for the reparse-point test.");
        }

        string root = Path.Combine(
            Path.GetTempPath(),
            "cormia-pa04-reparse-" + Guid.NewGuid().ToString("N"));
        string targetDirectory = Path.Combine(root, "target");
        string reparseDirectory = Path.Combine(root, "alias");
        string targetExecutable = Path.Combine(targetDirectory, Path.GetFileName(approvedExecutablePath));
        string reparseExecutable = Path.Combine(reparseDirectory, Path.GetFileName(approvedExecutablePath));

        try
        {
            Directory.CreateDirectory(targetDirectory);
            File.Copy(approvedExecutablePath, targetExecutable, overwrite: false);

            CreateDirectoryJunction(reparseDirectory, targetDirectory);

            FileAttributes reparseAttributes = File.GetAttributes(reparseDirectory);
            if ((reparseAttributes & FileAttributes.ReparsePoint) == 0)
            {
                throw new InvalidOperationException("The reparse fixture directory does not have the ReparsePoint attribute.");
            }
            if (!Directory.Exists(reparseDirectory) || !File.Exists(reparseExecutable) ||
                !File.Exists(targetExecutable))
            {
                throw new InvalidOperationException("The reparse fixture does not resolve to the existing signed target.");
            }

            Console.WriteLine("Reparse fixture verified: directory carries ReparsePoint and its target executable resolves: PASS");

            ExpectReparseAncestorFailure(
                () => BrokerArtifactVerifier.Verify(
                    reparseExecutable,
                    pinnedSignerSha256,
                    expectedProduct,
                    minimumVersion),
                "broker artifact verification");

            ExpectReparseAncestorFailure(
                () =>
                {
                    using RootedFileOpenLease ignored =
                        WindowsHandleRootedFileOpen.OpenRead(reparseExecutable);
                },
                "handle-rooted open");
        }
        finally
        {
            if (Directory.Exists(reparseDirectory))
            {
                Directory.Delete(reparseDirectory);
            }

            if (Directory.Exists(targetDirectory))
            {
                Directory.Delete(targetDirectory, recursive: true);
            }

            if (Directory.Exists(root))
            {
                Directory.Delete(root);
            }
        }
    }

    private static void RunNamedPipeProcessImageBindingTest(
        string signedClientPath,
        string pinnedSignerSha256,
        string expectedProduct,
        Version minimumVersion,
        string? pipeClientScriptPath)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Windows is required for the Named Pipe process-image test.");
        }

        string normalizedClientPath = Path.GetFullPath(signedClientPath);
        string pipeName = "cormia-pa04-image-" + Guid.NewGuid().ToString("N");

        using var server = new NamedPipeServerStream(
            pipeName,
            PipeDirection.InOut,
            1,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous,
            4096,
            4096);

        var startInfo = new ProcessStartInfo(normalizedClientPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(normalizedClientPath)
                ?? throw new InvalidOperationException("The signed fixture directory could not be resolved.")
        };
        if (pipeClientScriptPath is null)
        {
            startInfo.ArgumentList.Add("--pipe-client");
            startInfo.ArgumentList.Add(pipeName);
        }
        else
        {
            startInfo.ArgumentList.Add("-NoLogo");
            startInfo.ArgumentList.Add("-NoProfile");
            startInfo.ArgumentList.Add("-NonInteractive");
            startInfo.ArgumentList.Add("-File");
            startInfo.ArgumentList.Add(pipeClientScriptPath);
            startInfo.ArgumentList.Add(pipeName);
        }

        using Process child = Process.Start(startInfo)
            ?? throw new InvalidOperationException("Could not start the signed Named Pipe process fixture.");

        try
        {
            server.WaitForConnectionAsync()
                .WaitAsync(TimeSpan.FromSeconds(15))
                .GetAwaiter()
                .GetResult();

            byte[] requestBuffer = new byte[1];
            int requestCount = server.ReadAsync(requestBuffer, 0, requestBuffer.Length)
                .WaitAsync(TimeSpan.FromSeconds(15))
                .GetAwaiter()
                .GetResult();
            if (requestCount != 1 || requestBuffer[0] != 0x5A)
            {
                throw new InvalidOperationException("The pipe client did not send the expected bounded test frame.");
            }

            uint childProcessId = checked((uint)child.Id);
            RunHardLinkAliasBindingTest(
                server.SafePipeHandle,
                normalizedClientPath,
                childProcessId);

            ExpectFailure(
                () => BrokerArtifactVerifier.VerifyNamedPipeClient(
                    server.SafePipeHandle,
                    expectedProcessId: checked(childProcessId + 1),
                    normalizedClientPath,
                    pinnedSignerSha256,
                    expectedProduct,
                    minimumVersion),
                "BROKER_PIPE_CLIENT_PID_MISMATCH");

            ExpectFailure(
                () => BrokerArtifactVerifier.VerifyNamedPipeClient(
                    server.SafePipeHandle,
                    expectedProcessId: childProcessId,
                    normalizedClientPath + ".mismatch",
                    pinnedSignerSha256,
                    expectedProduct,
                    minimumVersion),
                "BROKER_PIPE_PROCESS_IMAGE_PATH_MISMATCH");

            using BrokerProcessImageLease lease =
                BrokerArtifactVerifier.VerifyNamedPipeClient(
                    server.SafePipeHandle,
                    expectedProcessId: childProcessId,
                    normalizedClientPath,
                    pinnedSignerSha256,
                    expectedProduct,
                    minimumVersion);

            // A byte-for-byte copy has a different file object and must not be
            // accepted as the image file that created this already-running process.
            string copyRoot = Path.Combine(
                Path.GetTempPath(),
                "cormia-pa04-image-object-negative-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(copyRoot);
                string byteIdenticalCopy = Path.Combine(
                    copyRoot,
                    Path.GetFileName(normalizedClientPath));
                File.Copy(normalizedClientPath, byteIdenticalCopy, overwrite: false);

                using RootedFileOpenLease copiedImage =
                    WindowsHandleRootedFileOpen.OpenRead(byteIdenticalCopy);
                ExpectFailure(
                    () => BrokerProcessNativeMethods.RequireImageFileMapping(
                        lease.ProcessHandle,
                        copiedImage.Stream.SafeFileHandle),
                    "BROKER_PROCESS_IMAGE_FILE_MISMATCH");
                Console.WriteLine("Byte-identical copy with a distinct file object rejected by SectionObjectPointer comparison: PASS");
            }
            finally
            {
                if (Directory.Exists(copyRoot))
                {
                    Directory.Delete(copyRoot, recursive: true);
                }
            }

            Assert(lease.ProcessId == unchecked((uint)child.Id),
                "The PID captured from the actual pipe handle must equal the child process started by the harness.");
            Assert(string.Equals(
                    Path.GetFullPath(lease.ImagePath),
                    normalizedClientPath,
                    StringComparison.OrdinalIgnoreCase),
                "The process image path read from the retained process handle must match the expected signed executable.");
            Assert(lease.Identity.SignerSha256 == pinnedSignerSha256,
                "The exact open image handle used by WinVerifyTrust must resolve to the pinned fixture signer.");
            Assert(lease.Identity.ProductName == expectedProduct,
                "The running process image must match the expected product metadata.");
            Assert(lease.Identity.FileVersion >= minimumVersion,
                "The running process image must satisfy the fixture version floor.");
            Assert(lease.IsProcessAlive,
                "The retained kernel process handle must remain live while the pipe client awaits ACK.");

            server.WriteByte(0xA5);
            server.Flush();

            if (!child.WaitForExit(15000))
            {
                throw new TimeoutException("The signed Named Pipe process fixture did not exit after ACK.");
            }

            Assert(child.ExitCode == 0, "The signed Named Pipe process fixture must receive the ACK.");
            Assert(lease.WaitForExit(5000),
                "The retained process handle must observe the exact pipe client's exit.");

            Console.WriteLine("Mismatched pipe PID rejected: PASS");
            Console.WriteLine("Mismatched process image path rejected: PASS");
            Console.WriteLine("Pipe PID matched child process: PASS");
            Console.WriteLine("Process-handle image path matched signed fixture: PASS");
            Console.WriteLine("WinVerifyTrust used the same still-open image file handle: PASS");
            Console.WriteLine("Retained process handle observed pipe-client exit: PASS");
        }
        finally
        {
            if (!child.HasExited)
            {
                child.Kill(entireProcessTree: true);
                child.WaitForExit(5000);
            }
        }
    }

    private static void RunHardLinkAliasBindingTest(
        SafePipeHandle serverPipeHandle,
        string processImagePath,
        uint expectedProcessId)
    {
        const uint ProcessQueryInformation = 0x0400;
        const uint Synchronize = 0x00100000;

        if (!BrokerProcessNativeMethods.GetNamedPipeClientProcessId(
                serverPipeHandle,
                out uint pipeClientPid) ||
            pipeClientPid == 0 ||
            pipeClientPid != expectedProcessId)
        {
            throw new InvalidOperationException(
                "The pipe-derived PID did not match the process before the hard-link alias test.");
        }

        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string sameVolumeTempRoot = string.IsNullOrWhiteSpace(localAppData)
            ? Path.GetTempPath()
            : Path.Combine(localAppData, "Temp");
        Directory.CreateDirectory(sameVolumeTempRoot);
        string processImageVolume = Path.GetPathRoot(Path.GetFullPath(processImagePath))
            ?? throw new InvalidOperationException("The process image volume root could not be resolved.");
        string aliasVolume = Path.GetPathRoot(Path.GetFullPath(sameVolumeTempRoot))
            ?? throw new InvalidOperationException("The hard-link fixture volume root could not be resolved.");
        if (!string.Equals(processImageVolume, aliasVolume, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException(
                "The per-user temporary directory is not on the process image volume; hard-link qualification cannot continue.");
        }

        string aliasRoot = Path.Combine(
            sameVolumeTempRoot,
            "cormia-pa04-hardlink-alias-" + Guid.NewGuid().ToString("N"));
        string aliasPath = Path.Combine(aliasRoot, Path.GetFileName(processImagePath));

        try
        {
            Directory.CreateDirectory(aliasRoot);
            if (!BrokerTestNativeMethods.CreateHardLink(
                    aliasPath,
                    processImagePath,
                    IntPtr.Zero))
            {
                throw new InvalidOperationException(
                    "Could not create the same-file hard-link fixture; Win32=" +
                    Marshal.GetLastWin32Error().ToString(System.Globalization.CultureInfo.InvariantCulture));
            }

            using SafeProcessHandle processHandle = BrokerProcessNativeMethods.OpenProcess(
                ProcessQueryInformation | Synchronize,
                inheritHandle: false,
                processId: pipeClientPid);
            if (processHandle.IsInvalid)
            {
                throw BrokerProcessNativeMethods.Failure("BROKER_HARDLINK_PROCESS_OPEN_FAILED");
            }

            using RootedFileOpenLease originalImage =
                WindowsHandleRootedFileOpen.OpenRead(processImagePath);
            using RootedFileOpenLease hardLinkImage =
                WindowsHandleRootedFileOpen.OpenRead(aliasPath);

            Assert(originalImage.Identity == hardLinkImage.Identity,
                "A hard link to the process image must resolve to the same volume serial and 128-bit file ID.");

            BrokerProcessNativeMethods.RequireImageFileMapping(
                processHandle,
                hardLinkImage.Stream.SafeFileHandle);

            Console.WriteLine("Hard-link alias has the same FILE_ID_INFO as the process image: PASS");
            Console.WriteLine("Hard-link alias accepted by ProcessImageFileMapping SectionObjectPointer check: PASS");
        }
        finally
        {
            if (Directory.Exists(aliasRoot))
            {
                Directory.Delete(aliasRoot, recursive: true);
            }
        }
    }

    private static void ExpectFailure(Action action, string expectedCode)
    {
        try
        {
            action();
        }
        catch (BrokerPackageVerificationException exception) when (exception.Code == expectedCode)
        {
            return;
        }

        throw new InvalidOperationException("Expected fail-closed code " + expectedCode + ".");
    }

    private static void ExpectReparseAncestorFailure(Action action, string stage)
    {
        try
        {
            action();
        }
        catch (BrokerPackageVerificationException exception)
            when (exception.Code == "BROKER_ROOTED_PATH_REPARSE_REJECTED")
        {
            Console.WriteLine(
                "Reparse ancestor rejected at " + stage + " with " + exception.Code + ": PASS");
            return;
        }

        throw new InvalidOperationException(
            "Expected the confirmed reparse ancestor to be rejected with BROKER_ROOTED_PATH_REPARSE_REJECTED at " +
            stage + ".");
    }

    private static void CreateDirectoryJunction(string junctionPath, string targetDirectory)
    {
        string commandProcessor = Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe";
        if (junctionPath.Any(char.IsWhiteSpace) || targetDirectory.Any(char.IsWhiteSpace))
        {
            throw new InvalidOperationException(
                "The isolated reparse fixture requires temporary paths without whitespace for cmd.exe mklink.");
        }

        // ProcessStartInfo.ArgumentList quotes an argument as needed for CreateProcess.
        // Do not embed extra quotes inside the /c command string: cmd.exe does not
        // treat backslash-escaped quotes like the C runtime does.
        string command = "mklink /J " + junctionPath + " " + targetDirectory;
        var startInfo = new ProcessStartInfo(commandProcessor)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        startInfo.ArgumentList.Add("/d");
        startInfo.ArgumentList.Add("/c");
        startInfo.ArgumentList.Add(command);

        using Process process = Process.Start(startInfo)
            ?? throw new InvalidOperationException("Could not start cmd.exe to create the directory junction.");
        Task<string> stdoutTask = process.StandardOutput.ReadToEndAsync();
        Task<string> stderrTask = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(10000))
        {
            try
            {
                process.Kill(entireProcessTree: true);
                process.WaitForExit();
            }
            catch
            {
                // The fixture cleanup still removes the unique temporary tree.
            }

            throw new InvalidOperationException("Creating the directory junction timed out.");
        }

        string stdout = stdoutTask.GetAwaiter().GetResult();
        string stderr = stderrTask.GetAwaiter().GetResult();
        if (process.ExitCode != 0 || !Directory.Exists(junctionPath))
        {
            throw new InvalidOperationException(
                "Could not create the directory junction; exit=" + process.ExitCode +
                "; stdout=" + stdout.Trim() + "; stderr=" + stderr.Trim());
        }
    }

    private static string NormalizeFingerprint(string fingerprint)
    {
        string normalized = new(fingerprint.Where(Uri.IsHexDigit).ToArray());
        if (normalized.Length != 64)
        {
            throw new ArgumentException("Signer SHA-256 fingerprint must contain exactly 32 bytes.");
        }

        return normalized.ToUpperInvariant();
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}

internal sealed record BrokerArtifactIdentity(
    string FullPath,
    string SignerSha256,
    string ProductName,
    Version FileVersion);

internal sealed class BrokerPackageVerificationException : Exception
{
    public BrokerPackageVerificationException(string code, string message)
        : base(message)
    {
        Code = code;
    }

    public string Code { get; }
}

internal static class BrokerArtifactVerifier
{
    private static readonly Guid AuthenticodeVerifyAction =
        new("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");

    private const uint UiChoiceNone = 2;
    private const uint RevocationChecksNone = 0;
    private const uint UnionChoiceFile = 1;
    private const uint StateActionVerify = 1;
    private const uint StateActionClose = 2;
    private const uint CacheOnlyUrlRetrieval = 0x00001000;

    public static BrokerArtifactIdentity Verify(
        string filePath,
        string pinnedSignerSha256,
        string expectedProductName,
        Version minimumVersion)
    {
        using FileStream stableImage = OpenStableImage(filePath, out string fullPath);
        return VerifyOpenedImage(fullPath, stableImage, pinnedSignerSha256, expectedProductName, minimumVersion);
    }

    public static BrokerProcessImageLease VerifyNamedPipeClient(
        SafePipeHandle serverPipeHandle,
        uint expectedProcessId,
        string expectedImagePath,
        string pinnedSignerSha256,
        string expectedProductName,
        Version minimumVersion)
    {
        if (serverPipeHandle is null || serverPipeHandle.IsInvalid || serverPipeHandle.IsClosed)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PIPE_HANDLE_INVALID",
                "The server Named Pipe handle is invalid.");
        }

        if (!BrokerProcessNativeMethods.GetNamedPipeClientProcessId(serverPipeHandle, out uint pipeClientPid) ||
            pipeClientPid == 0)
        {
            throw BrokerProcessNativeMethods.Failure("BROKER_PIPE_CLIENT_PID_UNAVAILABLE");
        }

        if (pipeClientPid != expectedProcessId)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PIPE_CLIENT_PID_MISMATCH",
                "The PID read from the actual pipe handle does not match the expected test process.");
        }

        const uint ProcessQueryInformation = 0x0400;
        const uint Synchronize = 0x00100000;
        SafeProcessHandle processHandle = BrokerProcessNativeMethods.OpenProcess(
            ProcessQueryInformation | Synchronize,
            inheritHandle: false,
            processId: pipeClientPid);

        if (processHandle.IsInvalid)
        {
            processHandle.Dispose();
            throw BrokerProcessNativeMethods.Failure("BROKER_PIPE_CLIENT_PROCESS_OPEN_FAILED");
        }

        try
        {
            uint openedProcessId = BrokerProcessNativeMethods.GetProcessId(processHandle);
            if (openedProcessId == 0 || openedProcessId != pipeClientPid)
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_PIPE_PROCESS_HANDLE_PID_MISMATCH",
                    "The retained process handle does not refer to the PID obtained from the pipe handle.");
            }

            string processImagePath = ReadProcessImagePath(processHandle);
            string normalizedExpectedPath = Path.GetFullPath(expectedImagePath);
            string normalizedProcessPath = Path.GetFullPath(processImagePath);
            if (!string.Equals(
                    normalizedProcessPath,
                    normalizedExpectedPath,
                    StringComparison.OrdinalIgnoreCase))
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_PIPE_PROCESS_IMAGE_PATH_MISMATCH",
                    "The image path resolved from the retained process handle is not the expected signed executable.");
            }

            FileStream stableImage = OpenStableImage(normalizedProcessPath, out string openedImagePath);
            try
            {
                // This native process information class compares the supplied
                // file handle with the file object used to create the process.
                // It is not a documented Win32 contract; absence/failure is fatal.
                BrokerProcessNativeMethods.RequireImageFileMapping(
                    processHandle,
                    stableImage.SafeFileHandle);
                Console.WriteLine("Kernel ProcessImageFileMapping confirmed identical SectionObjectPointer for pipe client and open file handle: PASS");

                BrokerArtifactIdentity identity = VerifyOpenedImage(
                    openedImagePath,
                    stableImage,
                    pinnedSignerSha256,
                    expectedProductName,
                    minimumVersion);

                if (!BrokerProcessNativeMethods.GetNamedPipeClientProcessId(serverPipeHandle, out uint pidAfterVerification) ||
                    pidAfterVerification != pipeClientPid)
                {
                    throw new BrokerPackageVerificationException(
                        "BROKER_PIPE_CLIENT_PID_CHANGED",
                        "The client PID on the pipe handle changed during image verification.");
                }

                uint processWait = BrokerProcessNativeMethods.WaitForSingleObject(processHandle, 0);
                if (processWait != BrokerProcessNativeMethods.WaitTimeout)
                {
                    throw new BrokerPackageVerificationException(
                        "BROKER_PIPE_CLIENT_EXITED_DURING_VERIFICATION",
                        "The exact pipe client process exited while its image was being verified.");
                }

                SafeProcessHandle retainedProcessHandle = processHandle;
                processHandle = null!;
                return new BrokerProcessImageLease(
                    pipeClientPid,
                    normalizedProcessPath,
                    identity,
                    retainedProcessHandle,
                    stableImage);
            }
            catch
            {
                stableImage.Dispose();
                throw;
            }
        }
        finally
        {
            processHandle?.Dispose();
        }
    }

    private static FileStream OpenStableImage(string filePath, out string fullPath)
    {
        if (string.IsNullOrWhiteSpace(filePath))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_FILE_NOT_FOUND",
                "Broker artifact path is empty.");
        }

        fullPath = Path.GetFullPath(filePath);

        // All verifier opens now traverse from a retained drive-root handle,
        // open each path component relative to its retained parent directory,
        // reject reparse points on the opened handles, and open the final leaf
        // with FILE_OPEN_REPARSE_POINT. The returned stream owns that exact handle.
        using RootedFileOpenLease rootedOpen =
            WindowsHandleRootedFileOpen.OpenRead(fullPath);
        return rootedOpen.DetachStream();
    }

    internal static BrokerArtifactIdentity VerifyOpenedImage(
        string fullPath,
        FileStream stableImage,
        string pinnedSignerSha256,
        string expectedProductName,
        Version minimumVersion)
    {
        int trustStatus = VerifyAuthenticode(fullPath, stableImage.SafeFileHandle);
        if (trustStatus != 0)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_AUTHENTICODE_NOT_TRUSTED",
                "WinVerifyTrust rejected the artifact with status 0x" +
                unchecked((uint)trustStatus).ToString("X8", System.Globalization.CultureInfo.InvariantCulture) + ".");
        }

        string signerFingerprint = ReadSignerSha256(stableImage);
        if (!string.Equals(
                signerFingerprint,
                pinnedSignerSha256,
                StringComparison.OrdinalIgnoreCase))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_SIGNER_NOT_PINNED",
                "The Authenticode signer is not the host-pinned publisher.");
        }

        PeVersionMetadata versionMetadata =
            PeVersionResourceReader.Read(stableImage);

        if (!string.Equals(
                versionMetadata.ProductName,
                expectedProductName,
                StringComparison.Ordinal))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PRODUCT_IDENTITY_MISMATCH",
                "The open PE image's embedded ProductName does not match the authorized broker product.");
        }

        if (!Program.TryParseNumericVersion(versionMetadata.FileVersion, out Version? fileVersion) ||
            fileVersion is null)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_FILE_VERSION_INVALID",
                "The open PE image's embedded FileVersion is not parseable.");
        }

        if (fileVersion < minimumVersion)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_VERSION_BELOW_MINIMUM",
                "The signed broker artifact is older than the host-approved minimum version.");
        }

        return new BrokerArtifactIdentity(
            fullPath,
            signerFingerprint,
            versionMetadata.ProductName,
            fileVersion);
    }

    private static string ReadProcessImagePath(SafeProcessHandle processHandle)
    {
        var buffer = new StringBuilder(32768);
        uint length = (uint)buffer.Capacity;
        if (!BrokerProcessNativeMethods.QueryFullProcessImageName(
                processHandle,
                0,
                buffer,
                ref length) ||
            length == 0 ||
            length >= (uint)buffer.Capacity)
        {
            throw BrokerProcessNativeMethods.Failure("BROKER_PIPE_CLIENT_IMAGE_PATH_UNAVAILABLE");
        }

        return buffer.ToString();
    }

    private static string ReadSignerSha256(FileStream stableImage)
    {
        byte[] rawCertificate = ExtractSignerCertificate(stableImage);
        return Convert.ToHexString(SHA256.HashData(rawCertificate));
    }

    private static byte[] ExtractSignerCertificate(FileStream stream)
    {
        using var reader = new BinaryReader(stream, System.Text.Encoding.UTF8, leaveOpen: true);

        if (stream.Length < 0x40)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PE_HEADER_INVALID",
                "The signed artifact is too short to contain a PE header.");
        }

        stream.Position = 0;
        if (reader.ReadUInt16() != 0x5A4D)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PE_HEADER_INVALID",
                "The artifact does not begin with an MZ header.");
        }

        stream.Position = 0x3C;
        int peHeaderOffset = reader.ReadInt32();
        if (peHeaderOffset < 0x40 || peHeaderOffset > stream.Length - 24)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PE_HEADER_INVALID",
                "The PE header offset is out of bounds.");
        }

        stream.Position = peHeaderOffset;
        if (reader.ReadUInt32() != 0x00004550)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PE_HEADER_INVALID",
                "The PE signature is invalid.");
        }

        // IMAGE_FILE_HEADER.SizeOfOptionalHeader is 16 bytes into the COFF header.
        stream.Position = peHeaderOffset + 4L + 16L;
        ushort optionalHeaderSize = reader.ReadUInt16();
        long optionalHeaderOffset = peHeaderOffset + 4L + 20L;
        if (optionalHeaderOffset + optionalHeaderSize > stream.Length ||
            optionalHeaderSize < 2)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PE_OPTIONAL_HEADER_INVALID",
                "The PE optional header is truncated.");
        }

        stream.Position = optionalHeaderOffset;
        ushort optionalHeaderMagic = reader.ReadUInt16();
        int dataDirectoryOffset = optionalHeaderMagic switch
        {
            0x010B => 96,  // PE32
            0x020B => 112, // PE32+
            _ => throw new BrokerPackageVerificationException(
                "BROKER_PE_OPTIONAL_HEADER_INVALID",
                "The PE optional-header format is not supported.")
        };

        // IMAGE_DIRECTORY_ENTRY_SECURITY is data-directory slot 4.
        long certificateDirectoryRelativeOffset = dataDirectoryOffset + (4L * 8L);
        if (optionalHeaderSize < certificateDirectoryRelativeOffset + 8L)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_AUTHENTICODE_DIRECTORY_MISSING",
                "The PE security directory is missing.");
        }

        stream.Position = optionalHeaderOffset + certificateDirectoryRelativeOffset;
        uint certificateTableOffset = reader.ReadUInt32();
        uint certificateTableSize = reader.ReadUInt32();

        ulong certificateTableEnd = (ulong)certificateTableOffset + certificateTableSize;
        if (certificateTableOffset == 0 ||
            certificateTableSize < 8 ||
            certificateTableSize > 16 * 1024 * 1024 ||
            certificateTableEnd > (ulong)stream.Length)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_AUTHENTICODE_DIRECTORY_INVALID",
                "The PE certificate table is absent, oversized or out of bounds.");
        }

        ulong cursor = certificateTableOffset;
        while (cursor + 8 <= certificateTableEnd)
        {
            stream.Position = checked((long)cursor);
            uint certificateLength = reader.ReadUInt32();
            ushort certificateRevision = reader.ReadUInt16();
            ushort certificateType = reader.ReadUInt16();

            if (certificateLength < 8 ||
                cursor + certificateLength > certificateTableEnd)
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_AUTHENTICODE_ENTRY_INVALID",
                    "A PE WIN_CERTIFICATE entry is malformed.");
            }

            const ushort PkcsSignedDataType = 0x0002;
            const ushort Revision20 = 0x0200;
            if (certificateType == PkcsSignedDataType && certificateRevision == Revision20)
            {
                int payloadLength = checked((int)(certificateLength - 8));
                byte[] encodedCms = reader.ReadBytes(payloadLength);
                if (encodedCms.Length != payloadLength)
                {
                    throw new BrokerPackageVerificationException(
                        "BROKER_AUTHENTICODE_ENTRY_TRUNCATED",
                        "The PKCS#7 signer block is truncated.");
                }

                try
                {
                    var signedCms = new SignedCms();
                    signedCms.Decode(encodedCms);
                    if (signedCms.SignerInfos.Count == 0)
                    {
                        throw new BrokerPackageVerificationException(
                            "BROKER_AUTHENTICODE_SIGNER_MISSING",
                            "The PKCS#7 block contains no signer.");
                    }

                    X509Certificate2? signerCertificate = signedCms.SignerInfos[0].Certificate;
                    if (signerCertificate is null)
                    {
                        throw new BrokerPackageVerificationException(
                            "BROKER_AUTHENTICODE_SIGNER_CERTIFICATE_MISSING",
                            "The PKCS#7 signer certificate is not embedded.");
                    }

                    return signerCertificate.RawData;
                }
                catch (BrokerPackageVerificationException)
                {
                    throw;
                }
                catch (CryptographicException exception)
                {
                    throw new BrokerPackageVerificationException(
                        "BROKER_AUTHENTICODE_PKCS7_INVALID",
                        "The PE PKCS#7 signer block could not be decoded: " + exception.Message);
                }
            }

            // WIN_CERTIFICATE records are padded to an eight-byte boundary.
            cursor = (cursor + certificateLength + 7UL) & ~7UL;
        }

        throw new BrokerPackageVerificationException(
            "BROKER_AUTHENTICODE_SIGNER_MISSING",
            "The PE certificate table contains no supported PKCS#7 signer.");
    }

    private static int VerifyAuthenticode(string path, SafeFileHandle imageFileHandle)
    {
        IntPtr pathPointer = Marshal.StringToCoTaskMemUni(path);
        IntPtr fileInfoPointer = IntPtr.Zero;
        var fileInfo = new WinTrustFileInfo
        {
            StructureSize = (uint)Marshal.SizeOf<WinTrustFileInfo>(),
            FilePath = pathPointer,
            FileHandle = imageFileHandle.DangerousGetHandle(),
            KnownSubject = IntPtr.Zero
        };

        fileInfoPointer = Marshal.AllocHGlobal(Marshal.SizeOf<WinTrustFileInfo>());
        Marshal.StructureToPtr(fileInfo, fileInfoPointer, fDeleteOld: false);

        var trustData = new WinTrustData
        {
            StructureSize = (uint)Marshal.SizeOf<WinTrustData>(),
            PolicyCallbackData = IntPtr.Zero,
            SipClientData = IntPtr.Zero,
            UiChoice = UiChoiceNone,
            RevocationChecks = RevocationChecksNone,
            UnionChoice = UnionChoiceFile,
            FileInfo = fileInfoPointer,
            StateAction = StateActionVerify,
            StateData = IntPtr.Zero,
            UrlReference = IntPtr.Zero,
            ProviderFlags = CacheOnlyUrlRetrieval,
            UiContext = 0,
            SignatureSettings = IntPtr.Zero
        };

        Guid actionIdentifier = AuthenticodeVerifyAction;
        try
        {
            return NativeWinTrust.WinVerifyTrust(
                new IntPtr(-1),
                ref actionIdentifier,
                ref trustData);
        }
        finally
        {
            trustData.StateAction = StateActionClose;
            _ = NativeWinTrust.WinVerifyTrust(
                new IntPtr(-1),
                ref actionIdentifier,
                ref trustData);

            Marshal.FreeHGlobal(fileInfoPointer);
            Marshal.FreeCoTaskMem(pathPointer);
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WinTrustFileInfo
    {
        public uint StructureSize;
        public IntPtr FilePath;
        public IntPtr FileHandle;
        public IntPtr KnownSubject;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WinTrustData
    {
        public uint StructureSize;
        public IntPtr PolicyCallbackData;
        public IntPtr SipClientData;
        public uint UiChoice;
        public uint RevocationChecks;
        public uint UnionChoice;
        public IntPtr FileInfo;
        public uint StateAction;
        public IntPtr StateData;
        public IntPtr UrlReference;
        public uint ProviderFlags;
        public uint UiContext;
        public IntPtr SignatureSettings;
    }

    private static class NativeWinTrust
    {
        [DllImport("wintrust.dll", ExactSpelling = true, PreserveSig = true)]
        public static extern int WinVerifyTrust(
            IntPtr windowHandle,
            ref Guid actionIdentifier,
            ref WinTrustData trustData);
    }
}


internal sealed class BrokerProcessImageLease : IDisposable
{
    private SafeProcessHandle? _processHandle;
    private FileStream? _imageStream;

    internal BrokerProcessImageLease(
        uint processId,
        string imagePath,
        BrokerArtifactIdentity identity,
        SafeProcessHandle processHandle,
        FileStream imageStream)
    {
        ProcessId = processId;
        ImagePath = imagePath;
        Identity = identity;
        _processHandle = processHandle;
        _imageStream = imageStream;
    }

    public uint ProcessId { get; }
    public string ImagePath { get; }
    public BrokerArtifactIdentity Identity { get; }

    internal SafeProcessHandle ProcessHandle => _processHandle
        ?? throw new ObjectDisposedException(nameof(BrokerProcessImageLease));

    public bool IsProcessAlive
    {
        get
        {
            SafeProcessHandle processHandle = _processHandle
                ?? throw new ObjectDisposedException(nameof(BrokerProcessImageLease));
            uint wait = BrokerProcessNativeMethods.WaitForSingleObject(processHandle, 0);
            if (wait == BrokerProcessNativeMethods.WaitTimeout)
            {
                return true;
            }

            if (wait == BrokerProcessNativeMethods.WaitObject0)
            {
                return false;
            }

            throw BrokerProcessNativeMethods.Failure("BROKER_PROCESS_WAIT_FAILED");
        }
    }

    public bool WaitForExit(int timeoutMilliseconds)
    {
        if (timeoutMilliseconds < 0 && timeoutMilliseconds != Timeout.Infinite)
        {
            throw new ArgumentOutOfRangeException(nameof(timeoutMilliseconds));
        }

        SafeProcessHandle processHandle = _processHandle
            ?? throw new ObjectDisposedException(nameof(BrokerProcessImageLease));
        uint wait = BrokerProcessNativeMethods.WaitForSingleObject(
            processHandle,
            timeoutMilliseconds == Timeout.Infinite
                ? BrokerProcessNativeMethods.Infinite
                : checked((uint)timeoutMilliseconds));

        if (wait == BrokerProcessNativeMethods.WaitObject0)
        {
            return true;
        }

        if (wait == BrokerProcessNativeMethods.WaitTimeout)
        {
            return false;
        }

        throw BrokerProcessNativeMethods.Failure("BROKER_PROCESS_WAIT_FAILED");
    }

    public void Dispose()
    {
        _imageStream?.Dispose();
        _imageStream = null;
        _processHandle?.Dispose();
        _processHandle = null;
    }
}

internal static class BrokerTestNativeMethods
{
    [DllImport(
        "kernel32.dll",
        CharSet = CharSet.Unicode,
        EntryPoint = "CreateHardLinkW",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CreateHardLink(
        string newFileName,
        string existingFileName,
        IntPtr securityAttributes);
}


internal readonly record struct RootedFileIdentity(
    ulong VolumeSerialNumber,
    ulong FileIdLow,
    ulong FileIdHigh);

internal sealed class RootedFileOpenLease : IDisposable
{
    private FileStream? _stream;

    internal RootedFileOpenLease(FileStream stream, RootedFileIdentity identity)
    {
        _stream = stream;
        Identity = identity;
    }

    public FileStream Stream => _stream
        ?? throw new ObjectDisposedException(nameof(RootedFileOpenLease));

    public RootedFileIdentity Identity { get; }

    public FileStream DetachStream()
    {
        FileStream stream = _stream
            ?? throw new ObjectDisposedException(nameof(RootedFileOpenLease));
        _stream = null;
        return stream;
    }

    public void Dispose()
    {
        _stream?.Dispose();
        _stream = null;
    }
}

internal static class WindowsHandleRootedFileOpen
{
    private const uint FileReadData = 0x0001;
    private const uint FileReadAttributes = 0x0080;
    private const uint FileTraverse = 0x0020;
    private const uint FileExecute = 0x0020;
    private const uint Synchronize = 0x00100000;
    private const uint ShareRead = 0x0001;
    private const uint ShareWrite = 0x0002;
    private const uint ShareDelete = 0x0004;
    private const uint FileOpen = 0x00000001;
    private const uint FileAttributeNormal = 0x00000080;
    private const uint FileSynchronousIoNonAlert = 0x00000020;
    private const uint FileOpenReparsePoint = 0x00200000;
    private const uint FileNonDirectoryFile = 0x00000040;
    private const int FileAttributeTagInfoClass = 9;
    private const int FileIdInfoClass = 18;
    private const uint ObjCaseInsensitive = 0x00000040;

    private const uint FileAttributeDirectory = 0x00000010;
    private const uint FileAttributeReparsePoint = 0x00000400;

    public static RootedFileOpenLease OpenRead(string path)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Windows is required for handle-rooted file opening.");
        }

        string fullPath = Path.GetFullPath(path);
        string root = Path.GetPathRoot(fullPath)
            ?? throw new BrokerPackageVerificationException(
                "BROKER_ROOTED_PATH_ROOT_INVALID",
                "The file path has no filesystem root.");

        // The qualification profile intentionally supports a local drive-root path only.
        if (root.Length != 3 ||
            !char.IsLetter(root[0]) ||
            root[1] != ':' ||
            root[2] != Path.DirectorySeparatorChar)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_ROOTED_PATH_ROOT_UNSUPPORTED",
                "The qualification profile supports only local drive-rooted paths.");
        }

        string[] components = fullPath[root.Length..].Split(
            new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar },
            StringSplitOptions.RemoveEmptyEntries);

        if (components.Length == 0 ||
            components.Any(component =>
                component is "." or ".." ||
                component.Contains(':') ||
                component.Contains('\0')))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_ROOTED_PATH_COMPONENT_INVALID",
                "The file path contains an unsupported component.");
        }

        var directoryHandles = new List<SafeFileHandle>();
        SafeFileHandle? finalFileHandle = null;

        try
        {
            SafeFileHandle rootHandle = OpenDriveRoot(root);
            RequireDirectoryNotReparse(rootHandle, "BROKER_ROOTED_DRIVE_ROOT_INVALID");
            directoryHandles.Add(rootHandle);

            for (int index = 0; index < components.Length - 1; index++)
            {
                SafeFileHandle nextDirectory = OpenRelativeComponent(
                    directoryHandles[^1],
                    components[index],
                    isLeafFile: false);

                try
                {
                    RequireDirectoryNotReparse(
                        nextDirectory,
                        "BROKER_ROOTED_PATH_REPARSE_REJECTED");
                }
                catch
                {
                    nextDirectory.Dispose();
                    throw;
                }

                directoryHandles.Add(nextDirectory);
            }

            finalFileHandle = OpenRelativeComponent(
                directoryHandles[^1],
                components[^1],
                isLeafFile: true);

            FileAttributeTagInfoNative leafInfo = ReadFileAttributeTagInfo(finalFileHandle);
            if ((leafInfo.FileAttributes & FileAttributeReparsePoint) != 0)
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_ROOTED_PATH_REPARSE_REJECTED",
                    "The final broker file is a reparse point.");
            }

            if ((leafInfo.FileAttributes & FileAttributeDirectory) != 0)
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_ROOTED_LEAF_IS_DIRECTORY",
                    "The final broker path component is a directory.");
            }

            RootedFileIdentity identity = ReadFileIdentity(finalFileHandle);
            var stream = new FileStream(finalFileHandle, FileAccess.Read);
            finalFileHandle = null;
            return new RootedFileOpenLease(stream, identity);
        }
        catch (BrokerPackageVerificationException)
        {
            throw;
        }
        finally
        {
            finalFileHandle?.Dispose();
            for (int index = directoryHandles.Count - 1; index >= 0; index--)
            {
                directoryHandles[index].Dispose();
            }
        }
    }

    public static RootedFileIdentity GetFileIdentity(SafeFileHandle handle)
    {
        return ReadFileIdentity(handle);
    }

    private static SafeFileHandle OpenDriveRoot(string root)
    {
        const uint FileFlagOpenReparsePoint = 0x00200000;
        const uint FileFlagBackupSemantics = 0x02000000;
        SafeFileHandle handle = Native.CreateFile(
            root,
            FileReadAttributes | FileTraverse | Synchronize,
            ShareRead | ShareWrite | ShareDelete,
            IntPtr.Zero,
            FileOpenExisting,
            FileFlagOpenReparsePoint | FileFlagBackupSemantics,
            IntPtr.Zero);

        if (handle.IsInvalid)
        {
            handle.Dispose();
            throw Native.Failure("BROKER_ROOTED_DRIVE_ROOT_OPEN_FAILED");
        }

        return handle;
    }

    private const uint FileOpenExisting = 3;

    private static SafeFileHandle OpenRelativeComponent(
        SafeFileHandle parentDirectory,
        string component,
        bool isLeafFile)
    {
        IntPtr componentBuffer = Marshal.StringToHGlobalUni(component);
        IntPtr unicodeStringPointer = IntPtr.Zero;

        try
        {
            var unicodeString = new UnicodeStringNative
            {
                Length = checked((ushort)(component.Length * sizeof(char))),
                MaximumLength = checked((ushort)((component.Length + 1) * sizeof(char))),
                Buffer = componentBuffer
            };

            unicodeStringPointer = Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeStringNative>());
            Marshal.StructureToPtr(unicodeString, unicodeStringPointer, fDeleteOld: false);

            var objectAttributes = new ObjectAttributesNative
            {
                Length = (uint)Marshal.SizeOf<ObjectAttributesNative>(),
                RootDirectory = parentDirectory.DangerousGetHandle(),
                ObjectName = unicodeStringPointer,
                Attributes = ObjCaseInsensitive,
                SecurityDescriptor = IntPtr.Zero,
                SecurityQualityOfService = IntPtr.Zero
            };

            uint desiredAccess = isLeafFile
                ? FileReadData | FileReadAttributes | FileExecute | Synchronize
                : FileReadAttributes | FileTraverse | Synchronize;

            uint shareAccess = isLeafFile
                ? ShareRead
                : ShareRead | ShareWrite | ShareDelete;

            uint createOptions = FileOpenReparsePoint | FileSynchronousIoNonAlert;
            if (isLeafFile)
            {
                createOptions |= FileNonDirectoryFile;
            }

            int status = Native.NtCreateFile(
                out SafeFileHandle openedHandle,
                desiredAccess,
                ref objectAttributes,
                out _,
                IntPtr.Zero,
                FileAttributeNormal,
                shareAccess,
                FileOpen,
                createOptions,
                IntPtr.Zero,
                0);

            if (status < 0)
            {
                openedHandle?.Dispose();
                throw new BrokerPackageVerificationException(
                    "BROKER_ROOTED_RELATIVE_OPEN_FAILED",
                    "NtCreateFile relative to a retained directory handle for component '" + component +
                    "' failed with NTSTATUS 0x" +
                    unchecked((uint)status).ToString("X8", System.Globalization.CultureInfo.InvariantCulture) + ".");
            }

            if (openedHandle is null || openedHandle.IsInvalid)
            {
                openedHandle?.Dispose();
                throw new BrokerPackageVerificationException(
                    "BROKER_ROOTED_RELATIVE_HANDLE_INVALID",
                    "NtCreateFile returned an invalid handle.");
            }

            return openedHandle;
        }
        finally
        {
            if (unicodeStringPointer != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(unicodeStringPointer);
            }

            Marshal.FreeHGlobal(componentBuffer);
        }
    }

    private static void RequireDirectoryNotReparse(
        SafeFileHandle handle,
        string failureCode)
    {
        FileAttributeTagInfoNative info = ReadFileAttributeTagInfo(handle);
        if ((info.FileAttributes & FileAttributeReparsePoint) != 0)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_ROOTED_PATH_REPARSE_REJECTED",
                "A path component opened relative to its retained parent handle is a reparse point.");
        }

        if ((info.FileAttributes & FileAttributeDirectory) == 0)
        {
            throw new BrokerPackageVerificationException(
                failureCode,
                "A parent component opened relative to its parent handle is not a directory.");
        }
    }

    private static FileAttributeTagInfoNative ReadFileAttributeTagInfo(SafeFileHandle handle)
    {
        if (!Native.GetFileInformationByHandleEx(
                handle,
                FileAttributeTagInfoClass,
                out FileAttributeTagInfoNative info,
                (uint)Marshal.SizeOf<FileAttributeTagInfoNative>()))
        {
            throw Native.Failure("BROKER_ROOTED_FILE_ATTRIBUTE_QUERY_FAILED");
        }

        return info;
    }

    private static RootedFileIdentity ReadFileIdentity(SafeFileHandle handle)
    {
        if (!Native.GetFileInformationByHandleEx(
                handle,
                FileIdInfoClass,
                out FileIdInfoNative info,
                (uint)Marshal.SizeOf<FileIdInfoNative>()))
        {
            throw Native.Failure("BROKER_ROOTED_FILE_ID_QUERY_FAILED");
        }

        return new RootedFileIdentity(
            info.VolumeSerialNumber,
            info.FileIdLow,
            info.FileIdHigh);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeStringNative
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ObjectAttributesNative
    {
        public uint Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoStatusBlockNative
    {
        public IntPtr Status;
        public UIntPtr Information;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 8)]
    private struct FileAttributeTagInfoNative
    {
        public uint FileAttributes;
        public uint ReparseTag;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 8)]
    private struct FileIdInfoNative
    {
        public ulong VolumeSerialNumber;
        public ulong FileIdLow;
        public ulong FileIdHigh;
    }

    private static class Native
    {
        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "CreateFileW",
            SetLastError = true)]
        public static extern SafeFileHandle CreateFile(
            string fileName,
            uint desiredAccess,
            uint shareMode,
            IntPtr securityAttributes,
            uint creationDisposition,
            uint flagsAndAttributes,
            IntPtr templateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetFileInformationByHandleEx(
            SafeFileHandle fileHandle,
            int informationClass,
            out FileAttributeTagInfoNative information,
            uint bufferSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetFileInformationByHandleEx(
            SafeFileHandle fileHandle,
            int informationClass,
            out FileIdInfoNative information,
            uint bufferSize);

        [DllImport("ntdll.dll", ExactSpelling = true)]
        public static extern int NtCreateFile(
            out SafeFileHandle fileHandle,
            uint desiredAccess,
            ref ObjectAttributesNative objectAttributes,
            out IoStatusBlockNative ioStatusBlock,
            IntPtr allocationSize,
            uint fileAttributes,
            uint shareAccess,
            uint createDisposition,
            uint createOptions,
            IntPtr eaBuffer,
            uint eaLength);

        public static BrokerPackageVerificationException Failure(string code)
        {
            return new BrokerPackageVerificationException(
                code + "_WIN32_" +
                Marshal.GetLastWin32Error().ToString(System.Globalization.CultureInfo.InvariantCulture),
                "A Windows handle-based file operation failed.");
        }
    }
}

internal static class BrokerProcessNativeMethods
{
    public const uint WaitObject0 = 0x00000000;
    public const uint WaitTimeout = 0x00000102;
    public const uint Infinite = 0xFFFFFFFF;

    private const int ProcessImageFileMapping = 44;
    private const int StatusSuccess = 0;
    private const int StatusUnsuccessful = unchecked((int)0xC0000001);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate int NtQueryInformationProcessDelegate(
        SafeProcessHandle processHandle,
        int processInformationClass,
        IntPtr processInformation,
        uint processInformationLength,
        out uint returnLength);

    /// <summary>
    /// Qualification-only use of PROCESSINFOCLASS.ProcessImageFileMapping.
    /// The kernel compares SectionObjectPointer for the file used to create the
    /// process against the supplied file handle. Microsoft documents
    /// NtQueryInformationProcess as an internal API that can change or disappear;
    /// this path must fail closed if the export/class is not usable.
    /// </summary>
    public static void RequireImageFileMapping(
        SafeProcessHandle processHandle,
        SafeFileHandle imageFileHandle)
    {
        ArgumentNullException.ThrowIfNull(processHandle);
        ArgumentNullException.ThrowIfNull(imageFileHandle);

        if (processHandle.IsInvalid || processHandle.IsClosed ||
            imageFileHandle.IsInvalid || imageFileHandle.IsClosed)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PROCESS_IMAGE_MAPPING_HANDLE_INVALID",
                "The process or file handle supplied to the image-mapping check is invalid.");
        }

        if (!NativeLibrary.TryLoad("ntdll.dll", out IntPtr ntdllHandle))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PROCESS_IMAGE_MAPPING_API_UNAVAILABLE",
                "Could not load ntdll.dll for the native process-image mapping check.");
        }

        IntPtr processInformation = IntPtr.Zero;
        bool processReferenceAdded = false;
        bool fileReferenceAdded = false;
        try
        {
            if (!NativeLibrary.TryGetExport(
                    ntdllHandle,
                    "NtQueryInformationProcess",
                    out IntPtr queryAddress))
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_PROCESS_IMAGE_MAPPING_API_UNAVAILABLE",
                    "NtQueryInformationProcess is not exported by this Windows build.");
            }

            var query = Marshal.GetDelegateForFunctionPointer<NtQueryInformationProcessDelegate>(
                queryAddress);

            processHandle.DangerousAddRef(ref processReferenceAdded);
            imageFileHandle.DangerousAddRef(ref fileReferenceAdded);

            processInformation = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(
                processInformation,
                imageFileHandle.DangerousGetHandle());

            int status = query(
                processHandle,
                ProcessImageFileMapping,
                processInformation,
                checked((uint)IntPtr.Size),
                out _);

            if (status == StatusSuccess)
            {
                return;
            }

            if (status == StatusUnsuccessful)
            {
                throw new BrokerPackageVerificationException(
                    "BROKER_PROCESS_IMAGE_FILE_MISMATCH",
                    "The open file handle does not share the SectionObjectPointer of the file used to create the process.");
            }

            throw new BrokerPackageVerificationException(
                "BROKER_PROCESS_IMAGE_MAPPING_API_FAILED",
                "ProcessImageFileMapping returned NTSTATUS 0x" +
                unchecked((uint)status).ToString("X8", System.Globalization.CultureInfo.InvariantCulture) +
                "; no path-based fallback is permitted.");
        }
        catch (BrokerPackageVerificationException)
        {
            throw;
        }
        catch (Exception exception) when (
            exception is EntryPointNotFoundException ||
            exception is MarshalDirectiveException ||
            exception is InvalidOperationException)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PROCESS_IMAGE_MAPPING_API_FAILED",
                "The native process-image mapping query could not be invoked safely: " +
                exception.GetType().Name + ".");
        }
        finally
        {
            if (processInformation != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(processInformation);
            }

            if (fileReferenceAdded)
            {
                imageFileHandle.DangerousRelease();
            }

            if (processReferenceAdded)
            {
                processHandle.DangerousRelease();
            }

            NativeLibrary.Free(ntdllHandle);
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetNamedPipeClientProcessId(
        SafePipeHandle pipeHandle,
        out uint clientProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern SafeProcessHandle OpenProcess(
        uint desiredAccess,
        [MarshalAs(UnmanagedType.Bool)] bool inheritHandle,
        uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint GetProcessId(SafeProcessHandle processHandle);

    [DllImport(
        "kernel32.dll",
        CharSet = CharSet.Unicode,
        EntryPoint = "QueryFullProcessImageNameW",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool QueryFullProcessImageName(
        SafeProcessHandle processHandle,
        uint flags,
        StringBuilder imageName,
        ref uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(
        SafeProcessHandle handle,
        uint milliseconds);

    public static BrokerPackageVerificationException Failure(string code)
    {
        return new BrokerPackageVerificationException(
            code + "_WIN32_" +
            Marshal.GetLastWin32Error().ToString(System.Globalization.CultureInfo.InvariantCulture),
            "A native Windows process/pipe operation failed.");
    }
}

