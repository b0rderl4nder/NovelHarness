import { startSelfHostedServer } from '../cloud/selfhost/server.mjs';
import { createAccounts } from './accounts.mjs';
import { desktopNetwork } from './network.mjs';
import { resolve, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';

const input = createInterface({ input: process.stdin });
let app,
  stopping = false;
async function stop() {
  if (!app || stopping) return;
  stopping = true;
  try {
    await app.close();
    process.exit(0);
  } catch {
    stopping = false;
    console.log('busy');
  }
}
const orphan = () => {
  stop();
  setInterval(stop, 10000);
};
input.once('close', orphan);
input.once('line', async (proof) => {
  if (!/^[a-f0-9]{64}$/.test(proof)) process.exit(2);
  const root = resolve('../store');
  mkdirSync(root, { recursive: true });
  const accounts = createAccounts(root, desktopNetwork(root), proof);
  try {
    app = await startSelfHostedServer({
      port: 3230,
      runtime: process.cwd(),
      dataDirectory: join(root, 'books'),
      accounts,
    });
    console.log('ready ' + app.origin);
    input.on('line', (line) => {
      if (line === 'stop') stop();
    });
  } catch (e) {
    console.error(e.code || 'startup');
    process.exit(1);
  }
});
