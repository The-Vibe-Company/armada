export async function boundedSandboxCall<T>(invoke: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invoke(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Sandbox tool request timed out.")), 660_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
