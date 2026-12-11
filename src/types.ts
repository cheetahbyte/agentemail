import type { Delivery } from "./delivery";
export interface Env {
  DB: D1Database;
  BLOBS: R2Bucket;
  EVENTS: Queue<Delivery>;
  EMAIL: SendEmail;
  EMAIL_DOMAIN: string;
  ADMIN_API_KEY: string;
}
