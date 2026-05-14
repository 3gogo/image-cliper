const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const tmpDir = path.join(rootDir, "tmp");
const pidPath = path.join(tmpDir, "server.pid");
const logPath = path.join(tmpDir, "server.log");
const serverPath = path.join(rootDir, "src", "server.js");
const host = process.env.HOST || "127.0.0.1";
const port = process.env.PORT || "3000";
const command = process.argv[2] || "status";

async function main() {
  if (command === "start") {
    await startServer();
    return;
  }

  if (command === "stop") {
    await stopServer();
    return;
  }

  if (command === "status") {
    await printStatus();
    return;
  }

  if (command === "restart") {
    await stopServer({ quietWhenStopped: true });
    await startServer();
    return;
  }

  console.error("Usage: node scripts/service.js <start|stop|status|restart>");
  process.exitCode = 1;
}

async function startServer() {
  ensureTmpDir();
  const current = readPidFile();

  if (current && isProcessRunning(current.pid)) {
    console.log(`Server is already running: http://${current.host}:${current.port}`);
    console.log(`PID: ${current.pid}`);
    console.log(`Log: ${logPath}`);
    return;
  }

  removePidFile();

  const logFd = fs.openSync(logPath, "a");
  fs.writeSync(logFd, `\n[${new Date().toISOString()}] Starting server on ${host}:${port}\n`);

  const child = spawn(process.execPath, [serverPath], {
    cwd: rootDir,
    detached: true,
    env: {
      ...process.env,
      HOST: host,
      PORT: port
    },
    stdio: ["ignore", logFd, logFd],
    windowsHide: true
  });

  child.unref();

  writePidFile({
    pid: child.pid,
    host,
    port,
    startedAt: new Date().toISOString()
  });

  await wait(700);

  if (!isProcessRunning(child.pid)) {
    removePidFile();
    console.error("Server failed to start. Check the log:");
    console.error(logPath);
    process.exitCode = 1;
    return;
  }

  console.log(`Server started: http://${host}:${port}`);
  console.log(`PID: ${child.pid}`);
  console.log(`Log: ${logPath}`);
}

async function stopServer(options = {}) {
  const current = readPidFile();

  if (!current) {
    if (!options.quietWhenStopped) {
      console.log("Server is not running.");
    }
    return;
  }

  if (!isProcessRunning(current.pid)) {
    removePidFile();
    if (!options.quietWhenStopped) {
      console.log("Server is not running. Removed stale PID file.");
    }
    return;
  }

  process.kill(current.pid, "SIGTERM");

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await wait(200);
    if (!isProcessRunning(current.pid)) {
      removePidFile();
      console.log(`Server stopped. PID: ${current.pid}`);
      return;
    }
  }

  console.error(`Server did not stop within 6 seconds. PID: ${current.pid}`);
  console.error("You may need to stop it manually from your system process manager.");
  process.exitCode = 1;
}

async function printStatus() {
  const current = readPidFile();

  if (!current) {
    console.log("Server is not running.");
    return;
  }

  if (!isProcessRunning(current.pid)) {
    removePidFile();
    console.log("Server is not running. Removed stale PID file.");
    return;
  }

  console.log("Server is running.");
  console.log(`URL: http://${current.host}:${current.port}`);
  console.log(`PID: ${current.pid}`);
  console.log(`Started: ${current.startedAt}`);
  console.log(`Log: ${logPath}`);
}

function ensureTmpDir() {
  fs.mkdirSync(tmpDir, { recursive: true });
}

function readPidFile() {
  try {
    return JSON.parse(fs.readFileSync(pidPath, "utf8"));
  } catch {
    return null;
  }
}

function writePidFile(data) {
  ensureTmpDir();
  fs.writeFileSync(pidPath, `${JSON.stringify(data, null, 2)}\n`);
}

function removePidFile() {
  try {
    fs.unlinkSync(pidPath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
