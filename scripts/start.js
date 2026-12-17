const fs = require("fs");
const path = require("path");
const { spawnSync, spawn } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const distTaskpane = path.join(rootDir, "dist", "taskpane.html");

const isCloudOrServerlessEnv =
  Boolean(process.env.RENDER) ||
  Boolean(process.env.RAILWAY_ENVIRONMENT) ||
  Boolean(process.env.FLY_APP_NAME) ||
  Boolean(process.env.HEROKU_APP_NAME) ||
  process.env.NODE_ENV === "production" ||
  (process.platform === "linux" && !process.env.DISPLAY);

function npxBin() {
  return process.platform === "win32" ? "npx.cmd" : "npx";
}

function runCommand(cmd, args) {
  const child = spawn(cmd, args, {
    cwd: rootDir,
    stdio: "inherit",
    shell: false,
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (!child.killed) {
        child.kill(sig);
      }
    });
  }
  child.on("exit", (code) => process.exit(code ?? 0));
}

if (isCloudOrServerlessEnv) {
  if (!fs.existsSync(distTaskpane)) {
    console.log("[start] dist/ not found — building production bundle first...");
    const buildRes = spawnSync(
      npxBin(),
      ["webpack", "--mode", "production"],
      {
        cwd: rootDir,
        stdio: "inherit",
        shell: false,
      }
    );
    if (buildRes.status !== 0) {
      process.exit(buildRes.status ?? 1);
    }
  }
  console.log("[start] Cloud/Linux production environment detected — starting Express server...");
  const { startServer } = require(path.join(rootDir, "server", "index.js"));
  startServer({ serveStatic: true });
} else {
  console.log("[start] Local desktop environment detected — starting servers & sideloading Excel...");
  runCommand(npxBin(), [
    "office-addin-debugging",
    "start",
    "manifest.xml",
    "--dev-server",
    "npm run dev",
    "--dev-server-port",
    "3000",
  ]);
}
