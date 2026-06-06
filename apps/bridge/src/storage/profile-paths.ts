import path from "node:path";

export interface ProfileResolver {
  resolve(loginId: string): string;
}

// Production login IDs are sha256/base64url (`createLoginId`), i.e. drawn from `[A-Za-z0-9_-]`.
// Restricting the resolver to that charset means a login id can never contain a path separator
// or a `.` segment, so it cannot traverse out of the profile root (SEC-06).
const LOGIN_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Resolves a per-login profile directory under `profileRoot`.
 *
 * Defends against path traversal (SEC-06) in two layers: the login id must match
 * {@link LOGIN_ID_PATTERN}, and the resolved path is re-checked to be strictly contained in
 * `profileRoot`. The containment check is belt-and-suspenders — it preserves the guarantee even
 * if the charset rule is ever loosened — and both throw rather than silently returning an
 * escaping path.
 */
export function createProfileResolver(profileRoot: string): ProfileResolver {
  const resolvedRoot = path.resolve(profileRoot);
  return {
    resolve(loginId: string): string {
      if (!LOGIN_ID_PATTERN.test(loginId)) {
        throw new Error(`Invalid login id for profile path resolution: ${JSON.stringify(loginId)}`);
      }
      const resolved = path.resolve(resolvedRoot, loginId);
      const relative = path.relative(resolvedRoot, resolved);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`Resolved profile path escapes the profile root: ${JSON.stringify(loginId)}`);
      }
      return resolved;
    }
  };
}
