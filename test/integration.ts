import { afterAll, beforeAll, describe } from "bun:test";
import Turbopuffer from "@turbopuffer/turbopuffer";
import { migrate, start } from "../src";

type Context = {
  client: () => Turbopuffer;
  namespace: (suffix?: string) => ReturnType<Turbopuffer["namespace"]>;
  prefix: string;
  url: () => URL;
  apiKey: string;
};

const databaseUrl = process.env.PGPUFFER_TEST_DATABASE_URL;

export function integration(name: string, suite: (context: Context) => void) {
  describe.skipIf(!databaseUrl)(name, () => {
    const prefix = `test-${crypto.randomUUID()}-`;
    const apiKey = crypto.randomUUID();
    let service: Awaited<ReturnType<typeof start>>;
    let client: Turbopuffer;
    const created = new Set<string>();
    function namespace(suffix: string = crypto.randomUUID()) {
      const id = prefix + suffix;
      created.add(id);
      return client.namespace(id);
    }
    beforeAll(async () => {
      await migrate(databaseUrl!);
      service = await start({ databaseUrl: databaseUrl!, apiKey, port: 0 });
      client = new Turbopuffer({
        baseURL: service.url.origin,
        apiKey,
        maxRetries: 0,
        telemetry: false,
        compression: true,
        region: null,
      });
    });
    afterAll(async () => {
      if (!service) return;
      try {
        for (const id of created) {
          const ns = client.namespace(id);
          if (await ns.exists()) await ns.deleteAll();
        }
      } finally {
        await service.stop();
      }
    });
    suite({ client: () => client, namespace, prefix, url: () => service.url, apiKey });
  });
}
