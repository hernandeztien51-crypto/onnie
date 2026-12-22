#!/usr/bin/env node
import { spawn } from 'node:child_process';
import http from 'node:http';

process.stdout.on('error', (x) => process.exit(x.code === 'EPIPE' ? 0 : 1)); // `onnie doctor | head` closes early

// Node's fetch ignores HTTPS_PROXY unless told otherwise, and Node 22 only listens at startup.
const e = process.env;
const proxied = e.HTTPS_PROXY || e.https_proxy || e.HTTP_PROXY || e.http_proxy;
if (proxied && !e.NODE_USE_ENV_PROXY) {
  const local = 'localhost,127.0.0.1,::1';
  e.NO_PROXY = [e.NO_PROXY ?? e.no_proxy, local].filter(Boolean).join(',');
  e.no_proxy = e.NO_PROXY;
  if (http.setGlobalProxyFromEnv) { http.setGlobalProxyFromEnv(); await start(); } else {
    const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...e, NODE_USE_ENV_PROXY: '1' } });
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { if (s !== 'SIGINT') child.kill(s); }); // the terminal already sends SIGINT to both
    child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
  }
} else await start();

async function start() {
  const { main } = await import('../src/cli.js');
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
  setTimeout(() => process.exit(code), 500).unref();
}
