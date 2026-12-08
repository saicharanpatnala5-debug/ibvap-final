#!/usr/bin/env node
/**
 * Isolated IBVAP E2E & Golden Test Stack Orchestrator
 *
 * Isolation guarantees:
 * - Connects ONLY to dedicated PostgreSQL test database `ibvap_test`
 * - Runs Core Service on port 18080, AI Service on 18000, Gateway on 13000
 * - NEVER touches production/development `ibvap` DB or dev ports 3000 / 8080 / 8000
 * - Refuses any reset/cleanup if target database resolves to `ibvap`
 */

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const CORE_DIR = path.join(ROOT_DIR, 'core-service');
const AI_DIR = path.join(ROOT_DIR, 'ai-service');
const AWIROS_DIR = path.join(ROOT_DIR, 'awiros-service');
const GATEWAY_DIR = path.join(ROOT_DIR, 'gateway');
const TEST_CACHE_ROOT = path.join(ROOT_DIR, '.cache', 'test_run');
const TEST_UPLOAD_DIR = path.join(TEST_CACHE_ROOT, 'uploads');
const TEST_VIDEO_CACHE_DIR = path.join(TEST_CACHE_ROOT, 'video_analysis');
const TEST_LOG_DIR = path.join(TEST_CACHE_ROOT, 'logs');
const STATE_FILE = path.join(TEST_CACHE_ROOT, 'stack-state.json');

const TEST_GATEWAY_PORT = parseInt(process.env.IBVAP_TEST_GATEWAY_PORT || '13000', 10);
const TEST_CORE_PORT = parseInt(process.env.IBVAP_TEST_CORE_PORT || '18080', 10);
const TEST_AI_PORT = parseInt(process.env.IBVAP_TEST_AI_PORT || '18000', 10);
const TEST_AWIROS_PORT = parseInt(process.env.IBVAP_TEST_AWIROS_PORT || '18001', 10);
const TEST_DB_NAME = process.env.IBVAP_TEST_DB_NAME || 'ibvap_test';
const TEST_DB_USER = process.env.IBVAP_TEST_DB_USER || 'ibvap';
const TEST_DB_PASS = process.env.IBVAP_TEST_DB_PASSWORD || 'ibvap_secret';
const TEST_DB_URL = process.env.IBVAP_TEST_DB_URL || `jdbc:postgresql://localhost:5432/${TEST_DB_NAME}`;

function assertSafeTestConfig() {
  if (TEST_DB_NAME.toLowerCase() === 'ibvap') {
    throw new Error(`SAFETY ABORT: Refusing to run test stack against protected dev DB '${TEST_DB_NAME}'.`);
  }
  if (/jdbc:postgresql:\/\/[^/]+\/ibvap(?:\?.*)?$/i.test(TEST_DB_URL)) {
    throw new Error(`SAFETY ABORT: Refusing to run test stack against protected dev JDBC URL '${TEST_DB_URL}'.`);
  }
  if (!/\/ibvap_test(?:\?.*)?$/i.test(TEST_DB_URL)) {
    throw new Error(`SAFETY ABORT: Test JDBC URL must target 'ibvap_test', got '${TEST_DB_URL}'.`);
  }
  if (
    [3000, 8000, 8001, 8080].includes(TEST_GATEWAY_PORT) ||
    [3000, 8000, 8001, 8080].includes(TEST_CORE_PORT) ||
    [3000, 8000, 8001, 8080].includes(TEST_AI_PORT) ||
    [3000, 8000, 8001, 8080].includes(TEST_AWIROS_PORT)
  ) {
    throw new Error('SAFETY ABORT: Test stack ports must NOT overlap dev ports (3000, 8000, 8001, 8080).');
  }
}

