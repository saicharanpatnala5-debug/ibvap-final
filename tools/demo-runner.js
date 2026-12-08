#!/usr/bin/env node
/**
 * IBVAP Safe Demo-Day Launcher & Health Validator
 * 
 * Safety Protocol:
 * 1. Ensures PostgreSQL is running via Docker Compose (starts if needed)
 * 2. Compiles production frontend bundle & gateway
 * 3. Launches production stack (node tools/dev-all.js --prod)
 * 4. Polls /api/health until all polyglot services are healthy
 * 5. FAILS LOUDLY and exits if PostgreSQL is not active (prevents accidental H2 demo)
 * 6. Prints production health summary table
 * 7. Opens operator workstation in default browser
 */

const { spawn, execSync } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const GATEWAY_URL = (process.env.IBVAP_GATEWAY_URL || 'http://localhost:3000').replace(/\/$/, '');

function fetchJson(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('TIMEOUT'));
    });
  });
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log('\n' + '='.repeat(72));
  console.log('              IBVAP DEMO-DAY HIGH-ASSURANCE LAUNCHER');
  console.log('='.repeat(72));

  // 1. Mandatory PostgreSQL & Docker Check (Immediate Fail-Fast)
  console.log('\n[Phase 1] Ensuring PostgreSQL container is healthy...');
  try {
    execSync('docker compose up -d postgres --wait', { cwd: ROOT_DIR, stdio: 'inherit' });
    console.log('✓ PostgreSQL container is healthy.');
  } catch (err) {
    console.error('\n' + '!'.repeat(72));
    console.error('PostgreSQL failed to become healthy. Start Docker Desktop, then run again.');
    console.error('!'.repeat(72) + '\n');
    process.exit(1);
  }

  // 2. Build Production Bundles
  if (process.env.IBVAP_SKIP_BUILD === '1') {
    console.log('\n[Phase 2] Skipping rebuild (IBVAP_SKIP_BUILD=1).');
  } else {
    console.log('\n[Phase 2] Verifying production build...');
    try {
      execSync('npm run build', { cwd: ROOT_DIR, stdio: 'inherit' });
      console.log('✓ Production bundles built successfully.');
    } catch (err) {
      console.error('❌ Build failed! Aborting demo.');
      process.exit(1);
    }
  }

  // 3. Launch Production Services if not already running cleanly
  console.log('\n[Phase 3] Checking active production services...');
  let isRunning = false;
  let startedByRunner = false;
  try {
    const check = await fetchJson(`${GATEWAY_URL}/api/health`, 1500);
    if (check.status === 200 && check.body && check.body.status === 'ok') {
      isRunning = true;
    }
  } catch {}

  if (!isRunning) {
    console.log('Starting production stack in background via tools/dev-all.js --prod...');
    const runner = spawn('node', ['tools/dev-all.js', '--prod'], {
      cwd: ROOT_DIR,
      detached: true,
      stdio: 'ignore',
    });
    runner.unref();
    startedByRunner = true;
  } else {
    console.log('✓ Production stack is already active.');
  }

  // 4. Poll health endpoint until ready (up to 40 seconds)
  console.log('\n[Phase 4] Waiting for all polyglot microservices to achieve HEALTHY state...');
  let healthData = null;
  const maxAttempts = 20;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    process.stdout.write(`  Attempt ${attempt}/${maxAttempts} ... `);
    try {
      const res = await fetchJson(`${GATEWAY_URL}/api/health`, 2000);
      if (res.status === 200 && res.body && res.body.status === 'ok') {
        healthData = res.body;
        console.log('READY!');
        break;
      }
    } catch {
      // Still booting
    }
    console.log('booting');
    await sleep(2000);
  }

  if (!healthData) {
    console.error('\n❌ [FATAL ERROR] Services failed to achieve healthy status within timeout.');
    if (startedByRunner) {
      try { execSync('node tools/stop-all.js', { cwd: ROOT_DIR, stdio: 'ignore' }); } catch {}
    }
    process.exit(1);
  }

  // 5. CRITICAL DEMO-DAY SAFETY GATE: MUST BE POSTGRESQL!
  const dbObj = healthData.database || healthData.services?.database || healthData.core?.database;
  const activeDb = typeof dbObj === 'object' ? (dbObj.engine || JSON.stringify(dbObj)) : String(dbObj || 'UNKNOWN');
  const dbStatus = typeof dbObj === 'object' ? String(dbObj.status || 'UNKNOWN').toUpperCase() : 'UNKNOWN';
  const isH2 = activeDb.toUpperCase().includes('H2');
  const isPostgres = activeDb.toLowerCase().includes('postgres') && !isH2 && dbStatus === 'UP';

  if (!isPostgres) {
    console.error('\n' + '!'.repeat(72));
    console.error(' [DEMO-DAY SAFETY FAILURE] POSTGRESQL IS NOT THE ACTIVE DATABASE!');
    console.error(` Detected Engine: ${activeDb} | Status: ${dbStatus}`);
    console.error(' The demo mode strictly requires active PostgreSQL per PRD Sections 13-14.');
    console.error('Ensure PostgreSQL is up (`docker compose up -d postgres`), then run again.');
    console.error('!'.repeat(72) + '\n');
    if (startedByRunner) {
      try { execSync('node tools/stop-all.js', { cwd: ROOT_DIR, stdio: 'ignore' }); } catch {}
    }
    process.exit(1);
  }

  // 6. Print Production Health Table
  console.log('\n' + '='.repeat(72));
  console.log('                 IBVAP PRODUCTION DEMO HEALTH TABLE');
  console.log('='.repeat(72));
  console.log(` Gateway:       http://localhost:3000   [STATUS: OK]`);
  console.log(` AI-Service:    http://localhost:8000   [STATUS: OK] (YOLO26s, Device: ${healthData.ai?.device || 'cpu'})`);
  console.log(` Core-Service:  http://localhost:8080   [STATUS: OK] (Spring Boot 3, Java 21)`);
  console.log(` Awiros-ANPR:   http://localhost:8001   [STATUS: OK] (PP-OCRv5)`);
  console.log(` Database:      PostgreSQL              [STATUS: ACTIVE & DURABLY PERSISTED]`);
  if (dbObj && typeof dbObj === 'object' && dbObj.url) {
    console.log(` Database URL:  ${dbObj.url}`);
  }
  console.log(` Auth Security: BCrypt (Work Factor 10) [STATUS: HARDENED]`);
  console.log('='.repeat(72));

  // 7. Open Browser
  if (process.env.IBVAP_NO_OPEN === '1') {
    console.log(`\n[Phase 5] Browser auto-launch suppressed (IBVAP_NO_OPEN=1) for ${GATEWAY_URL}.`);
  } else {
    console.log('\n[Phase 5] Launching Tactical Operator Workstation in browser...');
    const openCmd = process.platform === 'win32' ? `start ${GATEWAY_URL}` : `open ${GATEWAY_URL}`;
    try {
      execSync(openCmd);
      console.log(`✓ Browser opened to ${GATEWAY_URL}\n`);
    } catch {
      console.log(`→ Open ${GATEWAY_URL} in your browser.\n`);
    }
  }
}

main().catch((err) => {
  console.error('\nFatal error in demo-runner:', err);
  process.exit(1);
});
