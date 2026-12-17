using System;
using System.Diagnostics;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Cormia.PA04.OperatorPeerCapture;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 2 && args[0] == "--client")
            {
                return RunClient(args[1]);
            }

            return RunConformance();
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine("FAIL: " + exception.GetType().Name + ": " + exception.Message);
            return 1;
        }
    }

    private static int RunClient(string pipeName)
    {
        using var client = new NamedPipeClientStream(
            ".",
            pipeName,
            PipeDirection.InOut,
            PipeOptions.None,
            TokenImpersonationLevel.Identification);

        client.Connect(15000);
        client.WriteByte(0x5A);
        client.Flush();

        int acknowledgement = client.ReadByte();
        if (acknowledgement != 0xA5)
        {
            throw new InvalidOperationException("The pipe server did not acknowledge the bounded test frame.");
        }

        return 0;
    }

    private static int RunConformance()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("This qualification harness requires Windows.");
        }

        RunPurePolicyTests();
        RunLiveNamedPipeCaptureTest();

        Console.WriteLine("PA-04 operator peer capture: PASS");
        Console.WriteLine("ProductionEligible=false; no consent, enrollment, service or Runtime wiring.");
        return 0;
    }

    private static void RunPurePolicyTests()
    {
        var active = new OperatorPeerSnapshot(
            ClientProcessId: 100,
            ProcessCreationFileTime: 123456789,
            UserSid: "S-1-5-21-100-200-300-1001",
            PipeSessionId: 4,
            TokenSessionId: 4,
            AuthenticationIdLowPart: 77,
            AuthenticationIdHighPart: 0,
            TokenType: NativeMethods.TokenImpersonation,
            ImpersonationLevel: NativeMethods.SecurityIdentification,
            WtsConnectionState: NativeMethods.WtsActive,
            ProcessImagePath: @"C:\Program Files\Cormia\OperatorBroker.exe");

        OperatorPeerPolicy.RequireEligibleForConsent(active, active.UserSid);

        ExpectFailure(
            () => OperatorPeerPolicy.RequireEligibleForConsent(
                active with { WtsConnectionState = NativeMethods.WtsDisconnected },
                active.UserSid),
            "OPERATOR_SESSION_NOT_ACTIVE");

        ExpectFailure(
            () => OperatorPeerPolicy.RequireEligibleForConsent(
                active with { TokenSessionId = 5 },
                active.UserSid),
            "OPERATOR_SESSION_BINDING_MISMATCH");

        ExpectFailure(
            () => OperatorPeerPolicy.RequireEligibleForConsent(
                active,
                "S-1-5-21-100-200-300-1002"),
            "OPERATOR_SID_NOT_ENROLLED");

        ExpectFailure(
            () => OperatorPeerPolicy.RequireEligibleForConsent(
                active with { ImpersonationLevel = NativeMethods.SecurityAnonymous },
                active.UserSid),
            "OPERATOR_TOKEN_IMPERSONATION_LEVEL_INVALID");

        ExpectFailure(
            () => OperatorPeerPolicy.RequireEligibleForConsent(
                active with { TokenType = NativeMethods.TokenPrimary },
                active.UserSid),
            "OPERATOR_TOKEN_TYPE_INVALID");

        Console.WriteLine("Pure policy tests: 6 assertions PASS");
    }

    private static void RunLiveNamedPipeCaptureTest()
    {
        string pipeName = "cormia-pa04-peer-capture-" + Guid.NewGuid().ToString("N");
        using var server = new NamedPipeServerStream(
            pipeName,
            PipeDirection.InOut,
            1,
            PipeTransmissionMode.Byte,
            PipeOptions.None,
            1024,
            1024);

        string assemblyPath = Assembly.GetExecutingAssembly().Location;
        var startInfo = new ProcessStartInfo("dotnet")
        {
            UseShellExecute = false,
            CreateNoWindow = true
        };
        startInfo.ArgumentList.Add(assemblyPath);
        startInfo.ArgumentList.Add("--client");
        startInfo.ArgumentList.Add(pipeName);

        using Process child = Process.Start(startInfo)
            ?? throw new InvalidOperationException("Could not start the one-shot test client.");

        try
        {
            server.WaitForConnection();

            // Exactly one bounded frame is read. Capture must run synchronously
            // on this same thread because ImpersonateNamedPipeClient applies the
            // token for the thread that reads the last pipe message.
            int requestByte = server.ReadByte();
            if (requestByte != 0x5A)
            {
                throw new InvalidOperationException("The client frame was not the expected one-byte test request.");
            }

            using OperatorPeerLease lease = WindowsOperatorPeerCapture.CaptureAfterOneFrame(
                server.SafePipeHandle.DangerousGetHandle());

            OperatorPeerSnapshot snapshot = lease.Snapshot;
            Assert(snapshot.ClientProcessId == unchecked((uint)child.Id), "Pipe PID must equal the child process PID.");
            Assert(snapshot.PipeSessionId == snapshot.TokenSessionId, "Pipe and token Session IDs must match.");
            Assert(snapshot.UserSid.Length > 0, "The OS token must provide a user SID.");
            Assert(snapshot.AuthenticationIdLowPart != 0 || snapshot.AuthenticationIdHighPart != 0,
                "The OS token must provide a non-empty logon AuthenticationId.");
            Assert(snapshot.ProcessCreationFileTime > 0, "The process creation FILETIME must be captured.");
            Assert(snapshot.ProcessImagePath.Length > 0, "The process image path must be resolved.");
            Assert(snapshot.WtsConnectionState >= NativeMethods.WtsActive &&
                   snapshot.WtsConnectionState <= NativeMethods.WtsInit,
                "The WTS connection state must be a defined value.");
            Assert(lease.IsProcessAlive, "The retained process handle must observe the live client before ACK.");

            server.WriteByte(0xA5);
            server.Flush();

            if (!child.WaitForExit(15000))
            {
                throw new TimeoutException("The bounded pipe client did not exit after the ACK.");
            }

            Assert(child.ExitCode == 0, "The test client must receive the server ACK.");
            Assert(lease.WaitForExit(5000), "The retained process handle must signal client process exit.");

            Console.WriteLine(
                "Live pipe capture: PASS; pid=" + snapshot.ClientProcessId +
                "; session=" + snapshot.PipeSessionId +
                "; WTS=" + snapshot.WtsConnectionState +
                "; SID=" + snapshot.UserSid);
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

    private static void ExpectFailure(Action action, string expectedCode)
    {
        try
        {
            action();
        }
        catch (OperatorPeerCaptureException exception) when (exception.Code == expectedCode)
        {
            return;
        }

        throw new InvalidOperationException("Expected fail-closed code " + expectedCode + ".");
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}

internal sealed record OperatorPeerSnapshot(
    uint ClientProcessId,
    ulong ProcessCreationFileTime,
    string UserSid,
    uint PipeSessionId,
    uint TokenSessionId,
    uint AuthenticationIdLowPart,
    int AuthenticationIdHighPart,
    int TokenType,
    int ImpersonationLevel,
    int WtsConnectionState,
    string ProcessImagePath);

internal sealed class OperatorPeerCaptureException : Exception
{
    public OperatorPeerCaptureException(string code)
        : base("Windows operator peer capture failed: " + code)
    {
        Code = code;
    }

    public string Code { get; }
}

internal static class OperatorPeerPolicy
{
    public static void RequireEligibleForConsent(
        OperatorPeerSnapshot peer,
        string enrolledOperatorSid)
    {
        ArgumentNullException.ThrowIfNull(peer);

        if (string.IsNullOrWhiteSpace(enrolledOperatorSid) ||
            !string.Equals(peer.UserSid, enrolledOperatorSid, StringComparison.OrdinalIgnoreCase))
        {
            throw new OperatorPeerCaptureException("OPERATOR_SID_NOT_ENROLLED");
        }

        if (peer.PipeSessionId != peer.TokenSessionId)
        {
            throw new OperatorPeerCaptureException("OPERATOR_SESSION_BINDING_MISMATCH");
        }

        if (peer.TokenType != NativeMethods.TokenImpersonation)
        {
            throw new OperatorPeerCaptureException("OPERATOR_TOKEN_TYPE_INVALID");
        }

        if (peer.ImpersonationLevel != NativeMethods.SecurityIdentification &&
            peer.ImpersonationLevel != NativeMethods.SecurityImpersonation)
        {
            throw new OperatorPeerCaptureException("OPERATOR_TOKEN_IMPERSONATION_LEVEL_INVALID");
        }

        if (peer.WtsConnectionState != NativeMethods.WtsActive)
        {
            throw new OperatorPeerCaptureException("OPERATOR_SESSION_NOT_ACTIVE");
        }
    }
}

internal sealed class OperatorPeerLease : IDisposable
{
    private SafeProcessHandle? _processHandle;

    internal OperatorPeerLease(
        OperatorPeerSnapshot snapshot,
        SafeProcessHandle processHandle)
    {
        Snapshot = snapshot;
        _processHandle = processHandle;
    }

    public const bool ProductionEligible = false;

    public OperatorPeerSnapshot Snapshot { get; }

    public bool IsProcessAlive
    {
        get
        {
            SafeProcessHandle handle = _processHandle
                ?? throw new ObjectDisposedException(nameof(OperatorPeerLease));
            uint result = NativeMethods.WaitForSingleObject(handle, 0);
            if (result == NativeMethods.WaitTimeout)
            {
                return true;
            }

            if (result == NativeMethods.WaitObject0)
            {
                return false;
            }

            throw NativeMethods.Failure("PROCESS_WAIT_FAILED");
        }
    }

    public bool WaitForExit(int timeoutMilliseconds)
    {
        if (timeoutMilliseconds < 0 && timeoutMilliseconds != Timeout.Infinite)
        {
            throw new ArgumentOutOfRangeException(nameof(timeoutMilliseconds));
        }

        SafeProcessHandle handle = _processHandle
            ?? throw new ObjectDisposedException(nameof(OperatorPeerLease));
        uint wait = NativeMethods.WaitForSingleObject(
            handle,
            timeoutMilliseconds == Timeout.Infinite ? NativeMethods.Infinite : (uint)timeoutMilliseconds);

        if (wait == NativeMethods.WaitObject0)
        {
            return true;
        }

        if (wait == NativeMethods.WaitTimeout)
        {
            return false;
        }

        throw NativeMethods.Failure("PROCESS_WAIT_FAILED");
    }

    public void Dispose()
    {
        _processHandle?.Dispose();
        _processHandle = null;
    }
}

internal static class WindowsOperatorPeerCapture
{
    public const bool ProductionEligible = false;

    private const uint TokenQuery = 0x0008;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint Synchronize = 0x00100000;
    private const uint MaximumTokenInformationBytes = 65536;
    private const int TokenUser = 1;
    private const int TokenType = 8;
    private const int TokenImpersonationLevel = 9;
    private const int TokenStatistics = 10;
    private const int TokenSessionId = 12;
    private const int WtsConnectState = 8;

    /// <summary>
    /// Capture must be called synchronously on the same thread that read exactly
    /// one bounded client message from this pipe. It never accepts identity
    /// fields from the message payload. This helper does not establish operator
    /// enrollment, broker package trust, user consent or production authority.
    /// </summary>
    public static OperatorPeerLease CaptureAfterOneFrame(IntPtr serverPipeHandle)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Windows is required.");
        }

        if (serverPipeHandle == IntPtr.Zero || serverPipeHandle == new IntPtr(-1))
        {
            throw new OperatorPeerCaptureException("PIPE_HANDLE_INVALID");
        }

        if (!NativeMethods.GetNamedPipeClientProcessId(serverPipeHandle, out uint pipeClientPid) ||
            pipeClientPid == 0)
        {
            throw NativeMethods.Failure("PIPE_CLIENT_PID_UNAVAILABLE");
        }

        if (!NativeMethods.GetNamedPipeClientSessionId(serverPipeHandle, out uint pipeSessionId))
        {
            throw NativeMethods.Failure("PIPE_CLIENT_SESSION_UNAVAILABLE");
        }

        // Open the process using the Host Authority service token before
        // impersonating a client that may provide only SecurityIdentification.
        // The PID is read from the kernel pipe handle, never from request data.
        SafeProcessHandle? processHandle = NativeMethods.OpenProcess(
            ProcessQueryLimitedInformation | Synchronize,
            inheritHandle: false,
            processId: pipeClientPid);

        bool impersonating = false;
        try
        {
            if (processHandle.IsInvalid)
            {
                throw NativeMethods.Failure("PIPE_CLIENT_PROCESS_OPEN_FAILED");
            }

            uint handlePid = NativeMethods.GetProcessId(processHandle);
            if (handlePid == 0 || handlePid != pipeClientPid)
            {
                throw new OperatorPeerCaptureException("PIPE_PROCESS_IDENTITY_MISMATCH");
            }

            if (!NativeMethods.GetProcessTimes(
                    processHandle,
                    out FileTimeNative creationTime,
                    out _,
                    out _,
                    out _))
            {
                throw NativeMethods.Failure("PIPE_CLIENT_CREATION_TIME_UNAVAILABLE");
            }

            ulong creationFileTime =
                ((ulong)creationTime.HighDateTime << 32) | creationTime.LowDateTime;

            if (!NativeMethods.ImpersonateNamedPipeClient(serverPipeHandle))
            {
                // Never continue under the privileged Host Authority process token.
                throw NativeMethods.Failure("PIPE_CLIENT_IMPERSONATION_FAILED");
            }

            impersonating = true;

            string impersonatedSid;
            uint tokenSessionId;
            int tokenType;
            int impersonationLevel;
            TokenStatisticsNative impersonatedStatistics;

            if (!NativeMethods.OpenThreadToken(
                    NativeMethods.GetCurrentThread(),
                    TokenQuery,
                    openAsSelf: true,
                    out SafeTokenHandle threadToken))
            {
                throw NativeMethods.Failure("THREAD_TOKEN_UNAVAILABLE");
            }

            using (threadToken)
            {
                impersonatedSid = ReadTokenSid(threadToken);
                tokenSessionId = ReadTokenUInt32(threadToken, TokenSessionId);
                tokenType = ReadTokenInt32(threadToken, TokenType);
                impersonationLevel = ReadTokenInt32(threadToken, TokenImpersonationLevel);
                impersonatedStatistics =
                    ReadTokenStruct<TokenStatisticsNative>(threadToken, TokenStatistics);

                if (tokenType != NativeMethods.TokenImpersonation)
                {
                    throw new OperatorPeerCaptureException("PIPE_TOKEN_TYPE_INVALID");
                }

                if (impersonationLevel != NativeMethods.SecurityIdentification &&
                    impersonationLevel != NativeMethods.SecurityImpersonation)
                {
                    throw new OperatorPeerCaptureException("PIPE_TOKEN_IMPERSONATION_LEVEL_INVALID");
                }

                if (tokenSessionId != pipeSessionId)
                {
                    throw new OperatorPeerCaptureException("PIPE_TOKEN_SESSION_MISMATCH");
                }
            }

            // The thread token is captured. Revert before querying the process
            // primary token so no process-object access occurs under an
            // Identification-level client token.
            if (!NativeMethods.RevertToSelf())
            {
                Environment.FailFast("Host Authority could not revert Named Pipe client impersonation.");
            }

            impersonating = false;

            if (!NativeMethods.OpenProcessToken(
                    processHandle,
                    TokenQuery,
                    out SafeTokenHandle processToken))
            {
                throw NativeMethods.Failure("PIPE_CLIENT_PRIMARY_TOKEN_UNAVAILABLE");
            }

            using (processToken)
            {
                string processSid = ReadTokenSid(processToken);
                uint processSessionId = ReadTokenUInt32(processToken, TokenSessionId);
                TokenStatisticsNative processStatistics =
                    ReadTokenStruct<TokenStatisticsNative>(processToken, TokenStatistics);
                int processTokenType = ReadTokenInt32(processToken, TokenType);

                if (processTokenType != NativeMethods.TokenPrimary)
                {
                    throw new OperatorPeerCaptureException("PIPE_CLIENT_PRIMARY_TOKEN_INVALID");
                }

                if (!string.Equals(impersonatedSid, processSid, StringComparison.OrdinalIgnoreCase))
                {
                    throw new OperatorPeerCaptureException("PIPE_PROCESS_USER_SID_MISMATCH");
                }

                if (processSessionId != pipeSessionId)
                {
                    throw new OperatorPeerCaptureException("PIPE_PROCESS_SESSION_MISMATCH");
                }

                if (!SameLuid(
                        impersonatedStatistics.AuthenticationId,
                        processStatistics.AuthenticationId))
                {
                    throw new OperatorPeerCaptureException("PIPE_LOGON_SESSION_MISMATCH");
                }
            }

            string processImagePath = ReadProcessImagePath(processHandle);
            int wtsState = ReadWtsConnectionState(pipeSessionId);

            if (!NativeMethods.GetNamedPipeClientProcessId(serverPipeHandle, out uint pidAfterCapture) ||
                pidAfterCapture != pipeClientPid)
            {
                throw new OperatorPeerCaptureException("PIPE_CLIENT_PID_CHANGED");
            }

            if (NativeMethods.WaitForSingleObject(processHandle, 0) != NativeMethods.WaitTimeout)
            {
                throw new OperatorPeerCaptureException("PIPE_CLIENT_PROCESS_EXITED_DURING_CAPTURE");
            }

            var snapshot = new OperatorPeerSnapshot(
                ClientProcessId: pipeClientPid,
                ProcessCreationFileTime: creationFileTime,
                UserSid: impersonatedSid,
                PipeSessionId: pipeSessionId,
                TokenSessionId: tokenSessionId,
                AuthenticationIdLowPart: impersonatedStatistics.AuthenticationId.LowPart,
                AuthenticationIdHighPart: impersonatedStatistics.AuthenticationId.HighPart,
                TokenType: tokenType,
                ImpersonationLevel: impersonationLevel,
                WtsConnectionState: wtsState,
                ProcessImagePath: processImagePath);

            SafeProcessHandle retainedProcessHandle = processHandle;
            processHandle = null;
            return new OperatorPeerLease(snapshot, retainedProcessHandle);
        }
        finally
        {
            processHandle?.Dispose();

            if (impersonating && !NativeMethods.RevertToSelf())
            {
                // Continuing on a thread whose impersonation could not be
                // reverted would risk leaking the client token into later work.
                Environment.FailFast("Host Authority could not revert Named Pipe client impersonation.");
            }
        }
    }

    private static string ReadTokenSid(SafeTokenHandle token)
    {
        IntPtr buffer = ReadTokenInformationBuffer(token, TokenUser);
        try
        {
            TokenUserNative user = Marshal.PtrToStructure<TokenUserNative>(buffer);
            if (user.UserSid == IntPtr.Zero)
            {
                throw new OperatorPeerCaptureException("TOKEN_USER_SID_MISSING");
            }

            if (!NativeMethods.ConvertSidToStringSid(user.UserSid, out IntPtr text))
            {
                throw NativeMethods.Failure("TOKEN_USER_SID_FORMAT_FAILED");
            }

            try
            {
                return Marshal.PtrToStringUni(text)
                    ?? throw new OperatorPeerCaptureException("TOKEN_USER_SID_FORMAT_FAILED");
            }
            finally
            {
                NativeMethods.LocalFree(text);
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static uint ReadTokenUInt32(SafeTokenHandle token, int informationClass)
    {
        IntPtr buffer = ReadTokenInformationBuffer(token, informationClass);
        try
        {
            return unchecked((uint)Marshal.ReadInt32(buffer));
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static int ReadTokenInt32(SafeTokenHandle token, int informationClass)
    {
        IntPtr buffer = ReadTokenInformationBuffer(token, informationClass);
        try
        {
            return Marshal.ReadInt32(buffer);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static T ReadTokenStruct<T>(SafeTokenHandle token, int informationClass)
        where T : struct
    {
        IntPtr buffer = ReadTokenInformationBuffer(token, informationClass);
        try
        {
            return Marshal.PtrToStructure<T>(buffer);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static IntPtr ReadTokenInformationBuffer(SafeTokenHandle token, int informationClass)
    {
        _ = NativeMethods.GetTokenInformation(
            token,
            informationClass,
            IntPtr.Zero,
            0,
            out uint requiredBytes);

        int error = Marshal.GetLastWin32Error();
        if (requiredBytes == 0 ||
            requiredBytes > MaximumTokenInformationBytes ||
            error != NativeMethods.ErrorInsufficientBuffer)
        {
            throw new OperatorPeerCaptureException("TOKEN_INFORMATION_SIZE_INVALID");
        }

        IntPtr buffer = Marshal.AllocHGlobal(checked((int)requiredBytes));
        if (!NativeMethods.GetTokenInformation(
                token,
                informationClass,
                buffer,
                requiredBytes,
                out uint returnedBytes))
        {
            Marshal.FreeHGlobal(buffer);
            throw NativeMethods.Failure("TOKEN_INFORMATION_QUERY_FAILED");
        }

        if (returnedBytes == 0 || returnedBytes > requiredBytes)
        {
            Marshal.FreeHGlobal(buffer);
            throw new OperatorPeerCaptureException("TOKEN_INFORMATION_SIZE_INVALID");
        }

        return buffer;
    }

    private static string ReadProcessImagePath(SafeProcessHandle processHandle)
    {
        var buffer = new StringBuilder(32768);
        uint length = (uint)buffer.Capacity;
        if (!NativeMethods.QueryFullProcessImageName(
                processHandle,
                0,
                buffer,
                ref length) ||
            length == 0 ||
            length >= (uint)buffer.Capacity)
        {
            throw NativeMethods.Failure("PIPE_CLIENT_IMAGE_PATH_UNAVAILABLE");
        }

        return buffer.ToString();
    }

    private static int ReadWtsConnectionState(uint sessionId)
    {
        if (!NativeMethods.WtsQuerySessionInformation(
                IntPtr.Zero,
                sessionId,
                8,
                out IntPtr buffer,
                out uint bytesReturned))
        {
            throw NativeMethods.Failure("WTS_SESSION_QUERY_FAILED");
        }

        try
        {
            if (buffer == IntPtr.Zero || bytesReturned < sizeof(int))
            {
                throw new OperatorPeerCaptureException("WTS_SESSION_STATE_INVALID");
            }

            int state = Marshal.ReadInt32(buffer);
            if (state < NativeMethods.WtsActive || state > NativeMethods.WtsInit)
            {
                throw new OperatorPeerCaptureException("WTS_SESSION_STATE_INVALID");
            }

            return state;
        }
        finally
        {
            if (buffer != IntPtr.Zero)
            {
                NativeMethods.WtsFreeMemory(buffer);
            }
        }
    }

    private static bool SameLuid(LuidNative left, LuidNative right)
    {
        return left.LowPart == right.LowPart && left.HighPart == right.HighPart;
    }
}

internal static class NativeMethods
{
    public const int TokenPrimary = 1;
    public const int TokenImpersonation = 2;
    public const int SecurityAnonymous = 0;
    public const int SecurityIdentification = 1;
    public const int SecurityImpersonation = 2;
    public const int WtsActive = 0;
    public const int WtsDisconnected = 4;
    public const int WtsInit = 9;

    public const uint WaitObject0 = 0x00000000;
    public const uint WaitTimeout = 0x00000102;
    public const uint Infinite = 0xFFFFFFFF;
    public const int ErrorInsufficientBuffer = 122;

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentThread();

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool ImpersonateNamedPipeClient(IntPtr pipeHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool RevertToSelf();

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool OpenThreadToken(
        IntPtr threadHandle,
        uint desiredAccess,
        [MarshalAs(UnmanagedType.Bool)] bool openAsSelf,
        out SafeTokenHandle tokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetTokenInformation(
        SafeTokenHandle tokenHandle,
        int informationClass,
        IntPtr information,
        uint informationLength,
        out uint returnLength);

    [DllImport("advapi32.dll", EntryPoint = "ConvertSidToStringSidW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr stringSid);

    [DllImport("kernel32.dll")]
    public static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern SafeProcessHandle OpenProcess(
        uint desiredAccess,
        [MarshalAs(UnmanagedType.Bool)] bool inheritHandle,
        uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint GetProcessId(SafeProcessHandle processHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetProcessTimes(
        SafeProcessHandle processHandle,
        out FileTimeNative creationTime,
        out FileTimeNative exitTime,
        out FileTimeNative kernelTime,
        out FileTimeNative userTime);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool OpenProcessToken(
        SafeProcessHandle processHandle,
        uint desiredAccess,
        out SafeTokenHandle tokenHandle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "QueryFullProcessImageNameW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool QueryFullProcessImageName(
        SafeProcessHandle processHandle,
        uint flags,
        StringBuilder imageName,
        ref uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetNamedPipeClientProcessId(IntPtr pipeHandle, out uint clientProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetNamedPipeClientSessionId(IntPtr pipeHandle, out uint clientSessionId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, EntryPoint = "WTSQuerySessionInformationW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool WtsQuerySessionInformation(
        IntPtr server,
        uint sessionId,
        int informationClass,
        out IntPtr buffer,
        out uint bytesReturned);

    [DllImport("wtsapi32.dll", EntryPoint = "WTSFreeMemory")]
    public static extern void WtsFreeMemory(IntPtr memory);

    public static OperatorPeerCaptureException Failure(string code)
    {
        return new OperatorPeerCaptureException(
            code + "_WIN32_" + Marshal.GetLastWin32Error().ToString(System.Globalization.CultureInfo.InvariantCulture));
    }
}

[StructLayout(LayoutKind.Sequential)]
internal struct TokenUserNative
{
    public IntPtr UserSid;
    public uint Attributes;
}

[StructLayout(LayoutKind.Sequential)]
internal struct LuidNative
{
    public uint LowPart;
    public int HighPart;
}

[StructLayout(LayoutKind.Sequential)]
internal struct TokenStatisticsNative
{
    public LuidNative TokenId;
    public LuidNative AuthenticationId;
    public long ExpirationTime;
    public int TokenType;
    public int ImpersonationLevel;
    public uint DynamicCharged;
    public uint DynamicAvailable;
    public uint GroupCount;
    public uint PrivilegeCount;
    public LuidNative ModifiedId;
}

[StructLayout(LayoutKind.Sequential)]
internal struct FileTimeNative
{
    public uint LowDateTime;
    public uint HighDateTime;
}

internal sealed class SafeProcessHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    public SafeProcessHandle()
        : base(ownsHandle: true)
    {
    }

    protected override bool ReleaseHandle()
    {
        return NativeMethods.CloseHandle(handle);
    }
}

internal sealed class SafeTokenHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    public SafeTokenHandle()
        : base(ownsHandle: true)
    {
    }

    protected override bool ReleaseHandle()
    {
        return NativeMethods.CloseHandle(handle);
    }
}
