import { collectWindowsHostAuthorityReadOnlyInventoryV01 } from "../runtime/authority/windows/windows-host-authority-readonly-inventory-v0.1.mjs";

try {
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01();
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (error) {
  process.stderr.write("Host Authority read-only inventory blocked: " +
    (typeof error?.code === "string" ? error.code : "INVENTORY_FAILED") + "\n");
  process.exitCode = 1;
}
