import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

export const botTemporaryRolePurchasesTable = pgTable(
  "bot_temporary_role_purchases",
  {
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    roleId: text("role_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId, table.roleId] })],
);
