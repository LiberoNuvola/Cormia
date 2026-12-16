# Host Authority Read-only Inventory — source-map synchronization

**Date:** 2026-12-16  
**Branch:** `work/reconcile-exp-generalization-20261212`

## Scope

Publish the missing Host Authority metadata-only preflight and Windows read-only inventory bundle as one coherent unit. The collector has a fixed, bounded source-artifact allowlist and uses existing Windows process-principal and installation-scope providers. The bundled PowerShell probe is the collector's existing read-only service-observation dependency.

## Revocation source-map correction

The existing role `host.revocation.anti-rollback-anchor` remains one of the unchanged 43 required Host Authority roles. Its source map now names all four relevant artifacts:

- `runtime/reference-worker/local-revocation-anchor-model.mjs`
- `runtime/reference-worker/windows-tpm-nv-anchor-record-codec.mjs`
- `runtime/host/persistent-local-revocation-store.mjs`
- `runtime/host/windows-tpm-nv-dual-index-anchor-controller.mjs`

The persistent store and dual-index controller already exist in this branch; this change adds them to the read-only collector's source inventory. It does not create a second journal, second anchor, or new provider role.

## Published bundle

- Metadata-only Host Authority provider preflight and tests.
- Windows process-principal provider and tests.
- Windows installation-scope provider and tests.
- Windows read-only inventory collector and tests.
- Read-only inventory CLI entrypoint.
- Existing Windows service identity / named-pipe API discovery script required by the collector.
- Dedicated Windows CI workflow for syntax and regression tests.

## Verification

The local Windows candidate worktree executed before publication:

- Node syntax checks for preflight, both providers, collector and CLI.
- Node test suites: **43 passed, 0 failed, 0 skipped**.
- The new revocation mapping regression confirms that all four source paths can be observed while the provider snapshot remains `availability=unavailable`, `productionEligible=false`, `hostOwned=false`, `identityVerified=false`, and `evidenceStatus=none`.
- The collector's tests confirm that observations are read-only and do not mutate the supplied source tree.

The dedicated GitHub Actions workflow ran on `windows-latest`:

- [Run #1](https://github.com/LiberoNuvola/Cormia/actions/runs/49884100304) failed in the Windows tests because the runner exposes its temporary/workspace directories through redirected or junction-backed paths. The tests passed the nominal temp path to code that correctly rejects non-canonical roots.
- The production canonical-path and reparse-point checks were not weakened. The two test helpers now pass the canonical path returned by `realpath`; the negative test continues to pass a junction alias and confirms it is rejected.
- [Run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/49884419487) completed with **SUCCESS**: Windows checkout, Node setup, syntax checks, and **43 tests passed / 0 failed / 0 skipped**.

## Explicit non-claims

This bundle is an inventory and metadata-only preflight, not Host Authority activation. It does not register or start Windows services, provision TPM NV indices, create keys or pins, create projects or mandates, open task sessions, acquire leases, or import the protected provider composition. Source presence is not provider availability, host ownership, independently verified evidence, or production eligibility.

The evaluator must remain fail-closed. The complete 43-role provider graph remains blocked until each role is independently implemented, host-bound, identity-verified and supported by qualifying evidence. `productionEligible=false` remains the status for the revocation anchor candidate.
