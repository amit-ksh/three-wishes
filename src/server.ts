import { execFile } from "node:child_process";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { sandbar, standIn } from "./machines.ts";

const config = loadConfig();

// A Sprite sleeps when nobody is connected to it, also in the middle of a wish.
const awake = () => {
  if (config.keepAwake) execFile("sprite-env", ["keep-awake", "--for", "10m"], (error) => error && console.error(`keep-awake: ${error.message}`));
};

const app = createApp(config, { machines: config.sandbar ? sandbar(config.sandbar) : standIn(), awake });
if (!config.sandbar) console.warn("SANDBAR_URL is not set: apps run on a stand-in in this process, and not in machines.");

await app.wishes.recover();
const sweep = () => app.wishes.sweep().catch((error) => console.error(error));
sweep();
setInterval(sweep, 3_600_000);

app.server.listen(config.port, config.host, () => console.log(`Three Wishes at ${config.publicUrl}`));
