import type { Detector } from "../types.js";
import { missingCommand, outputFlood, retryLoop, timeout } from "./commands.js";
import { editHotspot, missingPath, rediscovery } from "./files.js";
import { rejectedAction, repeatedInstruction, userCorrection } from "./human.js";

export const detectors: Detector[] = [
  repeatedInstruction,
  userCorrection,
  rejectedAction,
  retryLoop,
  missingCommand,
  editHotspot,
  missingPath,
  outputFlood,
  timeout,
  rediscovery,
];
