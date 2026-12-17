using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace Cormia.PA04.BrokerPackageVerification;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 9)
            {
                throw new ArgumentException(
                    "Expected approved, unapproved, unsigned, tampered, old-version, wrong-product paths, signer SHA-256, product name and minimum version.");
            }

            string approvedPath = args[0];
            string unapprovedPath = args[1];
            string unsignedPath = args[2];
            string tamperedPath = args[3];
            string oldVersionPath = args[4];
            string wrongProductPath = args[5];
            string pinnedSignerSha256 = NormalizeFingerprint(args[6]);
            string expectedProduct = args[7];
            if (!Version.TryParse(args[8], out Version? minimumVersion) || minimumVersion is null)
            {
                throw new ArgumentException("Minimum version is invalid.");
            }

            BrokerArtifactIdentity approved = BrokerArtifactVerifier.Verify(
                approvedPath, pinnedSignerSha256, expectedProduct, minimumVersion);

            Assert(approved.FileVersion >= minimumVersion, "Approved artifact must satisfy the version floor.");
            Assert(approved.ProductName == expectedProduct, "Approved artifact must match the product identity.");
            Assert(approved.SignerSha256 == pinnedSignerSha256, "Approved artifact must match the pinned signer.");
            Console.WriteLine("Approved signer + product + version: PASS");

            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    unapprovedPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_SIGNER_NOT_PINNED");

            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    unsignedPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_AUTHENTICODE_NOT_TRUSTED");

            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    tamperedPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_AUTHENTICODE_NOT_TRUSTED");

            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    oldVersionPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_VERSION_BELOW_MINIMUM");

            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    wrongProductPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_PRODUCT_IDENTITY_MISMATCH");

            Console.WriteLine("Unapproved signer rejected despite a valid OS trust chain: PASS");
            Console.WriteLine("Unsigned artifact rejected: PASS");
            Console.WriteLine("Modified-after-signing artifact rejected: PASS");
            Console.WriteLine("Older signed artifact rejected by version floor: PASS");
            Console.WriteLine("Wrong product identity rejected: PASS");
            Console.WriteLine("PA-04 broker package-verification native qualification: 6 assertions PASS");
            Console.WriteLine("ProductionEligible=false; test certificates only; no Cormia broker or Host Authority wiring.");
            Console.WriteLine("Scope: file-path Authenticode + signer/product/version policy only; no process-image binding, revocation qualification or production update policy.");
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine("FAIL: " + exception.GetType().Name + ": " + exception.Message);
            return 1;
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
        if (string.IsNullOrWhiteSpace(filePath) ||
            !File.Exists(filePath))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_FILE_NOT_FOUND",
                "Broker artifact does not exist.");
        }

        string fullPath = Path.GetFullPath(filePath);
        FileAttributes attributes = File.GetAttributes(fullPath);
        if ((attributes & FileAttributes.Directory) != 0 ||
            (attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_FILE_TYPE_OR_REPARSE_REJECTED",
                "Broker artifact is not a regular non-reparse file.");
        }

        int trustStatus = VerifyAuthenticode(fullPath);
        if (trustStatus != 0)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_AUTHENTICODE_NOT_TRUSTED",
                "WinVerifyTrust rejected the artifact with status 0x" +
                unchecked((uint)trustStatus).ToString("X8", System.Globalization.CultureInfo.InvariantCulture) + ".");
        }

        string signerFingerprint = ReadSignerSha256(fullPath);
        if (!string.Equals(
                signerFingerprint,
                pinnedSignerSha256,
                StringComparison.OrdinalIgnoreCase))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_SIGNER_NOT_PINNED",
                "The Authenticode signer is not the host-pinned publisher.");
        }

        FileVersionInfo versionInfo = FileVersionInfo.GetVersionInfo(fullPath);
        if (!string.Equals(
                versionInfo.ProductName,
                expectedProductName,
                StringComparison.Ordinal))
        {
            throw new BrokerPackageVerificationException(
                "BROKER_PRODUCT_IDENTITY_MISMATCH",
                "The signed file's product identity does not match the authorized broker product.");
        }

        if (!Version.TryParse(versionInfo.FileVersion, out Version? fileVersion) ||
            fileVersion is null)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_FILE_VERSION_INVALID",
                "The signed file does not expose a parseable file version.");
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
            versionInfo.ProductName ?? string.Empty,
            fileVersion);
    }

    private static string ReadSignerSha256(string path)
    {
        try
        {
            using var certificate = X509Certificate.CreateFromSignedFile(path);
            return Convert.ToHexString(SHA256.HashData(certificate.GetRawCertData()));
        }
        catch (Exception exception) when (
            exception is CryptographicException ||
            exception is ArgumentException ||
            exception is PlatformNotSupportedException)
        {
            throw new BrokerPackageVerificationException(
                "BROKER_SIGNER_CERTIFICATE_UNAVAILABLE",
                "The artifact signer certificate could not be extracted: " + exception.GetType().Name + ".");
        }
    }

    private static int VerifyAuthenticode(string path)
    {
        IntPtr pathPointer = Marshal.StringToCoTaskMemUni(path);
        IntPtr fileInfoPointer = IntPtr.Zero;
        var fileInfo = new WinTrustFileInfo
        {
            StructureSize = (uint)Marshal.SizeOf<WinTrustFileInfo>(),
            FilePath = pathPointer,
            FileHandle = IntPtr.Zero,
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
