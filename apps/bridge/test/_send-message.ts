import { HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";

const PROFILE_DIR = "/tmp/threema-bridge-profile";
const KEY_STORAGE_PASSWORD = "bridge-test-2026";
const RECIPIENT_IDENTITY = process.argv[2] || "OWNER001";
const MESSAGE_TEXT = process.argv[3] || `Hello from Matrix-Bridge! [${new Date().toISOString()}]`;

async function main() {
  console.log("=== G9: SEND TEXT MESSAGE TEST ===");
  console.log(`Profile:   ${PROFILE_DIR}`);
  console.log(`Recipient: ${RECIPIENT_IDENTITY}`);
  console.log(`Message:   ${MESSAGE_TEXT}`);
  console.log("\nLoading identity...\n");

  const host = new HeadlessThreemaBackendHost({ environment: "live" });

  const identity = await host.loadExistingIdentity({
    profileDir: PROFILE_DIR,
    keyStoragePassword: KEY_STORAGE_PASSWORD,
    onIncomingMessage: (msg) => {
      console.log(`[incoming] ${msg.senderIdentity}: ${msg.body}`);
    }
  });

  if (!identity.sendTextMessage) {
    console.error("❌ sendTextMessage not available!");
    process.exit(1);
  }

  // Wait a moment for connection to be established
  console.log("Waiting for connection to stabilize...");
  await new Promise((resolve) => setTimeout(resolve, 5000));

  console.log("\nSending message...");
  try {
    const result = await identity.sendTextMessage(RECIPIENT_IDENTITY, MESSAGE_TEXT);
    console.log(`\n✅ MESSAGE SENT!`);
    console.log(`  Message ID: ${result.messageId}`);
    console.log("\nCheck your Threema app for the message!");
  } catch (error: any) {
    console.error("\n❌ SEND FAILED!");
    console.error("Error:", error?.message ?? error);
    if (error?.stack) {
      console.error("Stack:", error.stack);
    }
    process.exit(1);
  }

  // Keep alive a bit for delivery receipt
  await new Promise((resolve) => setTimeout(resolve, 3000));
  process.exit(0);
}

void main();
