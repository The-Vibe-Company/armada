import { z } from "zod";

const reservedMounts = [
  "/bin",
  "/dev",
  "/etc",
  "/home/user",
  "/lib",
  "/lib64",
  "/opt/armada",
  "/proc",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
];
const hostMounts = ["/tmp", "/var/tmp", "/var/run", "/var/lock", "/root", "/.dockerenv"];

function excludeOverlappingMounts(roots: string[]) {
  const overlaps = new Set<string>();
  for (const root of roots) {
    const path = root.replaceAll(".", "\\.");
    overlaps.add(`${path}(?:/|$)`);
    for (let i = path.indexOf("/", 1); i !== -1; i = path.indexOf("/", i + 1)) overlaps.add(`${path.slice(0, i)}$`);
  }
  return new RegExp(`^(?!${[...overlaps].join("|")})`);
}

export const durableStateDir = z
  .string()
  .max(4095)
  .regex(/^(?:\/[A-Za-z0-9._-]{1,255})+$/, "Use an absolute POSIX path with nonempty components.")
  .regex(/^(?!.*\/\.{1,2}(?:\/|$))/, "Use a normalized path.")
  .regex(
    excludeOverlappingMounts(reservedMounts),
    "Choose a mount path outside system and Armada runtime directories.",
  );

export const hostDurableStateDir = durableStateDir
  .regex(excludeOverlappingMounts(hostMounts), "Choose a mount path outside host-reserved directories.")
  .describe(`Normalized absolute path. Avoid overlap with ${[...reservedMounts, ...hostMounts].join(", ")}.`);
