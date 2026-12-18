using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Cormia.PA04.CSharpPeerImage;

internal static class Program
{
    private const uint ProcessQueryInformation = 0x0400;
    private const uint Synchronize = 0x00100000;
    private const uint WaitObject0 = 0x00000000;
    private const int ProcessImageFileMapping = 44;
    private const int StatusSuccess = 0;
    private const int StatusUnsuccessful = unchecked((int)0xC0000001);

    private static async Task<int> Main(string[] args)
    {
        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("FAIL: this qualification probe requires Windows.");
            return 2;
        }

        if (args.Length != 1)
        {
            Console.Error.WriteLine("Usage: Cormia.PA04.CSharpPeerImage.Qualification.exe <client-exe>");
            return 2;
        }

        string clientPath = Path.GetFullPath(args[0]);
        if (!File.Exists(clientPath))
        {
            Console.Error.WriteLine("FAIL: C# pipe-client executable does not exist.");
            return 2;
        }

        string clientDirectory = Path.GetDirectoryName(clientPath)
            ?? throw new InvalidOperationException("The C# client directory could not be resolved.");
        // Hard links require the same volume; place the fixture beside the client,
        // whose workflow output is under RUNNER_TEMP.
        string tempRoot = Path.Combine(
            clientDirectory,
            ".cormia-pa04-csharp-peer-image-" + Guid.NewGuid().ToString("N"));
        string pipeName = "cormia-pa04-csharp-peer-" + Guid.NewGuid().ToString("N");
        string aliasRoot = Path.Combine(tempRoot, "hardlink");
        string copyRoot = Path.Combine(tempRoot, "copy");
        string aliasPath = Path.Combine(aliasRoot, Path.GetFileName(clientPath));
        string copyPath = Path.Combine(copyRoot, Path.GetFileName(clientPath));

        Process? child = null;
        try
        {
            Directory.CreateDirectory(tempRoot);

            using var server = new NamedPipeServerStream(
                pipeName,
                PipeDirection.InOut,
                1,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous,
                4096,
                4096);

            var startInfo = new ProcessStartInfo(clientPath)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetDirectoryName(clientPath)
                    ?? throw new InvalidOperationException("The C# client directory could not be resolved.")
            };
            startInfo.ArgumentList.Add("--pipe-client");
            startInfo.ArgumentList.Add(pipeName);

            child = Process.Start(startInfo)
                ?? throw new InvalidOperationException("The C# pipe client could not be started.");
            uint childPid = checked((uint)child.Id);

            await server.WaitForConnectionAsync().WaitAsync(TimeSpan.FromSeconds(15));
            byte[] request = new byte[1];
            int bytesRead = await server.ReadAsync(request.AsMemory(0, 1))
                .AsTask()
                .WaitAsync(TimeSpan.FromSeconds(15));
            if (bytesRead != 1 || request[0] != 0x5A)
            {
                throw new InvalidOperationException("The C# client did not send the expected bounded test frame.");
            }
            Console.WriteLine("PASS: native C# executable connected to the Named Pipe and sent the request frame.");

            if (!Native.GetNamedPipeClientProcessId(server.SafePipeHandle, out uint pipePid) ||
                pipePid == 0)
            {
                throw Native.LastError("GetNamedPipeClientProcessId failed.");
            }
            if (pipePid != childPid)
            {
                throw new InvalidOperationException("The PID from the actual pipe handle did not match the launched C# client.");
            }
            Console.WriteLine("PASS: PID obtained from the server pipe handle matches the launched C# process.");

            // This wrong expectation is intentionally rejected by the same equality boundary.
            uint wrongExpectedPid = checked(childPid + 1);
            if (pipePid == wrongExpectedPid)
            {
                throw new InvalidOperationException("The deliberately mismatched expected PID was accepted.");
            }
            Console.WriteLine("PASS: deliberately mismatched expected PID is not accepted.");

            using SafeProcessHandle processHandle = Native.OpenProcess(
                ProcessQueryInformation | Synchronize,
                inheritHandle: false,
                processId: pipePid);
            if (processHandle.IsInvalid)
            {
                throw Native.LastError("OpenProcess failed for the pipe-derived PID.");
            }
            if (Native.GetProcessId(processHandle) != pipePid)
            {
                throw new InvalidOperationException("The retained process handle resolved to a different PID.");
            }
            Console.WriteLine("PASS: a retained OS process handle resolves to the pipe-derived PID.");

