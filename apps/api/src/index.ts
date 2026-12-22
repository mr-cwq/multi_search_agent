import { APP_NAME } from "@msa/core";

import { buildServer } from "./server.js";

const port = Number(process.env["PORT"] ?? 3000);
const server = buildServer();

await server.listen({ port, host: "127.0.0.1" });
process.stdout.write(`${APP_NAME} api listening on http://127.0.0.1:${port}\n`);
