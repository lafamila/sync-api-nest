import { CliProfileService } from './cli-profile.service';

async function checkPublicAssets() {
  const profiles = new CliProfileService();
  for (const version of ['v1', 'v2']) {
    try {
      // Each manifest read checks all four files in that version's directory.
      await profiles.artifact('manifest.json', version);
    } catch {
      console.error(`Cannot serve the packaged public CLI profile bundle: ${version}`);
      process.exitCode = 1;
    }
  }
}

void checkPublicAssets();
