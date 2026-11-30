// Release notes for one version: its CHANGELOG.md section plus how to install or upgrade.
// Usage: node .github/release-notes.mjs 0.3.3 > notes.md   (used by the publish workflow)
import { readFileSync } from 'node:fs';

const version = (process.argv[2] ?? '').replace(/^v/, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node .github/release-notes.mjs <version>');
  process.exit(1);
}
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf-8');
const start = changelog.search(new RegExp(`^## ${version.replace(/\./g, '\\.')}\\b.*$`, 'm'));
if (start < 0) {
  console.error(`CHANGELOG.md has no "## ${version}" section`);
  process.exit(1);
}
const rest = changelog.slice(start).split('\n').slice(1).join('\n');
const end = rest.search(/^## /m);
const section = (end < 0 ? rest : rest.slice(0, end)).trim();

console.log(`${section}

## Install or upgrade

**CLI**
\`\`\`sh
npm install -g @marcdomain/teriac@${version}
teriac --help
\`\`\`

**teriac server** (Helm)
\`\`\`sh
helm upgrade --install teriac oci://ghcr.io/marcdomain/charts/teriac-server --version ${version} -n teriac -f values.yaml
\`\`\`

**teriac server** (Docker): \`ghcr.io/marcdomain/teriac-server:${version}\` (signed, amd64 and arm64)

Then comment \`teriac help\` on a pull request for the commands. Setup and settings: [CLI](https://github.com/marcdomain/teriac#readme) · [server](https://github.com/marcdomain/teriac/blob/main/packages/server/README.md) · [Helm chart](https://github.com/marcdomain/teriac/blob/main/charts/teriac-server/README.md) · [full changelog](https://github.com/marcdomain/teriac/blob/main/CHANGELOG.md)`);
