import { HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";

const PROFILE_DIR = process.env.PROFILE_DIR || "/tmp/threema-bridge-profiles/testuser-login";

// Monkey-patch WebSocket to log connection attempts
const OriginalWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class PatchedWebSocket extends OriginalWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const urlStr = url instanceof URL ? url.toString() : url;
    console.log(`[WS] Opening: ${urlStr.slice(0, 120)}...`);
    super(url, protocols);
    this.addEventListener("open", () => console.log(`[WS] ✅ Connected: ${urlStr.slice(0, 80)}`));
    this.addEventListener("error", () => console.log(`[WS] ❌ Error: ${urlStr.slice(0, 80)}`));
    this.addEventListener("close", (e: any) =>
      console.log(`[WS] Closed: code=${e.code} reason=${e.reason} url=${urlStr.slice(0, 80)}`)
    );
  }
} as any;

async function main() {
  const host = new HeadlessThreemaBackendHost({ environment: "live" });
  console.log("=== LIVE THREEMA PAIRING ===");
  console.log(`Profile: ${PROFILE_DIR}`);
  console.log("Scan the QR code with: Threema → ⋮ → Anderes Gerät verknüpfen");
  console.log("");

  try {
    const result = await host.startPairing({
      profileDir: PROFILE_DIR,
      keyStoragePassword: "bridge-test-2026",
      onPairingState: (state) => {
        if (state.state === "waiting-for-handshake") {
          console.log("=== QR CODE ===");
          console.log(state.qrCode.terminal);
          console.log("Waiting for phone to scan...\n");
        } else if (state.state === "nominated") {
          console.log("=== EMOJI VERIFICATION ===");
          const emojis = state.emojis.map((e: any) => e.emoji);
          console.log(`  Verify: ${emojis.slice(0, 3).join("  ")}`);
          console.log("\nConfirm this matches what your phone shows.\n");
        } else {
          console.log(`[state] ${state.state}`, JSON.stringify(state, null, 2).slice(0, 200));
        }
      }
    });

    console.log("\n✅ PAIRING SUCCESSFUL!");
    console.log(
      "Result:",
      JSON.stringify(result, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)
    );
  } catch (error: any) {
    console.error("\n❌ PAIRING FAILED!");
    console.error("Error:", error?.message ?? error);
    if (error?.stack) {
      console.error("Stack:", error.stack);
    }
    process.exit(1);
  }
}

void main();
