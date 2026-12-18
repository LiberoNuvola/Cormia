# PA-04 C# peer-image transport-only qualification

This is a deliberately separate test from `pa04-broker-package-verification`.

It builds and launches the existing synthetic C# Named Pipe client without signing it and without adding any certificate to a Windows certificate store. The harness verifies:

- the client connects and sends the expected frame;
- the server obtains the peer PID from the actual Named Pipe handle;
- a retained process handle resolves to that PID and reports the expected executable path;
- native `ProcessImageFileMapping=44` accepts the process image file object and a hard-link alias to that same object;
- a byte-identical copy backed by a different file object is rejected;
- the client receives an ACK and the retained process handle observes its exit.

The test is intentionally **transport/process-image only**. It does not call SignTool, WinVerifyTrust, Get-AuthenticodeSignature, certificate-store APIs or a custom trust provider. It does not qualify signer trust, package identity, version policy, process-to-authenticated-publisher binding, a real broker or Host Authority.

The numeric process information class is an undocumented NT interface. The probe resolves `NtQueryInformationProcess` dynamically and fails closed if the export, class semantics or expected results are unavailable. A pass on hosted Windows Server runners does not replace the target Windows 11 build 22631 compatibility probe.

A `CSHARP_PEER_IMAGE_TRANSPORT_ONLY_PASS` is not a PA-04 package-trust pass and must never be merged into the integrated Authenticode result. `ProductionEligible=false` remains unchanged.
