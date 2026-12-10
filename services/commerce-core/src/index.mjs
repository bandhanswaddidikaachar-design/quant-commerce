#!/usr/bin/env node
import { createCommerceServer } from "./server.mjs";

const port = Number(process.env.QUANT_COMMERCE_PORT ?? 4333);
const host = process.env.QUANT_COMMERCE_BIND ?? "127.0.0.1";

const app = createCommerceServer();
app.server.listen(port, host, () => {
  console.log(`[quant-commerce] commerce-core listening on http://${host}:${port}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
}
