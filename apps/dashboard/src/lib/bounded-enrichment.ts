/** Keep UUID filters well below gateway URL limits. Failed chunks retain the UI's missing-value fallback. */
export async function boundedEnrichment<T>(
  name: string,
  ids: readonly string[],
  read: (ids: string[]) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const wanted = [...new Set(ids)];
  const reads: Promise<T[]>[] = [];
  for (let from = 0; from < wanted.length; from += 50) {
    const chunk = wanted.slice(from, from + 50);
    reads.push(
      (async () => {
        try {
          const { data, error } = await read(chunk);
          if (error) throw error;
          return data ?? [];
        } catch {
          // Do not log database errors: they can include query values or other interior metadata.
          console.error(`Dashboard enrichment failed: ${name}`);
          return [];
        }
      })(),
    );
  }
  return (await Promise.all(reads)).flat();
}
