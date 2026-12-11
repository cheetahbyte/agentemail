import app from "./api";
import { email, queue, type Delivery } from "./delivery";
import type { Env } from "./types";
export default { fetch: app.fetch, email, queue } satisfies ExportedHandler<Env, Delivery>;
