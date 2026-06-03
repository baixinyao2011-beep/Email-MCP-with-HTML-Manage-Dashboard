// Bridge: loads CJS packages for use in ESM modules
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { google } = require("googleapis");
const { authenticate } = require("@google-cloud/local-auth");
export { google, authenticate };
