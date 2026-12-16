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

            var dataAuth = new AuthValue(RandomNumberGenerator.GetBytes(32));
            var dataHandle = TpmHandle.NV(NvDataIndex);
            tpm.NvDefineSpace(TpmRh.Owner, dataAuth,
                new NvPublic(dataHandle, TpmAlgId.Sha256,
                    NvAttr.Authread | NvAttr.Authwrite, Array.Empty<byte>(), 136));

            byte[] dataName;
            _ = tpm.NvReadPublic(dataHandle, out dataName);
            dataHandle.SetName(dataName);
            dataHandle.SetAuth(dataAuth);

            var payload = Enumerable.Range(0, 136).Select(i => (byte)(i ^ 0xA5)).ToArray();
            tpm.NvWrite(dataHandle, dataHandle, payload, 0);
            var readBack = tpm.NvRead(dataHandle, dataHandle, 136, 0);
            if (!CryptographicOperations.FixedTimeEquals(payload, readBack))
                throw new InvalidOperationException("NV_Read did not return the exact 136-byte payload.");

            var counterAuth = new AuthValue(RandomNumberGenerator.GetBytes(32));
            var counterHandle = TpmHandle.NV(NvCounterIndex);
            tpm.NvDefineSpace(TpmRh.Owner, counterAuth,
                new NvPublic(counterHandle, TpmAlgId.Sha256,
                    NvAttr.Counter | NvAttr.Authread | NvAttr.Authwrite, Array.Empty<byte>(), 8));

            byte[] counterName;
            _ = tpm.NvReadPublic(counterHandle, out counterName);
            counterHandle.SetName(counterName);
            counterHandle.SetAuth(counterAuth);

            tpm.NvIncrement(counterHandle, counterHandle);
            var firstCounter = ReadCounter(tpm, counterHandle);
            tpm.NvIncrement(counterHandle, counterHandle);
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
            return 1;
        }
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
