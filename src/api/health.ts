import { z } from "zod";
import { operation } from "./operation";

export const health = operation(z.strictObject({}), async () => Response.json({ status: "ok" }));
