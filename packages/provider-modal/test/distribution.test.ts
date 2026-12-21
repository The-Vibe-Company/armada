import { expect, test } from "bun:test";
import type { Image, ModalClient } from "modal";
import { dependencies } from "../../agent-runtime/package.json";
import { MODAL_IMAGE_LOCK, modalImage } from "../src/index.ts";

test("the Modal golden image pins its toolchain and control Bun", async () => {
  let commands: string[] = [];
  const client = {
    images: {
      fromRegistry(base: string) {
        expect(base).toBe(MODAL_IMAGE_LOCK.base);
        return {
          dockerfileCommands(instructions: string[]) {
            commands = instructions;
            return {} as Image;
          },
        };
      },
    },
  } as unknown as ModalClient;
  await modalImage(MODAL_IMAGE_LOCK)(client);
  expect(commands[1]).toContain(`@anthropic-ai/claude-code@${dependencies["@anthropic-ai/claude-code"]}`);
  expect(commands[1]).toContain(`@anthropic-ai/claude-agent-sdk@${dependencies["@anthropic-ai/claude-agent-sdk"]}`);
  expect(commands[0]).toContain("python3-venv");
  expect(commands[0]).toContain("git-2.52.0.tar.xz");
  expect(commands[0]).toContain("pnpm@12.26.0");
  expect(commands[0]).toContain("uv/releases/download/0.13.13/");
  expect(commands[0]).toMatch(/apt-get install[^;]* 'libssl-dev'(?: |;)/);
  expect(commands[0]).toContain("/opt/armada/runtime-bun/bun");
  expect(Buffer.byteLength(commands[0]!)).toBeLessThan(48 * 1024);
});