            var imagePathBuffer = new StringBuilder(32768);
            uint imagePathCapacity = checked((uint)imagePathBuffer.Capacity);
            if (!Native.QueryFullProcessImageName(
                    processHandle,
                    0,
                    imagePathBuffer,
                    ref imagePathCapacity))
            {
                throw Native.LastError("QueryFullProcessImageName failed for the retained process handle.");
            }

            string processImagePath = Path.GetFullPath(imagePathBuffer.ToString());
            if (!string.Equals(processImagePath, clientPath, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    "The image path from the retained process handle did not match the launched C# client.");
            }
            Console.WriteLine("PASS: image path obtained from the retained process handle matches the C# client executable.");

            using (var exactImage = OpenImage(clientPath))
            {
                Native.RequireImageFileMapping(processHandle, exactImage.SafeFileHandle);
            }
            Console.WriteLine("PASS: ProcessImageFileMapping accepts the exact C# process image file object.");

            Directory.CreateDirectory(aliasRoot);
            if (!Native.CreateHardLink(aliasPath, clientPath, IntPtr.Zero))
            {
                int error = Marshal.GetLastWin32Error();
                throw new InvalidOperationException(
                    "CreateHardLink failed for the same-file alias fixture; Win32=" +
                    error.ToString(System.Globalization.CultureInfo.InvariantCulture) + ".",
                    new Win32Exception(error));
            }
            using (var hardLinkImage = OpenImage(aliasPath))
            {
                Native.RequireImageFileMapping(processHandle, hardLinkImage.SafeFileHandle);
            }
            Console.WriteLine("PASS: a hard-link alias to the same file object is accepted.");

            Directory.CreateDirectory(copyRoot);
            File.Copy(clientPath, copyPath, overwrite: false);
            using (var byteCopy = OpenImage(copyPath))
            {
                if (Native.IsImageFileMapping(processHandle, byteCopy.SafeFileHandle))
                {
                    throw new InvalidOperationException("A byte-identical copy with a different file object was accepted.");
                }
            }
            Console.WriteLine("PASS: a byte-identical copy with a different file object is rejected.");

            if (!child.HasExited && !NativeIsAlive(processHandle))
            {
                throw new InvalidOperationException("The retained process handle did not preserve the live process observation.");
            }

            await server.WriteAsync(new byte[] { 0xA5 });
            await server.FlushAsync();
            if (!child.WaitForExit(15000))
            {
                throw new TimeoutException("The C# pipe client did not exit after the ACK.");
            }
            if (child.ExitCode != 0)
            {
                throw new InvalidOperationException("The C# pipe client rejected the ACK or exited unsuccessfully.");
            }
            if (Native.WaitForSingleObject(processHandle, 5000) != WaitObject0)
            {
                throw new InvalidOperationException("The retained process handle did not observe the C# client's exit.");
            }
            Console.WriteLine("PASS: ACK delivered; retained process handle observed the exact C# client's exit.");

