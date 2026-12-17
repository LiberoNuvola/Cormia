# PA-04 ProcessImageFileMapping host compatibility probe

**Status:** read-only, local qualification utility; not a production provider or broker.

## Why this exists

The broker candidate now uses the Windows NT process information class ProcessImageFileMapping (44) to compare the open image-file handle with the file object used to create the process. This API is not a public Win32 compatibility contract. Hosted CI has passed on Windows Server 2025, but the target host is Windows 11 build 22631 and must be checked directly.

## Run on the target PC

A GitHub Actions artifact named **Cormia-PA04-Windows-Host-Probe-windows-2025** is uploaded by each successful host-probe workflow run. Download that artifact from the latest run and extract it once to a normal user folder. The ZIP contains the three files directly; there is no second nested ZIP.

1. Open the extracted folder in File Explorer.
2. Double-click **Run-PA04-ProcessImageMappingHostProbe.cmd**.
3. Click **Esegui verifica** in the window.
4. Use **Copia rapporto** to copy the OS build and test results for the project record.

No terminal interaction or .NET SDK installation is required. The launcher starts Windows PowerShell hidden and opens a small Windows Forms window. The ZIP is source-only and expires with the GitHub Actions artifact retention period (7 days).

## What it checks

- OS version/build and process architecture.
- Dynamic presence of NtQueryInformationProcess.
- Positive ProcessImageFileMapping=44 result for the current executable process and its own file handle.
- Byte-identical copy: distinct FILE_ID_INFO and expected mismatch status (STATUS_UNSUCCESSFUL).

A PASS means only that the native class behaved as expected on that Windows build. A BLOCKED result means the unpackaged Win32 candidate must not rely on class 44 on that host until reviewed.

## What it does not do

- Does not install or activate a service, broker, driver or scheduled task.
- Does not modify Registry, DACL/ACL, certificate stores, keys, pins, TPM, policies or environment variables.
- Does not create persistent files; a temporary byte-identical copy is deleted at exit. The local probe deliberately does not create a hard link to a protected Windows system executable. Hard-link alias semantics are covered separately by hosted CI run #49993351887.
- Does not connect to Host Authority, enroll an operator, create consent or modify Runtime IPC.
- Does not qualify publisher identity, revocation checking, timestamp/trusted-time, signer rotation, updater/release manifest or production installation ACL.

The probe uses the current PowerShell executable as a process fixture. It does not prove that a Cormia broker package is trusted.