function ensureDirectories() {
  fs.mkdirSync(TEST_UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(TEST_VIDEO_CACHE_DIR, { recursive: true });
  fs.mkdirSync(TEST_LOG_DIR, { recursive: true });
}

function resolveJavaCmd() {
  const candidates = [
    process.env.JAVA_HOME,
    path.join(process.env.USERPROFILE || process.env.HOME || '', '.jdk', 'jdk-21.0.6+7'),
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Microsoft',
  ].filter(Boolean);

  for (const base of candidates) {
    const direct = path.join(base, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (fs.existsSync(direct)) {
      return { javaCmd: direct, javaHome: base };
    }
    if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
      const sub = fs.readdirSync(base).sort().reverse()[0];
      if (sub) {
        const nested = path.join(base, sub, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
        if (fs.existsSync(nested)) {
          return { javaCmd: nested, javaHome: path.join(base, sub) };
        }
      }
    }
  }
  return { javaCmd: 'java', javaHome: process.env.JAVA_HOME || '' };
}

function ensureTestPostgresReadyAndReset() {
  assertSafeTestConfig();
  ensureDirectories();

  // Create ibvap_test DB if absent
  const exists = execSync(
    `docker exec ibvap-postgres psql -U ${TEST_DB_USER} -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${TEST_DB_NAME}';"`,
    { cwd: ROOT_DIR, encoding: 'utf8' }
  ).trim();
  if (exists !== '1') {
    execSync(
      `docker exec ibvap-postgres psql -U ${TEST_DB_USER} -d postgres -c "CREATE DATABASE ${TEST_DB_NAME} OWNER ${TEST_DB_USER};"`,
      { cwd: ROOT_DIR, stdio: 'inherit' }
    );
  }

  // Verify database identity inside SQL before dropping schema public inside ibvap_test ONLY
  const actualDb = execSync(
    `docker exec ibvap-postgres psql -U ${TEST_DB_USER} -d ${TEST_DB_NAME} -tAc "SELECT current_database();"`,
    { cwd: ROOT_DIR, encoding: 'utf8' }
  ).trim();
  if (actualDb !== TEST_DB_NAME || actualDb.toLowerCase() === 'ibvap') {
    throw new Error(`SAFETY ABORT: Unexpected psql current_database() '${actualDb}'. Refusing destructive reset.`);
  }

  console.log(
    `[Isolated Test DB] Name=${actualDb} | URL=${TEST_DB_URL} | Gateway=http://127.0.0.1:${TEST_GATEWAY_PORT} | Core=http://127.0.0.1:${TEST_CORE_PORT} | AI=http://127.0.0.1:${TEST_AI_PORT}`
  );

  execSync(
    `docker exec ibvap-postgres psql -U ${TEST_DB_USER} -d ${TEST_DB_NAME} -c "DO $$ BEGIN IF current_database() <> '${TEST_DB_NAME}' THEN RAISE EXCEPTION 'ABORT: wrong db %', current_database(); END IF; END $$; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"`,
    { cwd: ROOT_DIR, stdio: 'pipe' }
  );

  // Clean isolated upload & analysis dirs (leaves dev ai-service/data/uploads & .cache/video_analysis untouched)
  fs.rmSync(TEST_UPLOAD_DIR, { recursive: true, force: true });
  fs.rmSync(TEST_VIDEO_CACHE_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(TEST_VIDEO_CACHE_DIR, { recursive: true });
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  ensureDirectories();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function killPidAndPort(pid, port) {
  if (port && [3000, 8000, 8001, 8080].includes(port)) {
    throw new Error(`SAFETY ABORT: Refusing to kill dev port ${port}.`);
  }
  if (pid) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid} /T /F 2>nul`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // ignore if already dead
    }
  }
  if (port && process.platform === 'win32') {
    try {
      const out = execSync(`netstat -ano | findstr :${port} | findstr LISTENING`, { encoding: 'utf8' }).trim();
      for (const line of out.split('\n').filter(Boolean)) {
        const parts = line.trim().split(/\s+/);
        const foundPid = parts[parts.length - 1];
        if (foundPid && foundPid !== '0') {
          try {
            execSync(`taskkill /PID ${foundPid} /T /F 2>nul`, { stdio: 'ignore' });
          } catch {}
        }
      }
    } catch {
      // port not listening
    }
  }
}

function spawnService(name, cmd, args, cwd, envOverrides, logName) {
  ensureDirectories();
  const logPath = path.join(TEST_LOG_DIR, logName);
  const outFd = fs.openSync(logPath, 'a');
  const child = spawn(cmd, args, {
    cwd,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, ...envOverrides },
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(outFd);
  return child.pid;
}

function fetchStatus(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, body }));
      });
      req.on('error', () => resolve({ ok: false, status: 0, body: '' }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, body: '' });
      });
    } catch {
      resolve({ ok: false, status: 0, body: '' });
    }
  });
}

async function waitForUrl(url, label, maxMs = 45000, validator = null) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const res = await fetchStatus(url, 2000);
    if (res.ok && (!validator || validator(res.body))) {
      return res;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(`Timed out waiting for ${label} at ${url}`);
}

async function waitForStopped(url, label, maxMs = 15000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const res = await fetchStatus(url, 1000);
    if (!res.ok) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${label} at ${url} to stop`);
}

function getCoreJarPath() {
  const builtJar = path.join(CORE_DIR, 'target', 'core-service-0.1.0.jar');
  const stagedJar = path.join(TEST_CACHE_ROOT, 'core-service-test.jar');
  if (fs.existsSync(builtJar)) {
    fs.copyFileSync(builtJar, stagedJar);
    return stagedJar;
  }
  if (fs.existsSync(stagedJar)) {
    return stagedJar;
  }
  throw new Error(`Missing core-service jar at ${builtJar}`);
}

function startCoreProcess() {
  assertSafeTestConfig();
  const { javaCmd } = resolveJavaCmd();
  const jarPath = getCoreJarPath();
  const pid = spawnService(
    'test-core-service',
    javaCmd,
    [
      '-jar',
      jarPath,
      `--server.port=${TEST_CORE_PORT}`,
      `--spring.datasource.url=${TEST_DB_URL}`,
      `--spring.datasource.username=${TEST_DB_USER}`,
      `--spring.datasource.password=${TEST_DB_PASS}`,
      '--ibvap.db.allow-h2-fallback=false',
      '--ibvap.test.block-dev-reset=true',
    ],
    CORE_DIR,
    {
      SPRING_DATASOURCE_URL: TEST_DB_URL,
      SPRING_DATASOURCE_USERNAME: TEST_DB_USER,
      SPRING_DATASOURCE_PASSWORD: TEST_DB_PASS,
      ALLOWED_ORIGINS: [
        `http://localhost:${TEST_GATEWAY_PORT}`,
        `http://127.0.0.1:${TEST_GATEWAY_PORT}`,
        `http://localhost:${TEST_CORE_PORT}`,
        `http://127.0.0.1:${TEST_CORE_PORT}`,
        'http://localhost:3000',
        'http://127.0.0.1:3000',
      ].join(','),
    },
    'core-service.log'
  );
  return pid;
}

function startAwirosProcess() {
  const awirosPython = process.platform === 'win32'
    ? path.join(AWIROS_DIR, '.venv', 'Scripts', 'python.exe')
    : path.join(AWIROS_DIR, '.venv', 'bin', 'python');
  if (!fs.existsSync(awirosPython)) {
    return null;
  }
  return spawnService(
    'test-awiros-service',
    awirosPython,
    ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(TEST_AWIROS_PORT)],
    AWIROS_DIR,
    {
      PORT: String(TEST_AWIROS_PORT),
      HOST: '127.0.0.1',
    },
    'awiros-service.log'
  );
}

function startAiProcess() {
  const uvicorn = process.platform === 'win32'
    ? path.join(AI_DIR, '.venv', 'Scripts', 'uvicorn.exe')
    : path.join(AI_DIR, '.venv', 'bin', 'uvicorn');
  const python = process.platform === 'win32'
    ? path.join(AI_DIR, '.venv', 'Scripts', 'python.exe')
    : path.join(AI_DIR, '.venv', 'bin', 'python');
  const cmd = fs.existsSync(uvicorn) ? uvicorn : python;
  const args = fs.existsSync(uvicorn)
    ? ['app.main:app', '--host', '127.0.0.1', '--port', String(TEST_AI_PORT)]
    : ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(TEST_AI_PORT)];

  return spawnService(
    'test-ai-service',
    cmd,
    args,
    AI_DIR,
    {
      PORT: String(TEST_AI_PORT),
      HOST: '127.0.0.1',
      CORE_SERVICE_URL: `http://127.0.0.1:${TEST_CORE_PORT}`,
      AWIROS_SERVICE_URL: `http://127.0.0.1:${TEST_AWIROS_PORT}`,
      IBVAP_UPLOAD_DIR: TEST_UPLOAD_DIR,
      IBVAP_VIDEO_CACHE_DIR: TEST_VIDEO_CACHE_DIR,
    },
    'ai-service.log'
  );
}

