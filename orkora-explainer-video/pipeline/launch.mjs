// Starts the Orkora API or web app against the ISOLATED video database.
// Nothing in the repo's .env files is edited: every override lives in this
// process's environment, and process env wins over .env for both Nest and Next.
//
//   node launch.mjs api   -> http://localhost:4100
//   node launch.mjs web   -> http://localhost:3100
import { spawn } from "node:child_process";
import path from "node:path";

const REPO = "C:/dev/orkora";
const NODE20 = "C:/Users/Oluchi/AppData/Local/pnpm/nodejs/20.19.0"; // Next 14.2.3 cannot run on Node 24
const API_PORT = "4100";
const WEB_PORT = "3100";
const WEB_URL = `http://localhost:${WEB_PORT}`;
const API_URL = `http://localhost:${API_PORT}`;

const which = process.argv[2];
const base = { ...process.env, PATH: `${NODE20};${process.env.PATH}`, Path: `${NODE20};${process.env.Path ?? process.env.PATH}` };

const targets = {
  api: {
    cwd: path.join(REPO, "apps/api"),
    args: ["dev"],
    env: {
      NODE_ENV: "development",
      PORT: API_PORT,
      DATABASE_URL: "postgresql://orkora:orkora@localhost:5432/orkora_video",
      APP_URL: WEB_URL,
      API_URL,
      CORS_ORIGINS: WEB_URL,
      LOG_OTP_TO_CONSOLE: "true",
      POSTMARK_TOKEN: "",
      // Lets the register summary show the pass-on service fee line.
      PAYMENTS_CONNECTED_ACCOUNTS: "1",
      CAMPAIGN_POSTAL_ADDRESS: "Lumen Collective, 14 Admiralty Way, Lekki Phase 1, Lagos",
    },
  },
  web: {
    cwd: path.join(REPO, "apps/web"),
    args: ["exec", "next", "dev", "-p", WEB_PORT],
    env: {
      NODE_ENV: "development",
      NEXT_PUBLIC_API_URL: API_URL,
      NEXT_PUBLIC_APP_URL: WEB_URL,
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
};

const t = targets[which];
if (!t) {
  console.error("usage: node launch.mjs api|web");
  process.exit(2);
}

const child = spawn("pnpm", t.args, { cwd: t.cwd, env: { ...base, ...t.env }, stdio: "inherit", shell: true });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
