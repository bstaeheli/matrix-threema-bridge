import type { BridgeSessionManager } from "./BridgeSessionManager.js";
import type { ReconnectSupervisor } from "./ReconnectSupervisor.js";

/**
 * Removes the login of a user. No reconnect may start a worker on a profile that is being deleted. If the login
 * stays, a reconnect that was pending goes on.
 */
export async function unpairLogin(
  matrixUserId: string,
  deps: {
    readonly sessionManager: Pick<BridgeSessionManager, "getStatus" | "unpairUser">;
    readonly reconnectSupervisor: Pick<ReconnectSupervisor, "cancel" | "notifyConnectionLost">;
  }
): Promise<boolean> {
  const { sessionManager, reconnectSupervisor } = deps;
  const login = await sessionManager.getStatus(matrixUserId);
  const wasPending = login !== undefined && reconnectSupervisor.cancel(login.loginId);
  try {
    return await sessionManager.unpairUser(matrixUserId);
  } catch (error) {
    const left = wasPending ? await sessionManager.getStatus(matrixUserId).catch(() => login) : undefined;
    if (left?.loginStatus === "paired" && left.sessionStatus !== "running") {
      reconnectSupervisor.notifyConnectionLost(left);
    }
    throw error;
  }
}