function startGatewayProcess() {
  const gatewayDist = path.join(GATEWAY_DIR, 'dist', 'server.js');
  if (!fs.existsSync(gatewayDist)) {
    throw new Error(`Missing built gateway at ${gatewayDist}. Run npm --workspace=gateway run build first.`);
  }
  return spawnService(
    'test-gateway',
    'node',
    [gatewayDist],
    GATEWAY_DIR,
    {
      NODE_ENV: 'production',
      PORT: String(TEST_GATEWAY_PORT),
      CORE_SERVICE_URL: `http://127.0.0.1:${TEST_CORE_PORT}`,
      AI_SERVICE_URL: `http://127.0.0.1:${TEST_AI_PORT}`,
      AWIROS_SERVICE_URL: `http://127.0.0.1:${TEST_AWIROS_PORT}`,
    },
    'gateway.log'
  );
}

async function startAll({ resetDb = true } = {}) {
  await stopAll();
  if (resetDb) {
    ensureTestPostgresReadyAndReset();
  } else {
    assertSafeTestConfig();
    ensureDirectories();
  }

  const awirosPid = startAwirosProcess();
  const corePid = startCoreProcess();
  const aiPid = startAiProcess();
  const gatewayPid = startGatewayProcess();

  writeState({
    corePid,
    awirosPid,
    aiPid,
    gatewayPid,
    dbName: TEST_DB_NAME,
    dbUrl: TEST_DB_URL,
    gatewayPort: TEST_GATEWAY_PORT,
    corePort: TEST_CORE_PORT,
    aiPort: TEST_AI_PORT,
    awirosPort: TEST_AWIROS_PORT,
  });

  if (awirosPid) {
    await waitForUrl(`http://127.0.0.1:${TEST_AWIROS_PORT}/health`, 'Isolated Awiros OCR Service', 45000);
  }
  await waitForUrl(`http://127.0.0.1:${TEST_CORE_PORT}/api/health`, 'Isolated Core Service', 45000, (body) =>
    body.includes(TEST_DB_NAME) && body.includes('PostgreSQL')
  );
  await waitForUrl(`http://127.0.0.1:${TEST_AI_PORT}/health`, 'Isolated AI Service', 45000);
  await waitForUrl(`http://127.0.0.1:${TEST_GATEWAY_PORT}/api/health`, 'Isolated Gateway', 30000, (body) =>
    body.includes(TEST_DB_NAME)
  );
  console.log('[Isolated Test Stack] All test services READY on ibvap_test.');
}

