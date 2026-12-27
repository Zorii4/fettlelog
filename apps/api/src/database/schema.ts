import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey().defaultRandom(),
  generation: integer("generation").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const owners = pgTable(
  "owners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    passwordHash: text("password_hash").notNull(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id),
  },
  (table) => [
    check(
      "owners_password_hash_nonempty",
      sql`length(${table.passwordHash}) > 0`,
    ),
    uniqueIndex("owners_singleton_key").on(sql`(true)`),
    unique("owners_id_workspace_id_key").on(table.id, table.workspaceId),
  ],
);

export const dataSources = pgTable(
  "data_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    name: text("name").notNull(),
    kind: text("kind"),
  },
  (table) => [
    unique("data_sources_workspace_id_id_key").on(table.workspaceId, table.id),
    check("data_sources_name_nonempty", sql`length(trim(${table.name})) > 0`),
  ],
);

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    name: text("name").notNull(),
    sku: text("sku").notNull().default(""),
    category: text("category").notNull().default(""),
    brand: text("brand").notNull().default(""),
    description: text("description").notNull().default(""),
    imageUrl: text("image_url").notNull().default(""),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    unique("products_workspace_id_id_key").on(table.workspaceId, table.id),
    check("products_name_nonempty", sql`length(trim(${table.name})) > 0`),
  ],
);

export const productListings = pgTable(
  "product_listings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    productId: uuid("product_id").notNull(),
    sourceId: uuid("source_id").notNull(),
    externalId: text("external_id").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.productId],
      foreignColumns: [products.workspaceId, products.id],
    }),
    foreignKey({
      columns: [table.workspaceId, table.sourceId],
      foreignColumns: [dataSources.workspaceId, dataSources.id],
    }),
    check(
      "product_listings_external_id_nonempty",
      sql`length(trim(${table.externalId})) > 0`,
    ),
    unique("product_listings_product_key").on(
      table.workspaceId,
      table.productId,
    ),
    unique("product_listings_source_external_key").on(
      table.workspaceId,
      table.sourceId,
      table.externalId,
    ),
  ],
);
