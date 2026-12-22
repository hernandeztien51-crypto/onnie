// Entry point inside the Android app. Prints the window's address for the app to open.
import { existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const home = os.homedir(), ca = path.join(home, '.ca.pem'), git = path.join(home, '.gitconfig');
writeFileSync(ca, `${tls.rootCertificates.join('\n')}\n`); // git here has no certificate store of its own
process.env.GIT_SSL_CAINFO = ca;
if (!existsSync(git)) writeFileSync(git, '[user]\n\tname = Onnie\n\temail = onnie@localhost\n[init]\n\tdefaultBranch = main\n');
const { serve } = await import('../src/serve.js');
// A fixed port keeps the window's saved choices; any free one will do if it is taken.
const at = (port) => serve({ port, home: path.join(home, 'projects') }), s = await at(8787).catch(() => at(0));
console.log(`ONNIE_URL ${s.url}`);
