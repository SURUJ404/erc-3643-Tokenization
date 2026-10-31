import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { FileSubmissionJournal } from "./submission-journal.js";
import { IssuanceSubmitter } from "./submit-issuance.js";
import { loadConfig } from "./config.js";
import { PartBDatabase } from "./database.js";
import { createApiServer } from "./http-server.js";
import { PartAChain } from "./parta-chain.js";
import { PartBService } from "./partb-service.js";
import { ReconciliationService } from "./reconciliation.js";

async function main(): Promise<void> {
  const config = loadConfig();
  await mkdir(dirname(resolve(config.databasePath)), { recursive: true });
  await mkdir(resolve(config.journalDirectory), { recursive: true });

  const chain = new PartAChain(config);
  await chain.verifyDeployment();

  const database = new PartBDatabase(config.databasePath);
  const submitter = new IssuanceSubmitter(
    chain.issuanceChain,
    new FileSubmissionJournal(config.journalDirectory),
    { confirmationDepth: config.confirmationDepth },
  );
  const service = new PartBService(
    chain,
    database,
    submitter,
    config.confirmationDepth,
    new ReconciliationService(database, config.confirmationDepth),
  );
  const server = createApiServer({
    service,
    config,
    checkRpc: () => chain.publicClient.getChainId(),
  });

  server.on("error", (error) => {
    process.stderr.write(`${JSON.stringify({ event: "server_error", name: error.name })}\n`);
    database.close();
    process.exitCode = 1;
  });
  server.listen(config.port, "127.0.0.1", () => {
    process.stdout.write(`${JSON.stringify({ event: "server_started", port: config.port, chainId: config.chainId })}\n`);
  });

  const shutdown = (): void => {
    server.close((error) => {
      database.close();
      if (error) {
        process.stderr.write(`${JSON.stringify({ event: "server_shutdown_error", name: error.name })}\n`);
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "UnknownError";
  const message = error instanceof Error ? error.message : String(error);
  const safeMessage = ["RPC_URL", "BACKEND_PRIVATE_KEY", "MINTER_PRIVATE_KEY", "API_KEY"]
    .map((key) => process.env[key])
    .filter((value): value is string => Boolean(value))
    .reduce((current, secret) => current.split(secret).join("[REDACTED]"), message);
  process.stderr.write(`${JSON.stringify({
    event: "startup_failed",
    errorName: name,
    message: safeMessage,
  })}\n`);
  process.exitCode = 1;
});
