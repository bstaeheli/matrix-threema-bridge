import path from "node:path";

export interface ProfileResolver {
  resolve(loginId: string): string;
}

export function createProfileResolver(profileRoot: string): ProfileResolver {
  return {
    resolve(loginId: string): string {
      return path.resolve(profileRoot, loginId);
    }
  };
}
