import module from "node:module";

import { rawHooks } from "./raw-hooks.mjs";

/** `node --import @engbench/host/raw-loader`: lets Node load `?raw` imports the way Vite does (see raw-hooks.mjs). */
const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor >= 24 && module.registerHooks) module.registerHooks(rawHooks);
else module.register("./raw-hooks.mjs", import.meta.url);