async function stopAll() {
  const st = readState();
  killPidAndPort(st.gatewayPid, TEST_GATEWAY_PORT);
  killPidAndPort(st.aiPid, TEST_AI_PORT);
  killPidAndPort(st.awirosPid, TEST_AWIROS_PORT);
  killPidAndPort(st.corePid, TEST_CORE_PORT);
}

async function stopCore() {
  const st = readState();
  killPidAndPort(st.corePid, TEST_CORE_PORT);
  await waitForStopped(`http://127.0.0.1:${TEST_CORE_PORT}/api/health`, 'Isolated Core Service');
  writeState({ ...st, corePid: null });
  console.log(`[Isolated Test Stack] Stopped Core Service (port ${TEST_CORE_PORT}).`);
}

async function startCore() {
  const st = readState();
  const corePid = startCoreProcess();
  writeState({ ...st, corePid });
  await waitForUrl(`http://127.0.0.1:${TEST_CORE_PORT}/api/health`, 'Isolated Core Service', 45000, (body) =>
    body.includes(TEST_DB_NAME) && body.includes('PostgreSQL')
  );
  console.log(`[Isolated Test Stack] Restarted Core Service (port ${TEST_CORE_PORT}, db=${TEST_DB_NAME}).`);
}

async function restartAllNoReset() {
  await stopAll();
  await startAll({ resetDb: false });
}

if (require.main === module) {
  const cmd = process.argv[2] || 'start';
  (async () => {
    if (cmd === 'start') {
      await startAll({ resetDb: true });
    } else if (cmd === 'stop') {
      await stopAll();
    } else if (cmd === 'stop-core') {
      await stopCore();
    } else if (cmd === 'start-core') {
      await startCore();
    } else if (cmd === 'restart-all') {
      await restartAllNoReset();
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  })().catch((err) => {
    console.error('[Isolated Test Stack ERROR]', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  TEST_GATEWAY_PORT,
  TEST_CORE_PORT,
  TEST_AI_PORT,
  TEST_DB_NAME,
  TEST_DB_URL,
  assertSafeTestConfig,
  startAll,
  stopAll,
  stopCore,
  startCore,
  restartAllNoReset,
};
