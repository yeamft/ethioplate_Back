import type { FastifyInstance } from "fastify";
import type { Db, Sql } from "../db/client.js";

declare module "fastify" {
  interface FastifyInstance {
    db: Db;
    sql: Sql;
  }
}

export function registerDb(app: FastifyInstance, db: Db, sql: Sql) {
  app.decorate("db", db);
  app.decorate("sql", sql);
  app.addHook("onClose", async () => {
    await sql.end({ timeout: 5 });
  });
}