            Console.WriteLine("NOT RUN: Authenticode, WinVerifyTrust, publisher pin, package identity and version policy.");
            Console.WriteLine("RESULT: CSHARP_PEER_IMAGE_TRANSPORT_ONLY_PASS");
            Console.WriteLine("ProductionEligible=false; this fixture is not a trusted broker and does not qualify package trust.");
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine("FAIL: " + exception.GetType().Name + ": " + exception.Message);
            return 1;
        }
        finally
        {
            if (child is not null)
            {
                try
                {
                    if (!child.HasExited)
                    {
                        child.Kill(entireProcessTree: true);
                        child.WaitForExit(5000);
                    }
                }
                catch (InvalidOperationException)
                {
                    // The process may already have exited between the check and cleanup.
                }
                child.Dispose();
            }

            try
            {
                if (Directory.Exists(tempRoot))
                {
                    Directory.Delete(tempRoot, recursive: true);
                }
            }
            catch (IOException exception)
            {
                Console.Error.WriteLine("WARNING: temporary fixture cleanup was incomplete: " + exception.Message);
            }
            catch (UnauthorizedAccessException exception)
            {
                Console.Error.WriteLine("WARNING: temporary fixture cleanup was denied: " + exception.Message);
            }
        }
    }

    private static FileStream OpenImage(string path)
    {
        const uint FileReadData = 0x0001;
        const uint FileReadAttributes = 0x0080;
        const uint FileExecute = 0x0020;
        const uint Synchronize = 0x00100000;
        const uint ShareRead = 0x0001;
        const uint OpenExisting = 3;
        const uint FileFlagOpenReparsePoint = 0x00200000;

        SafeFileHandle handle = Native.CreateFile(
            path,
            FileReadData | FileReadAttributes | FileExecute | Synchronize,
            ShareRead,
            IntPtr.Zero,
            OpenExisting,
            FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (handle.IsInvalid)
        {
            handle.Dispose();
            throw Native.LastError("CreateFileW could not open the image with read, execute and synchronize access.");
        }

        return new FileStream(handle, FileAccess.Read);
    }

    private static bool NativeIsAlive(SafeProcessHandle processHandle)
    {
        return Native.WaitForSingleObject(processHandle, 0) == Native.WaitTimeout;
    }

    private static class Native
    {
        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        private delegate int NtQueryInformationProcessDelegate(
            SafeProcessHandle processHandle,
            int processInformationClass,
            IntPtr processInformation,
            uint processInformationLength,
            out uint returnLength);

        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "CreateFileW",
            SetLastError = true)]
        internal static extern SafeFileHandle CreateFile(
            string fileName,
            uint desiredAccess,
            uint shareMode,
            IntPtr securityAttributes,
            uint creationDisposition,
            uint flagsAndAttributes,
            IntPtr templateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetNamedPipeClientProcessId(
            SafePipeHandle pipeHandle,
            out uint clientProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern SafeProcessHandle OpenProcess(
            uint desiredAccess,
            [MarshalAs(UnmanagedType.Bool)] bool inheritHandle,
            uint processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern uint GetProcessId(SafeProcessHandle processHandle);

        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "QueryFullProcessImageNameW",
            SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool QueryFullProcessImageName(
            SafeProcessHandle processHandle,
            uint flags,
            StringBuilder imageName,
            ref uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern uint WaitForSingleObject(
            SafeProcessHandle handle,
            uint milliseconds);

        [DllImport(
            "kernel32.dll",
            CharSet = CharSet.Unicode,
            EntryPoint = "CreateHardLinkW",
            SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool CreateHardLink(
            string fileName,
            string existingFileName,
            IntPtr securityAttributes);

        internal static void RequireImageFileMapping(
            SafeProcessHandle processHandle,
            SafeFileHandle imageFileHandle)
        {
            if (!IsImageFileMapping(processHandle, imageFileHandle))
            {
                throw new InvalidOperationException(
                    "The opened file does not share the process image SectionObjectPointer.");
            }
        }

        internal static bool IsImageFileMapping(
            SafeProcessHandle processHandle,
            SafeFileHandle imageFileHandle)
        {
            if (processHandle.IsInvalid || processHandle.IsClosed ||
                imageFileHandle.IsInvalid || imageFileHandle.IsClosed)
            {
                throw new InvalidOperationException("A native process/file handle is invalid.");
            }

            if (!NativeLibrary.TryLoad("ntdll.dll", out IntPtr ntdllHandle))
            {
                throw new PlatformNotSupportedException("ntdll.dll could not be loaded.");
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
                    throw new PlatformNotSupportedException(
                        "NtQueryInformationProcess is not exported by this Windows build.");
                }

                var query = Marshal.GetDelegateForFunctionPointer<NtQueryInformationProcessDelegate>(
                    queryAddress);
                processHandle.DangerousAddRef(ref processReferenceAdded);
                imageFileHandle.DangerousAddRef(ref fileReferenceAdded);
                processInformation = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(processInformation, imageFileHandle.DangerousGetHandle());

                int status = query(
                    processHandle,
                    ProcessImageFileMapping,
                    processInformation,
                    checked((uint)IntPtr.Size),
                    out _);

                if (status == StatusSuccess)
                {
                    return true;
                }
                if (status == StatusUnsuccessful)
                {
                    return false;
                }

                throw new InvalidOperationException(
                    "ProcessImageFileMapping returned unexpected NTSTATUS 0x" +
                    unchecked((uint)status).ToString("X8", System.Globalization.CultureInfo.InvariantCulture) +
                    "; no path/content fallback is permitted.");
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

        internal static Exception LastError(string message)
        {
            return new Win32Exception(Marshal.GetLastWin32Error(), message);
        }

        internal const uint WaitTimeout = 0x00000102;
    }
}
