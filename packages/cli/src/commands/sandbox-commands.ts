import events from "./events.ts";
import exec from "./exec.ts";
import info from "./info.ts";
import ls from "./ls.ts";
import newSandbox from "./new.ts";
import outputs from "./outputs.ts";
import portForward from "./port-forward.ts";
import prompt from "./prompt.ts";
import report from "./report.ts";
import rm from "./rm.ts";
import shell from "./shell.ts";
import stop from "./stop.ts";
import work from "./work.ts";

export const sandboxCommands = [
  newSandbox,
  ls,
  info,
  rm,
  stop,
  report,
  prompt,
  exec,
  shell,
  portForward,
  events,
  outputs,
  work,
] as const;
