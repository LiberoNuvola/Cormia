using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Cryptography.Pkcs;

namespace Cormia.PA04.BrokerPackageVerification;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 3 && args[0] == "--create-test-certificates")
            {
                Console.WriteLine("CERTIFICATE FACTORY: entered.");
                Console.Out.Flush();
                return CreateTestCertificates(args[1], args[2]);
            }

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

            Console.WriteLine("CHECK: approved signer/product/version");
            Console.Out.Flush();
            BrokerArtifactIdentity approved = BrokerArtifactVerifier.Verify(
                approvedPath, pinnedSignerSha256, expectedProduct, minimumVersion);

            Assert(approved.FileVersion >= minimumVersion, "Approved artifact must satisfy the version floor.");
            Assert(approved.ProductName == expectedProduct, "Approved artifact must match the product identity.");
            Assert(approved.SignerSha256 == pinnedSignerSha256, "Approved artifact must match the pinned signer.");
            Console.WriteLine("Approved signer + product + version: PASS");

            Console.WriteLine("CHECK: unapproved but OS-trusted signer");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    unapprovedPath, pinnedSignerSha256, expectedProduct, minimumVersion),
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

            Console.WriteLine("CHECK: version below approved floor");
            Console.Out.Flush();
            ExpectFailure(
                () => BrokerArtifactVerifier.Verify(
                    oldVersionPath, pinnedSignerSha256, expectedProduct, minimumVersion),
                "BROKER_VERSION_BELOW_MINIMUM");

            Console.WriteLine("CHECK: wrong product identity");
            Console.Out.Flush();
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

    private static int CreateTestCertificates(string directory, string pfxPassword)
    {
        Console.WriteLine("CERTIFICATE FACTORY: ensuring output directory.");
        Console.Out.Flush();
        Directory.CreateDirectory(directory);

        Console.WriteLine("CERTIFICATE FACTORY: creating approved certificate.");
        Console.Out.Flush();
        TestSigningCertificate approved = CreateCodeSigningCertificate(
            "CN=Cormia PA04 Approved Qualification Publisher",
            pfxPassword);
        Console.WriteLine("CERTIFICATE FACTORY: creating unapproved certificate.");
        Console.Out.Flush();
        TestSigningCertificate unapproved = CreateCodeSigningCertificate(
            "CN=Cormia PA04 Unapproved Qualification Publisher",
            pfxPassword);

        Console.WriteLine("CERTIFICATE FACTORY: writing PFX and fingerprints.");
        Console.Out.Flush();
        WriteTestCertificate(directory, "approved", approved);
        WriteTestCertificate(directory, "unapproved", unapproved);

        Console.WriteLine("CERTIFICATE FACTORY: importing public certificates into CurrentUser stores.");
        Console.Out.Flush();
        AddPublicCertificateToCurrentUserTrust(approved.RawCertificate);
        AddPublicCertificateToCurrentUserTrust(unapproved.RawCertificate);

        Console.WriteLine("Created and trusted two ephemeral test-only Code Signing certificates.");
        Console.WriteLine("Approved signer SHA-256: " + approved.Sha256Fingerprint);
        Console.WriteLine("Unapproved signer SHA-256: " + unapproved.Sha256Fingerprint);
        return 0;
    }

    private static TestSigningCertificate CreateCodeSigningCertificate(
        string subject,
        string pfxPassword)
    {
        Console.WriteLine("CERTIFICATE FACTORY: RSA.Create(2048) for " + subject);
        Console.Out.Flush();
        using RSA rsa = RSA.Create(2048);
        Console.WriteLine("CERTIFICATE FACTORY: RSA ready; building certificate request.");
        Console.Out.Flush();
        var request = new CertificateRequest(
            subject,
            rsa,
            HashAlgorithmName.SHA256,
            RSASignaturePadding.Pkcs1);

        request.CertificateExtensions.Add(
            new X509BasicConstraintsExtension(false, false, 0, critical: true));
        request.CertificateExtensions.Add(
            new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, critical: true));

        var enhancedKeyUsages = new OidCollection();
        enhancedKeyUsages.Add(new Oid("1.3.6.1.5.5.7.3.3"));
        request.CertificateExtensions.Add(
            new X509EnhancedKeyUsageExtension(enhancedKeyUsages, critical: true));

        Console.WriteLine("CERTIFICATE FACTORY: creating self-signed certificate.");
        Console.Out.Flush();
        using X509Certificate2 certificate = request.CreateSelfSigned(
            DateTimeOffset.UtcNow.AddMinutes(-5),
            DateTimeOffset.UtcNow.AddDays(2));

        Console.WriteLine("CERTIFICATE FACTORY: exporting certificate/PFX.");
        Console.Out.Flush();
        byte[] rawCertificate = certificate.RawData;
        byte[] pkcs12 = certificate.Export(X509ContentType.Pfx, pfxPassword);

        return new TestSigningCertificate(
            pkcs12,
            rawCertificate,
            Convert.ToHexString(SHA256.HashData(rawCertificate)),
            certificate.Thumbprint);
    }

    private static void WriteTestCertificate(
        string directory,
        string name,
        TestSigningCertificate certificate)
    {
        File.WriteAllBytes(Path.Combine(directory, name + ".pfx"), certificate.Pkcs12);
        File.WriteAllText(
            Path.Combine(directory, name + "-fingerprint.txt"),
            certificate.Sha256Fingerprint);
        File.WriteAllText(
            Path.Combine(directory, name + "-thumbprint.txt"),
            certificate.Thumbprint);
    }

    private static void AddPublicCertificateToCurrentUserTrust(byte[] rawCertificate)
    {
        using X509Certificate2 publicCertificate =
            X509CertificateLoader.LoadCertificate(rawCertificate);

        using (var rootStore = new X509Store(StoreName.Root, StoreLocation.CurrentUser))
        {
            rootStore.Open(OpenFlags.ReadWrite);
            rootStore.Add(publicCertificate);
        }

        using (var publisherStore = new X509Store(StoreName.TrustedPublisher, StoreLocation.CurrentUser))
        {
            publisherStore.Open(OpenFlags.ReadWrite);
            publisherStore.Add(publicCertificate);
        }
    }

    private sealed record TestSigningCertificate(
        byte[] Pkcs12,
        byte[] RawCertificate,
        string Sha256Fingerprint,
        string Thumbprint);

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

        using var stableImage = new FileStream(
            fullPath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read);

        int trustStatus = VerifyAuthenticode(fullPath);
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
