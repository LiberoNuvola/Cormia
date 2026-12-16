using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text.Json;
using Tpm2Lib;

internal static class Program
{
    private const uint PasswordSessionHandle = 0x40000009;
    private const uint HmacSessionHandlePrefix = 0x02000000;
    private const uint HandleTypeMask = 0xFF000000;
    private const ushort SessionsTag = 0x8002;
    // TpmHandle.NV accepts only the 24-bit index offset; it adds TPM_HT_NV_INDEX.
    private const uint NvDataIndex = 0x00C0FF01;
    private const uint NvCounterIndex = 0x00C0FF02;

    private static int Main()
    {
        var cmacVectorCount = VerifyAesCmacKnownAnswerVectors();
        var device = new ObservingTcpTpmDevice("127.0.0.1", 2321) { NeedsHMAC = true };
        try
        {
            device.Connect();
            using var tpm = new Tpm2(device);
            // Fix the implicit authorization-session hash so the simulator evidence
            // matches the NV Name algorithm and is reproducible across TPM builds.
            tpm.AutoAuthHashAlg = TpmAlgId.Sha256;
            device.PowerCycle();
            tpm.Startup(Su.Clear);

            var dataAuth = AuthValue.FromRandom(32);
            var dataHandle = TpmHandle.NV(NvDataIndex);
            tpm.NvDefineSpace(TpmRh.Owner, dataAuth,
                new NvPublic(dataHandle, TpmAlgId.Sha256,
                    NvAttr.Authread | NvAttr.Authwrite, Array.Empty<byte>(), 136));

            dataHandle.SetAuth(dataAuth);

            var payload = Enumerable.Range(0, 136).Select(i => (byte)(i ^ 0xA5)).ToArray();
            tpm.NvWrite(dataHandle, dataHandle, payload, 0);
            RefreshNvIndex(tpm, dataHandle, dataAuth, "data after NV_Write");
            var readBack = tpm.NvRead(dataHandle, dataHandle, 136, 0);
            if (!CryptographicOperations.FixedTimeEquals(payload, readBack))
                throw new InvalidOperationException("NV_Read did not return the exact 136-byte payload.");

            var counterAuth = AuthValue.FromRandom(32);
            var counterHandle = TpmHandle.NV(NvCounterIndex);
            tpm.NvDefineSpace(TpmRh.Owner, counterAuth,
                new NvPublic(counterHandle, TpmAlgId.Sha256,
                    NvAttr.Counter | NvAttr.Authread | NvAttr.Authwrite, Array.Empty<byte>(), 8));

            counterHandle.SetAuth(counterAuth);

            tpm.NvIncrement(counterHandle, counterHandle);
            RefreshNvIndex(tpm, counterHandle, counterAuth, "counter after first NV_Increment");
            var firstCounter = ReadCounter(tpm, counterHandle);
            tpm.NvIncrement(counterHandle, counterHandle);
            RefreshNvIndex(tpm, counterHandle, counterAuth, "counter after second NV_Increment");
            var secondCounter = ReadCounter(tpm, counterHandle);
            if (firstCounter != 1 || secondCounter != 2)
                throw new InvalidOperationException($"Unexpected counter transition {firstCounter} -> {secondCounter}.");

            device.TamperNextNvReadResponseHmac = true;
            bool tamperedResponseRejected = false;
            try
            {
                _ = tpm.NvRead(dataHandle, dataHandle, 136, 0);
            }
            catch (Exception ex)
            {
                tamperedResponseRejected =
                    device.TamperedResponseCount == 1 &&
                    ex.Message.Contains("Bad response HMAC", StringComparison.Ordinal);
            }

            if (!tamperedResponseRejected)
                throw new InvalidOperationException("TSS.Net accepted a response with a corrupted HMAC.");

            var summary = new
            {
                qualificationMode = "disposable-software-tpm-hmac-conformance",
                hardwareTpmAccess = false,
                tbsContextOpened = false,
                nvIndexesProvisionedOnHardware = false,
                needsHmacExplicitlyEnabled = device.NeedsHMAC,
                nvWriteHmacSessionCount = device.NvWriteHmacSessionCount,
                nvReadHmacSessionCount = device.NvReadHmacSessionCount,
                nvIncrementHmacSessionCount = device.NvIncrementHmacSessionCount,
                passwordSessionsUsedForNvOperations = device.PasswordSessionCount,
                flushContextCommandCount = device.FlushContextCommandCount,
                dataPayloadBytes = readBack.Length,
                aesCmacKnownAnswerVectorCount = cmacVectorCount,
                dataAuthValueBytes = dataAuth.AuthVal.Length,
                counterAuthValueBytes = counterAuth.AuthVal.Length,
                counterTransition = new[] { firstCounter, secondCounter },
                tamperedResponseCount = device.TamperedResponseCount,
                tamperedResponseHmacRejected = tamperedResponseRejected
            };

            if (summary.nvWriteHmacSessionCount < 1 ||
                summary.nvReadHmacSessionCount < 3 ||
                summary.nvIncrementHmacSessionCount < 2 ||
                summary.passwordSessionsUsedForNvOperations != 0 ||
                summary.flushContextCommandCount < 5 ||
                !summary.tamperedResponseHmacRejected)
                throw new InvalidOperationException("One or more HMAC conformance acceptance checks failed.");

            var evidenceDirectory = Environment.GetEnvironmentVariable("CORMIA_QUALIFICATION_OUTPUT_DIR");
            if (string.IsNullOrWhiteSpace(evidenceDirectory))
                evidenceDirectory = Path.Combine(Environment.CurrentDirectory, "qualification-output");
            Directory.CreateDirectory(evidenceDirectory);
            File.WriteAllText(
                Path.Combine(evidenceDirectory, "tss-hmac-simulator.json"),
                JsonSerializer.Serialize(summary, new JsonSerializerOptions { WriteIndented = true }) + Environment.NewLine);
            Console.WriteLine(JsonSerializer.Serialize(summary, new JsonSerializerOptions { WriteIndented = true }));
            Console.WriteLine("PASS: NV_Read/NV_Write/NV_Increment used HMAC; no password sessions; corrupted response HMAC rejected.");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"FAIL: {ex.GetType().Name}: {ex.Message}");
            Console.Error.WriteLine(
                $"DIAGNOSTIC: NV_Write HMAC={device.NvWriteHmacSessionCount}; " +
                $"NV_Read HMAC={device.NvReadHmacSessionCount}; " +
                $"NV_Increment HMAC={device.NvIncrementHmacSessionCount}; " +
                $"password sessions={device.PasswordSessionCount}; " +
                $"FlushContext={device.FlushContextCommandCount}; " +
                $"tampered responses={device.TamperedResponseCount}.");
            return 1;
        }
    }

    private static int VerifyAesCmacKnownAnswerVectors()
    {
        var key = Convert.FromHexString("2b7e151628aed2a6abf7158809cf4f3c");
        var vectors = new[]
        {
            (MessageHex: "", ExpectedMacHex: "bb1d6929e95937287fa37d129b756746"),
            (MessageHex: "6bc1bee22e409f96e93d7e117393172a",
             ExpectedMacHex: "070a16b46b4d4144f79bdd9dd04a287c"),
            (MessageHex: "6bc1bee22e409f96e93d7e117393172a" +
                         "ae2d8a571e03ac9c9eb76fac45af8e51" +
                         "30c81c46a35ce411",
             ExpectedMacHex: "dfa66747de9ae63030ca32611497c827"),
            (MessageHex: "6bc1bee22e409f96e93d7e117393172a" +
                         "ae2d8a571e03ac9c9eb76fac45af8e51" +
                         "30c81c46a35ce411e5fbc1191a0a52ef" +
                         "f69f2445df4f9b17ad2b417be66c3710",
             ExpectedMacHex: "51f0bebf7e3b9d92fc49741779363cfe")
        };

        foreach (var vector in vectors)
        {
            var message = Convert.FromHexString(vector.MessageHex);
            var expected = Convert.FromHexString(vector.ExpectedMacHex);
            var actual = CryptoLib.Mac(TpmAlgId.Aes, TpmAlgId.Cmac, key, message);
            if (!CryptographicOperations.FixedTimeEquals(expected, actual))
                throw new InvalidOperationException(
                    $"AES-CMAC NIST known-answer vector failed for a {message.Length}-byte message.");
        }

        return vectors.Length;
    }

    private static void RefreshNvIndex(Tpm2 tpm, TpmHandle handle, AuthValue auth, string label)
    {
        var publicArea = tpm.NvReadPublic(handle, out var name);
        if (!publicArea.attributes.HasFlag(NvAttr.Written))
            throw new InvalidOperationException($"{label}: NV index is not marked Written.");

        handle.SetName(name);
        handle.SetAuth(auth);

        var attachedAuth = handle.Auth;
        if (attachedAuth is null ||
            !CryptographicOperations.FixedTimeEquals(attachedAuth, auth.AuthVal))
            throw new InvalidOperationException($"{label}: TSS.Net handle lost its associated authorization value.");
    }

    private static ulong ReadCounter(Tpm2 tpm, TpmHandle handle) =>
        Marshaller.FromTpmRepresentation<ulong>(tpm.NvRead(handle, handle, 8, 0));

    private sealed class ObservingTcpTpmDevice : Tpm2Device
    {
        private readonly TcpTpmDevice _inner;

        public ObservingTcpTpmDevice(string host, int port)
        {
            _inner = new TcpTpmDevice(host, port) { NeedsHMAC = true };
        }

        public bool TamperNextNvReadResponseHmac { get; set; }
        public int TamperedResponseCount { get; private set; }
        public int NvReadHmacSessionCount { get; private set; }
        public int NvWriteHmacSessionCount { get; private set; }
        public int NvIncrementHmacSessionCount { get; private set; }
        public int PasswordSessionCount { get; private set; }
        public int FlushContextCommandCount { get; private set; }

        public override void Connect() => _inner.Connect();
        public override void Close() => _inner.Close();
        public override void PowerCycle() => _inner.PowerCycle();
        public override bool PowerCtlAvailable() => _inner.PowerCtlAvailable();
        public override bool LocalityCtlAvailable() => _inner.LocalityCtlAvailable();
        public override bool NvCtlAvailable() => _inner.NvCtlAvailable();

        public override void DispatchCommand(CommandModifier active, byte[] command, out byte[] response)
        {
            var commandCode = BinaryPrimitives.ReadUInt32BigEndian(command.AsSpan(6, 4));
            if (commandCode == (uint)TpmCc.NvRead ||
                commandCode == (uint)TpmCc.NvWrite ||
                commandCode == (uint)TpmCc.NvIncrement)
            {
                var sessionHandle = GetFirstAuthorizationSessionHandle(command);
                if (sessionHandle == PasswordSessionHandle) PasswordSessionCount++;
                if ((sessionHandle & HandleTypeMask) != HmacSessionHandlePrefix)
                    throw new InvalidOperationException($"NV command 0x{commandCode:X8} did not use an HMAC session.");

                if (commandCode == (uint)TpmCc.NvRead) NvReadHmacSessionCount++;
                if (commandCode == (uint)TpmCc.NvWrite) NvWriteHmacSessionCount++;
                if (commandCode == (uint)TpmCc.NvIncrement) NvIncrementHmacSessionCount++;
            }

            if (commandCode == (uint)TpmCc.FlushContext) FlushContextCommandCount++;
            _inner.DispatchCommand(active, command, out response);

            if (TamperNextNvReadResponseHmac && commandCode == (uint)TpmCc.NvRead)
            {
                if (response.Length < 16 ||
                    BinaryPrimitives.ReadUInt16BigEndian(response.AsSpan(0, 2)) != SessionsTag)
                    throw new InvalidOperationException("Expected a TPM session response before HMAC tampering.");

                response = (byte[])response.Clone();
                response[^1] ^= 0x01;
                TamperedResponseCount++;
                TamperNextNvReadResponseHmac = false;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _inner.Close();
                _inner.Dispose();
            }
            base.Dispose(disposing);
        }

        private static uint GetFirstAuthorizationSessionHandle(byte[] command)
        {
            if (command.Length < 26 ||
                BinaryPrimitives.ReadUInt16BigEndian(command.AsSpan(0, 2)) != SessionsTag)
                throw new InvalidOperationException("Expected a command with an authorization-session area.");

            const int authorizationSizeOffset = 18;
            var authorizationSize = BinaryPrimitives.ReadUInt32BigEndian(
                command.AsSpan(authorizationSizeOffset, 4));
            if (authorizationSize < 9 || command.Length < authorizationSizeOffset + 8)
                throw new InvalidOperationException("Malformed TPM authorization-session area.");

            return BinaryPrimitives.ReadUInt32BigEndian(command.AsSpan(authorizationSizeOffset + 4, 4));
        }
    }
}
