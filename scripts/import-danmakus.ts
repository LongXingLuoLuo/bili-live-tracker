import { loadConfig, loadDotEnvIfPresent } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { importDanmakusDirectory } from "../src/importer/danmakus.js";

loadDotEnvIfPresent();
const config = loadConfig();
let dir: string | undefined;
let dbPath = config.dbPath;
let copyCovers = config.downloadCovers;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--copy-covers") copyCovers = true;
  else if (arg === "--dir" || arg === "--db") {
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    if (arg === "--dir") dir = value; else dbPath = value;
  } else throw new Error(`Unknown argument: ${arg}`);
}
if (!dir) throw new Error("--dir is required");
const appDb = createDatabase(dbPath);
try {
  console.log(JSON.stringify(importDanmakusDirectory(appDb, dir, { coversTargetDir: config.coversDir, copyCovers })));
} finally { appDb.close(); }
