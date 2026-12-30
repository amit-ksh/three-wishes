import { execFile } from "node:child_process";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { containers, sandbar } from "./machines.ts";

const config = loadConfig();

// A Sprite sleeps when nobody is connected to it, also in the middle of a turn.
const awake = () => {
  if (config.keepAwake) execFile("sprite-env", ["keep-awake", "--for", "10m"], (error) => error && console.error(`keep-awake: ${error.message}`));
};

const app = createApp(config, { machines: config.sandbar ? sandbar(config.sandbar) : containers(config.image), awake });
if (!config.sandbar) console.warn("SANDBAR_URL is not set: Docker containers on this computer stand in for machines.");

app.tasks.recover();
const sweep = () => app.tasks.sweep().catch((error) => console.error(error));
sweep();
setInterval(sweep, 3_600_000);

app.server.listen(config.port, config.host, () => console.log(`Three Wishes at ${config.publicUrl}`));
