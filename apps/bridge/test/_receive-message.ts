import { HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";

const PROFILE_DIR = "/tmp/threema-bridge-profile";
const KEY_STORAGE_PASSWORD = "bridge-test-2026";

async function main() {
  console.log("=== G8: INCOMING MESSAGE TEST ===");
  console.log(`Profile: ${PROFILE_DIR}`);
  console.log("Loading identity and waiting for incoming messages...\n");

  const host = new HeadlessThreemaBackendHost({ environment: "live" });

  try {
    const result = await host.loadExistingIdentity({
      profileDir: PROFILE_DIR,
      keyStoragePassword: KEY_STORAGE_PASSWORD,
      onIncomingMessage: (message) => {
        console.log("\n🎉 === INCOMING THREEMA MESSAGE ===");
        console.log(`  Sender ID:    ${message.senderIdentity ?? "(unknown)"}`);
        console.log(`  Sender Name:  ${message.senderName ?? "(unknown)"}`);
        console.log(`  Body:         ${message.body ?? "(no text)"}`);
        console.log(`  Conversation: ${message.conversationTag}`);
        console.log(`  Message ID:   ${message.messageId}`);
        console.log("=================================\n");
      }
    });

    console.log("\n✅ Identity loaded, backend running.");
    console.log("Waiting for messages... Send a text from the Threema app to this identity.");
    console.log("Press Ctrl+C to stop.\n");

    // Keep alive
    await new Promise(() => {});
  } catch (error: any) {
    console.error("\n❌ FAILED!");
    console.error("Error:", error?.message ?? error);
    if (error?.stack) {
      console.error("Stack:", error.stack);
    }
    process.exit(1);
  }
}

main();
