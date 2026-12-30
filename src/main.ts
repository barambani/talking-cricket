import { runCli } from "./cli.ts";

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
if (exitCode === 130) {
  const forceExit = setTimeout(() => process.exit(exitCode), 500);
  forceExit.unref();
}
