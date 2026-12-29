// Container image build step: checks the vendored backend once and writes one runtime artifact per
// Threema environment next to it. An image that sets BRIDGE_PREBUILT_RUNTIME=1 only reads them.
import { pathToFileURL } from "node:url";
import { HeadlessThreemaBackendHost, prebuildImageRuntimeArtifact } from "./threema/HeadlessThreemaBackendHost.js";

for (const environment of ["live", "sandbox"] as const) {
  const report = await new HeadlessThreemaBackendHost({ environment }).preflight({
    profileDir: "/data/profiles/build"
  });
  if (!report.ready) {
    const { missingFiles, missingPatterns, blockers, factoryExecutable } = report;
    throw new Error(
      `Headless backend is not ready (${environment}): ` +
        JSON.stringify({ missingFiles, missingPatterns, blockers, diagnostics: factoryExecutable.diagnostics }, null, 2)
    );
  }
  const artifactPath = await prebuildImageRuntimeArtifact(environment);
  // Proves that every external module of the artifact resolves from its final location.
  await import(pathToFileURL(artifactPath).href);
  console.log(`Prebuilt ${artifactPath}`);
}
