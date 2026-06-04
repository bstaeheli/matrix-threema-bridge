import { HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";

const PROFILE_DIR = "/tmp/threema-bridge-profile";
const KEY_STORAGE_PASSWORD = "bridge-test-2026";

async function main() {
  console.log("=== G5: RESTART PERSISTENCE TEST ===");
  console.log(`Profile: ${PROFILE_DIR}`);
  console.log("Loading existing paired identity...\n");

  const host = new HeadlessThreemaBackendHost({ environment: "live" });

  try {
    const result = await host.loadExistingIdentity({
      profileDir: PROFILE_DIR,
      keyStoragePassword: KEY_STORAGE_PASSWORD
    });

    console.log("\n✅ IDENTITY LOADED SUCCESSFULLY!");
    console.log("Result:", JSON.stringify(result, null, 2));
  } catch (error: unknown) {
    console.error("\n❌ LOAD FAILED!");
    console.error("Error:", error instanceof Error ? error.message : error);
    if (error instanceof Error && error.stack !== undefined) {
      console.error("Stack:", error.stack);
    }
    process.exit(1);
  }
}

void main();
