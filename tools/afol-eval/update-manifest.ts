import { writeJson } from "./lib/fsutil";
import { buildManifest, MANIFEST_PATH } from "./lib/manifest";

writeJson(MANIFEST_PATH, buildManifest());
console.log(`wrote ${MANIFEST_PATH}`);
