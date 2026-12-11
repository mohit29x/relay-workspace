const { cpSync } = require("node:fs");

cpSync(".next/static", ".next/standalone/.next/static", { recursive: true });
process.env.HOSTNAME ||= "127.0.0.1";
require("./.next/standalone/server.js");
