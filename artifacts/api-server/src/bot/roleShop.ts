import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type Client,
  type Guild,
  PermissionFlagsBits,
  type GuildMember,
  type Message,
  type Role,
} from "discord.js";
import { and, asc, desc, eq, gt, inArray, lte } from "drizzle-orm";
import {
  db,
  botMiningProfilesTable,
  botRoleShopTable,
  botTemporaryRolePurchasesTable,
} from "@workspace/db";
import { logger } from "../lib/logger";

const EMBED_COLOR = 0x2b2d31;
const MAX_ROLE_PRICE = 2_147_483_647;
const MAX_CREDIT_BALANCE = 2_147_483_647;
const ROLES_PER_PAGE = 10;
const CREDIT_LEADERBOARD_PAGE_SIZE = 10;
const MAX_TEMP_ROLE_DURATION_SECONDS = 365 * 24 * 60 * 60;
const TEMP_ROLE_EXPIRY_INTERVAL_MS = 30_000;
const temporaryRoleLocks = new Set<string>();
let temporaryRoleExpiryScheduler: NodeJS.Timeout | undefined;

function parseRoleDuration(value: string | undefined): number | null {
  const match = /^(\d+)(m|h|d)$/i.exec(value ?? "");
  if (!match) return null;
  const amount = Number(match[1]);
  const multiplier = { m: 60, h: 3_600, d: 86_400 }[match[2]!.toLowerCase() as "m" | "h" | "d"];
  const durationSeconds = amount * multiplier;
  return Number.isSafeInteger(durationSeconds) && durationSeconds >= 60 && durationSeconds <= MAX_TEMP_ROLE_DURATION_SECONDS
    ? durationSeconds
    : null;
}

function formatRoleDuration(durationSeconds: number): string {
  if (durationSeconds % 86_400 === 0) {
    const days = durationSeconds / 86_400;
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  if (durationSeconds % 3_600 === 0) {
    const hours = durationSeconds / 3_600;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const minutes = durationSeconds / 60;
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

function temporaryRolePurchaseKey(guildId: string, userId: string, roleId: string): string {
  return `${guildId}:${userId}:${roleId}`;
}

function replyEmbed(title: string, description: string): { embeds: EmbedBuilder[] } {
  return { embeds: [new EmbedBuilder().setColor(EMBED_COLOR).setTitle(title).setDescription(description)] };
}

export async function handleTopCreditsCommand(message: Message): Promise<void> {
  const guild = message.guild;
  if (!guild) return;
  try {
    const rows = await db
      .select({ userId: botMiningProfilesTable.userId, credits: botMiningProfilesTable.coins })
      .from(botMiningProfilesTable)
      .where(and(eq(botMiningProfilesTable.guildId, guild.id), gt(botMiningProfilesTable.coins, 0)))
      .orderBy(desc(botMiningProfilesTable.coins))
      .limit(10);
    if (!rows.length) {
      await message.reply({ ...replyEmbed("Top credits", "Nobody has any credits yet."), allowedMentions: { parse: [], repliedUser: false } });
      return;
    }
    const medals = ["🥇", "🥈", "🥉"];
    const lines = rows.map((row, i) =>
      `${medals[i] ?? `**${i + 1}.**`} <@${row.userId}> — **${row.credits.toLocaleString()} credits**`);
    await message.reply({
      ...replyEmbed(`Top credits in ${guild.name}`, lines.join("\n")),
      allowedMentions: { parse: [], repliedUser: false },
    });
  } catch (error) {
    logger.error({ err: error, guildId: guild.id }, "Could not load top credits");
    await message.reply(replyEmbed("Top credits unavailable", "I couldn't load the leaderboard. Please try again."));
  }
}

export async function handleCreditCommand(message: Message): Promise<void> {
  const guild = message.guild;
  if (!guild) return;

  const [, action, , amountArgument] = message.content.trim().split(/\s+/);
  if (action?.toLowerCase() === "top" || action?.toLowerCase() === "leaderboard") {
    await handleTopCreditsCommand(message);
    return;
  }
  if (action?.toLowerCase() === "give" || action?.toLowerCase() === "add" || action?.toLowerCase() === "remove") {
    const manager = message.member ?? await guild.members.fetch(message.author.id).catch(() => null);
    if (!manager?.permissions.has(PermissionFlagsBits.ManageGuild) && !manager?.permissions.has(PermissionFlagsBits.Administrator)) {
      await message.reply({
        content: "You need **Manage Server** permission to adjust member credits.",
        allowedMentions: { parse: [], repliedUser: false },
      });
      return;
    }

    const targetUser = message.mentions.users.first();
    const amount = /^\d+$/.test(amountArgument ?? "") ? Number(amountArgument) : NaN;
    if (!targetUser || !Number.isSafeInteger(amount) || amount < 1 || amount > MAX_CREDIT_BALANCE) {
      await message.reply({
        content: `Usage: \`!credits ${action.toLowerCase()} @user <amount>\` (amount: 1–${MAX_CREDIT_BALANCE.toLocaleString()}).`,
        allowedMentions: { parse: [], repliedUser: false },
      });
      return;
    }

    const target = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!target) {
      await message.reply({ content: "That user is not a member of this server.", allowedMentions: { parse: [], repliedUser: false } });
      return;
    }

    const operation = action.toLowerCase() === "remove" ? "remove" : "give";
    const result = await db.transaction(async (tx) => {
      await tx.insert(botMiningProfilesTable)
        .values({ guildId: guild.id, userId: target.id })
        .onConflictDoNothing();
      const [profile] = await tx.select()
        .from(botMiningProfilesTable)
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          eq(botMiningProfilesTable.userId, target.id),
        ))
        .for("update");
      if (!profile) throw new Error("Could not load target credit profile");

      const nextBalance = operation === "give" ? profile.coins + amount : profile.coins - amount;
      if (operation === "remove" && nextBalance < 0) return { status: "insufficient" as const, balance: profile.coins };
      if (nextBalance > MAX_CREDIT_BALANCE) return { status: "maximum" as const, balance: profile.coins };

      await tx.update(botMiningProfilesTable)
        .set({ coins: nextBalance, updatedAt: new Date() })
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          eq(botMiningProfilesTable.userId, target.id),
        ));
      return { status: "updated" as const, balance: nextBalance };
    });

    if (result.status === "insufficient") {
      await message.reply({
        content: `<@${target.id}> only has **${result.balance.toLocaleString()} credits**; cannot remove ${amount.toLocaleString()}.`,
        allowedMentions: { users: [] },
      });
      return;
    }
    if (result.status === "maximum") {
      await message.reply({
        content: `That adjustment would exceed the maximum balance of **${MAX_CREDIT_BALANCE.toLocaleString()} credits**.`,
        allowedMentions: { parse: [], repliedUser: false },
      });
      return;
    }

    await message.reply({
      content: `<:16:1553581538074038372> ${operation === "give" ? "Added" : "Removed"} **${amount.toLocaleString()} credits** ${operation === "give" ? "to" : "from"} <@${target.id}>. New balance: **${result.balance.toLocaleString()} credits**.`,
      allowedMentions: { users: [] },
    });
    return;
  }

  try {
    const [profile] = await db
      .select({
        credits: botMiningProfilesTable.coins,
        bankCredits: botMiningProfilesTable.bankCoins,
      })
      .from(botMiningProfilesTable)
      .where(and(
        eq(botMiningProfilesTable.guildId, guild.id),
        eq(botMiningProfilesTable.userId, message.author.id),
      ))
      .limit(1);
    const credits = profile?.credits ?? 0;
    const bankCredits = profile?.bankCredits ?? 0;
    await message.reply({
      embeds: [new EmbedBuilder()
        .setColor(EMBED_COLOR)
        .setDescription(`<@${message.author.id}> | 💳 Wallet: **${credits.toLocaleString()} credits**\n🏦 Archived bank balance: **${bankCredits.toLocaleString()} credits**`)
        .setFooter({ text: "Role shop purchases spend wallet credits." })],
      allowedMentions: { users: [] },
    });
  } catch (error) {
    logger.error({ err: error, guildId: guild.id, userId: message.author.id }, "Could not load user credits");
    await message.reply(replyEmbed("Credits unavailable", "I couldn't load your credit balance. Please try again."));
  }
}

export async function handleCreditTransferCommand(message: Message): Promise<void> {
  const guild = message.guild;
  if (!guild) return;

  const targetUser = message.mentions.users.first();
  const amountArgument = message.content.trim().split(/\s+/).find((value) => /^\d+$/.test(value));
  const amount = amountArgument ? Number(amountArgument) : NaN;
  if (!targetUser || targetUser.bot || !Number.isSafeInteger(amount) || amount < 1 || amount > MAX_CREDIT_BALANCE) {
    await message.reply({
      content: `Usage: \`!transfer @user <amount>\` (amount: 1–${MAX_CREDIT_BALANCE.toLocaleString()}).`,
      allowedMentions: { parse: [], repliedUser: false },
    });
    return;
  }
  if (targetUser.id === message.author.id) {
    await message.reply({ content: "You cannot transfer credits to yourself.", allowedMentions: { parse: [], repliedUser: false } });
    return;
  }

  const target = await guild.members.fetch(targetUser.id).catch(() => null);
  if (!target) {
    await message.reply({ content: "That user is not a member of this server.", allowedMentions: { parse: [], repliedUser: false } });
    return;
  }

  try {
    const result = await db.transaction(async (tx) => {
      await tx.insert(botMiningProfilesTable)
        .values([
          { guildId: guild.id, userId: message.author.id },
          { guildId: guild.id, userId: target.id },
        ])
        .onConflictDoNothing();
      const profiles = await tx.select()
        .from(botMiningProfilesTable)
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          inArray(botMiningProfilesTable.userId, [message.author.id, target.id]),
        ))
        .orderBy(asc(botMiningProfilesTable.userId))
        .for("update");
      const sender = profiles.find((profile) => profile.userId === message.author.id);
      const recipient = profiles.find((profile) => profile.userId === target.id);
      if (!sender || !recipient) throw new Error("Could not load credit profiles");
      if (sender.coins < amount) return { status: "insufficient" as const, balance: sender.coins };
      if (recipient.coins + amount > MAX_CREDIT_BALANCE) return { status: "maximum" as const };

      await tx.update(botMiningProfilesTable)
        .set({ coins: sender.coins - amount, updatedAt: new Date() })
        .where(and(eq(botMiningProfilesTable.guildId, guild.id), eq(botMiningProfilesTable.userId, sender.userId)));
      await tx.update(botMiningProfilesTable)
        .set({ coins: recipient.coins + amount, updatedAt: new Date() })
        .where(and(eq(botMiningProfilesTable.guildId, guild.id), eq(botMiningProfilesTable.userId, recipient.userId)));
      return { status: "transferred" as const, balance: sender.coins - amount };
    });

    if (result.status === "insufficient") {
      await message.reply({
        content: `You only have **${result.balance.toLocaleString()} credits**; you cannot transfer ${amount.toLocaleString()}.`,
        allowedMentions: { parse: [], repliedUser: false },
      });
      return;
    }
    if (result.status === "maximum") {
      await message.reply({ content: "That transfer would exceed the recipient's maximum credit balance.", allowedMentions: { parse: [], repliedUser: false } });
      return;
    }

    await message.reply({
      content: `✅ Transferred **${amount.toLocaleString()} credits** to <@${target.id}>. Your new balance: **${result.balance.toLocaleString()} credits**.`,
      allowedMentions: { users: [target.id] },
    });
  } catch (error) {
    logger.error({ err: error, guildId: guild.id, userId: message.author.id, targetUserId: target.id }, "Could not transfer credits");
    await message.reply({ content: "Could not transfer credits right now. Please try again.", allowedMentions: { parse: [], repliedUser: false } });
  }
}

export async function handleCreditLeaderboardCommand(message: Message): Promise<void> {
  const guild = message.guild;
  if (!guild) return;

  let currentPage = 0;
  let hasNextPage = false;

  const buildPage = async (page: number) => {
    const entries = await db.select({
      userId: botMiningProfilesTable.userId,
      credits: botMiningProfilesTable.coins,
    })
      .from(botMiningProfilesTable)
      .where(and(
        eq(botMiningProfilesTable.guildId, guild.id),
        gt(botMiningProfilesTable.coins, 0),
      ))
      .orderBy(desc(botMiningProfilesTable.coins), asc(botMiningProfilesTable.userId))
      .limit(CREDIT_LEADERBOARD_PAGE_SIZE + 1)
      .offset(page * CREDIT_LEADERBOARD_PAGE_SIZE);

    hasNextPage = entries.length > CREDIT_LEADERBOARD_PAGE_SIZE;
    const pageEntries = entries.slice(0, CREDIT_LEADERBOARD_PAGE_SIZE);
    const description = pageEntries.length > 0
      ? pageEntries.map((entry, index) =>
          `**${page * CREDIT_LEADERBOARD_PAGE_SIZE + index + 1}.** <@${entry.userId}> — **${entry.credits.toLocaleString()} credits**`,
        ).join("\n")
      : "No users have earned credits yet.";
    const components = pageEntries.length > 0
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId("credits-leaderboard:previous")
            .setLabel("Previous")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === 0),
          new ButtonBuilder()
            .setCustomId("credits-leaderboard:next")
            .setLabel("Next")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!hasNextPage),
        )]
      : [];

    return {
      embeds: [new EmbedBuilder()
        .setColor(EMBED_COLOR)
        .setTitle(`Credit leaderboard • Page ${page + 1}`)
        .setDescription(description)],
      components,
    };
  };

  try {
    const leaderboardMessage = await message.reply(await buildPage(currentPage));
    if (leaderboardMessage.components.length === 0) return;

    const collector = leaderboardMessage.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: 120_000,
    });
    collector.on("collect", async (interaction) => {
      if (interaction.user.id !== message.author.id) {
        await interaction.reply({ content: "Only the person who opened this leaderboard can change its page.", ephemeral: true });
        return;
      }
      currentPage += interaction.customId === "credits-leaderboard:next" ? 1 : -1;
      currentPage = Math.max(0, currentPage);
      await interaction.update(await buildPage(currentPage));
    });
    collector.on("end", async () => {
      await leaderboardMessage.edit({ components: [] }).catch(() => {});
    });
  } catch (error) {
    logger.error({ err: error, guildId: guild.id }, "Could not load the credits leaderboard");
    await message.reply(replyEmbed("Leaderboard unavailable", "I couldn't load the credits leaderboard. Please try again."));
  }
}

function parseRoleId(value: string | undefined): string | null {
  if (!value) return null;
  return /^<@&(\d{17,20})>$/.exec(value)?.[1] ?? (/^\d{17,20}$/.test(value) ? value : null);
}

async function canAssignRole(guild: Guild, role: Role): Promise<boolean> {
  if (role.id === guild.id || role.managed) return false;
  const botMember = await guild.members.fetchMe().catch(() => null);
  if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) return false;
  if (botMember.roles.highest.comparePositionTo(role) <= 0) return false;
  return true;
}

async function rollbackRolePurchase(
  guildId: string,
  userId: string,
  roleId: string,
  amount: number,
  previousExpiry: Date | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(botMiningProfilesTable).values({ guildId, userId }).onConflictDoNothing();
    const [profile] = await tx.select().from(botMiningProfilesTable)
      .where(and(eq(botMiningProfilesTable.guildId, guildId), eq(botMiningProfilesTable.userId, userId)))
      .for("update");
    if (!profile) throw new Error("Could not load player profile for shop refund");
    await tx.update(botMiningProfilesTable).set({
      coins: profile.coins + amount,
      updatedAt: new Date(),
    }).where(and(eq(botMiningProfilesTable.guildId, guildId), eq(botMiningProfilesTable.userId, userId)));
    if (previousExpiry) {
      await tx.insert(botTemporaryRolePurchasesTable)
        .values({ guildId, userId, roleId, expiresAt: previousExpiry })
        .onConflictDoUpdate({
          target: [
            botTemporaryRolePurchasesTable.guildId,
            botTemporaryRolePurchasesTable.userId,
            botTemporaryRolePurchasesTable.roleId,
          ],
          set: { expiresAt: previousExpiry },
        });
    } else {
      await tx.delete(botTemporaryRolePurchasesTable)
        .where(and(
          eq(botTemporaryRolePurchasesTable.guildId, guildId),
          eq(botTemporaryRolePurchasesTable.userId, userId),
          eq(botTemporaryRolePurchasesTable.roleId, roleId),
        ));
    }
  });
}

type ShopPurchaseResult =
  | { status: "purchased"; role: Role; price: number; balance: number; expiresAt: Date | null }
  | { status: "already-owned"; role: Role }
  | { status: "unassignable" }
  | { status: "unlisted" }
  | { status: "funds"; price: number; balance: number }
  | { status: "busy" }
  | { status: "assign-failed" };

async function purchaseShopRole(guild: Guild, member: GuildMember, role: Role): Promise<ShopPurchaseResult> {
  const lockKey = temporaryRolePurchaseKey(guild.id, member.id, role.id);
  if (temporaryRoleLocks.has(lockKey)) return { status: "busy" };
  temporaryRoleLocks.add(lockKey);
  try {
    const alreadyHasRole = member.roles.cache.has(role.id);
    if (!alreadyHasRole && !(await canAssignRole(guild, role))) return { status: "unassignable" };

    const purchase = await db.transaction(async (tx) => {
      const [listing] = await tx.select().from(botRoleShopTable)
        .where(and(eq(botRoleShopTable.guildId, guild.id), eq(botRoleShopTable.roleId, role.id)))
        .limit(1);
      if (!listing) return { status: "unlisted" as const };

      const [previousPurchase] = await tx.select({ expiresAt: botTemporaryRolePurchasesTable.expiresAt })
        .from(botTemporaryRolePurchasesTable)
        .where(and(
          eq(botTemporaryRolePurchasesTable.guildId, guild.id),
          eq(botTemporaryRolePurchasesTable.userId, member.id),
          eq(botTemporaryRolePurchasesTable.roleId, role.id),
        ))
        .for("update")
        .limit(1);
      if (alreadyHasRole && (!listing.durationSeconds || !previousPurchase)) {
        return { status: "already-owned" as const, role };
      }

      await tx.insert(botMiningProfilesTable).values({ guildId: guild.id, userId: member.id }).onConflictDoNothing();
      const [profile] = await tx.select().from(botMiningProfilesTable)
        .where(and(eq(botMiningProfilesTable.guildId, guild.id), eq(botMiningProfilesTable.userId, member.id)))
        .for("update");
      if (!profile) throw new Error("Could not load player economy profile");
      if (profile.coins < listing.price) {
        return { status: "funds" as const, price: listing.price, balance: profile.coins };
      }

      const now = new Date();
      const expiresAt = listing.durationSeconds
        ? new Date(Math.max(previousPurchase?.expiresAt.getTime() ?? now.getTime(), now.getTime()) + listing.durationSeconds * 1000)
        : null;
      await tx.update(botMiningProfilesTable).set({
        coins: profile.coins - listing.price,
        updatedAt: now,
      }).where(and(eq(botMiningProfilesTable.guildId, guild.id), eq(botMiningProfilesTable.userId, member.id)));

      if (expiresAt) {
        await tx.insert(botTemporaryRolePurchasesTable)
          .values({ guildId: guild.id, userId: member.id, roleId: role.id, expiresAt })
          .onConflictDoUpdate({
            target: [
              botTemporaryRolePurchasesTable.guildId,
              botTemporaryRolePurchasesTable.userId,
              botTemporaryRolePurchasesTable.roleId,
            ],
            set: { expiresAt },
          });
      } else {
        await tx.delete(botTemporaryRolePurchasesTable)
          .where(and(
            eq(botTemporaryRolePurchasesTable.guildId, guild.id),
            eq(botTemporaryRolePurchasesTable.userId, member.id),
            eq(botTemporaryRolePurchasesTable.roleId, role.id),
          ));
      }

      return {
        status: "charged" as const,
        price: listing.price,
        balance: profile.coins - listing.price,
        expiresAt,
        previousExpiry: previousPurchase?.expiresAt ?? null,
        alreadyHasRole,
      };
    });

    if (purchase.status !== "charged") return purchase;

    if (!purchase.alreadyHasRole) {
      try {
        await member.roles.add(role, "Purchased from the server role shop");
      } catch (err) {
        logger.error({ err, guildId: guild.id, userId: member.id, roleId: role.id }, "Could not assign shop role; refunding purchase");
        const refreshed = await guild.members.fetch({ user: member.id, force: true }).catch(() => null);
        if (refreshed?.roles.cache.has(role.id)) {
          return {
            status: "purchased",
            role,
            price: purchase.price,
            balance: purchase.balance,
            expiresAt: purchase.expiresAt,
          };
        }
        await rollbackRolePurchase(guild.id, member.id, role.id, purchase.price, purchase.previousExpiry).catch((refundErr) => {
          logger.error({ err: refundErr, guildId: guild.id, userId: member.id, roleId: role.id }, "Could not roll back failed role purchase");
        });
        return { status: "assign-failed" };
      }
    }

    return {
      status: "purchased",
      role,
      price: purchase.price,
      balance: purchase.balance,
      expiresAt: purchase.expiresAt,
    };
  } finally {
    temporaryRoleLocks.delete(lockKey);
  }
}

function purchaseResultMessage(result: ShopPurchaseResult): { title: string; description: string } {
  switch (result.status) {
    case "purchased":
      return {
        title: "Role purchased",
        description: `You bought ${result.role} for **${result.price.toLocaleString()} credits**.${result.expiresAt ? ` It expires <t:${Math.floor(result.expiresAt.getTime() / 1000)}:R>.` : ""}\nRemaining balance: **${result.balance.toLocaleString()} credits**.`,
      };
    case "already-owned":
      return { title: "Role shop", description: `You already have ${result.role}.` };
    case "unassignable":
      return {
        title: "Role shop",
        description: "I can't assign this role. A server admin must give me **Manage Roles** and move my highest role above it. Managed/integration roles can't be assigned by bots.",
      };
    case "unlisted":
      return { title: "Role shop", description: "That role is not currently for sale." };
    case "funds":
      return {
        title: "Insufficient credits",
        description: `This role costs **${result.price.toLocaleString()} credits**. Your balance is **${result.balance.toLocaleString()} credits**.`,
      };
    case "busy":
      return { title: "Purchase in progress", description: "That role purchase is already being processed. Try again in a moment." };
    case "assign-failed":
      return {
        title: "Purchase failed",
        description: "I couldn't assign that role. If the purchase was not applied, your credits were refunded.",
      };
  }
}

export async function handleRoleShopCommand(message: Message, args: string[]): Promise<void> {
  const guild = message.guild;
  if (!guild) return;

  const subcommand = args[0]?.toLowerCase() ?? "list";
  const member = message.member ?? await guild.members.fetch(message.author.id).catch(() => null);
  if (!member) return;

  try {
    if (subcommand === "add" || subcommand === "set") {
      if (!member.permissions.has(PermissionFlagsBits.ManageGuild) && !member.permissions.has(PermissionFlagsBits.Administrator)) {
        await message.reply(replyEmbed("Role shop", "You need **Manage Server** permission to configure the shop."));
        return;
      }

      const roleId = message.mentions.roles.first()?.id ?? parseRoleId(args[1]);
      const role = roleId ? await guild.roles.fetch(roleId).catch(() => null) : null;
      const price = /^\d+$/.test(args[2] ?? "") ? Number.parseInt(args[2]!, 10) : 0;
      const durationSeconds = args[3] === undefined ? null : parseRoleDuration(args[3]);
      if (!role || !Number.isSafeInteger(price) || price < 1 || price > MAX_ROLE_PRICE) {
        await message.reply("Usage: `!shop add @role <price> [duration]` (example: `!shop add @VIP 50000 12h`).");
        return;
      }
      if (args[3] !== undefined && durationSeconds === null) {
        await message.reply("Use a temporary duration like `30m`, `12h`, or `7d` (maximum 365 days).");
        return;
      }
      if (!(await canAssignRole(guild, role))) {
        await message.reply(replyEmbed("Role shop", "I or you cannot manage that role. Check Manage Roles permission and role hierarchy."));
        return;
      }

      await db.insert(botRoleShopTable)
        .values({ guildId: guild.id, roleId: role.id, price, durationSeconds, configuredBy: message.author.id })
        .onConflictDoUpdate({
          target: [botRoleShopTable.guildId, botRoleShopTable.roleId],
          set: { price, durationSeconds, configuredBy: message.author.id, updatedAt: new Date() },
        });
      const durationText = durationSeconds ? ` for **${formatRoleDuration(durationSeconds)}**` : " permanently";
      await message.reply(replyEmbed("Role added", `${role} is now available in the shop for **${price.toLocaleString()} credits**${durationText}.`));
      return;
    }

    if (subcommand === "edit" || subcommand === "price") {
      if (!member.permissions.has(PermissionFlagsBits.ManageGuild) && !member.permissions.has(PermissionFlagsBits.Administrator)) {
        await message.reply(replyEmbed("Role shop", "You need **Manage Server** permission to edit shop prices."));
        return;
      }

      const roleId = message.mentions.roles.first()?.id ?? parseRoleId(args[1]);
      const role = roleId ? await guild.roles.fetch(roleId).catch(() => null) : null;
      const price = /^\d+$/.test(args[2] ?? "") ? Number.parseInt(args[2]!, 10) : 0;
      if (!role || !Number.isSafeInteger(price) || price < 1 || price > MAX_ROLE_PRICE) {
        await message.reply("Usage: `!shop edit @role <new-price> [duration|permanent]` (example: `!shop edit @VIP 75000 12h`).");
        return;
      }
      const durationSpecified = args[3] !== undefined;
      const durationArgument = args[3]?.toLowerCase();
      const durationSeconds = durationArgument === "permanent"
        ? null
        : durationSpecified ? parseRoleDuration(durationArgument) : undefined;
      if (durationSpecified && durationArgument !== "permanent" && durationSeconds === null) {
        await message.reply("Use a duration like `30m`, `12h`, or `7d`, or `permanent` (maximum 365 days).");
        return;
      }
      if (!(await canAssignRole(guild, role))) {
        await message.reply(replyEmbed("Role shop", "I or you cannot manage that role. Check Manage Roles permission and role hierarchy."));
        return;
      }

      const updated = await db.update(botRoleShopTable)
        .set({
          price,
          ...(durationSpecified ? { durationSeconds } : {}),
          configuredBy: message.author.id,
          updatedAt: new Date(),
        })
        .where(and(eq(botRoleShopTable.guildId, guild.id), eq(botRoleShopTable.roleId, role.id)))
        .returning({ roleId: botRoleShopTable.roleId, durationSeconds: botRoleShopTable.durationSeconds });
      if (updated.length === 0) {
        await message.reply(replyEmbed("Role shop", `${role} isn't listed yet. Add it with \`!shop add @role <price> [duration]\`.`));
        return;
      }
      const durationText = updated[0]?.durationSeconds
        ? ` for **${formatRoleDuration(updated[0].durationSeconds)}**`
        : durationSpecified ? " permanently" : "";
      await message.reply(replyEmbed("Role listing updated", `${role} now costs **${price.toLocaleString()} credits**${durationText}.`));
      return;
    }

    if (subcommand === "remove" || subcommand === "delete") {
      if (!member.permissions.has(PermissionFlagsBits.ManageGuild) && !member.permissions.has(PermissionFlagsBits.Administrator)) {
        await message.reply(replyEmbed("Role shop", "You need **Manage Server** permission to configure the shop."));
        return;
      }
      const roleId = message.mentions.roles.first()?.id ?? parseRoleId(args[1]);
      if (!roleId) {
        await message.reply("Usage: `!shop remove @role`.");
        return;
      }
      const removed = await db.delete(botRoleShopTable)
        .where(and(eq(botRoleShopTable.guildId, guild.id), eq(botRoleShopTable.roleId, roleId)))
        .returning({ roleId: botRoleShopTable.roleId });
      await message.reply(removed.length
        ? replyEmbed("Role removed", `Removed <@&${roleId}> from the role shop. Existing temporary purchases still expire on schedule.`)
        : replyEmbed("Role shop", "That role is not listed in the shop."));
      return;
    }

    if (subcommand === "list" || subcommand === "status") {
      const listings = await db.select().from(botRoleShopTable)
        .where(eq(botRoleShopTable.guildId, guild.id))
        .orderBy(asc(botRoleShopTable.price));
      const roles = await Promise.all(listings.map(async (listing) => ({
        listing,
        role: guild.roles.cache.get(listing.roleId) ?? await guild.roles.fetch(listing.roleId).catch(() => null),
      })));
      if (roles.length === 0) {
        await message.reply(replyEmbed("Server role shop", "No roles are listed yet. An admin can add one with `!shop add @role <price> [duration]`."));
        return;
      }

      const pageCount = Math.ceil(roles.length / ROLES_PER_PAGE);
      let currentPage = 0;
      let selectedRoleId: string | null = null;
      const buildPage = (page: number, selectedId = selectedRoleId) => {
        const start = page * ROLES_PER_PAGE;
        const pageRoles = roles.slice(start, start + ROLES_PER_PAGE);
        const lines = pageRoles.map(({ listing, role }, index) =>
          `**${start + index + 1}.** ${role ? `${role}` : `Deleted role (${listing.roleId})`} — **${listing.price.toLocaleString()} credits**${listing.durationSeconds ? ` · ${formatRoleDuration(listing.durationSeconds)}` : ""}`,
        );
        const selectableRoles = pageRoles.filter((entry): entry is typeof entry & { role: Role } => entry.role !== null);
        const isSelectedRoleOnPage = selectableRoles.some(({ role }) => role.id === selectedId);
        const components: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[] = [];
        if (selectableRoles.length > 0) {
          components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId("role-shop:select")
              .setPlaceholder("Choose a role to purchase")
              .addOptions(selectableRoles.map(({ listing, role }) => ({
                label: role.name.slice(0, 100),
                description: `${listing.price.toLocaleString()} credits`.slice(0, 100),
                value: role.id,
                default: role.id === selectedId,
              }))),
          ));
        }
        components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId("role-shop:purchase")
            .setLabel("Purchase selected role")
            .setStyle(ButtonStyle.Success)
            .setDisabled(!isSelectedRoleOnPage),
        ));
        if (pageCount > 1) {
          components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId("role-shop:previous").setLabel("Previous").setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
            new ButtonBuilder().setCustomId("role-shop:next").setLabel("Next").setStyle(ButtonStyle.Secondary).setDisabled(page === pageCount - 1),
          ));
        }
        const shopEmbed = new EmbedBuilder()
          .setColor(EMBED_COLOR)
          .setTitle(`Server role shop • ${page + 1}/${pageCount}`)
          .setDescription(`${lines.join("\n")}\n\nChoose a role below, then select **Purchase selected role**.`);
        return { embeds: [shopEmbed], components };
      };

      const shopMessage = await message.reply(buildPage(currentPage));
      let purchaseInProgress = false;
      const collector = shopMessage.createMessageComponentCollector({ time: 120_000 });
      collector.on("collect", async (interaction) => {
        if (interaction.user.id !== message.author.id) {
          await interaction.reply({ content: "Only the person who opened this shop can use its controls.", ephemeral: true });
          return;
        }
        if (interaction.isStringSelectMenu() && interaction.customId === "role-shop:select") {
          selectedRoleId = interaction.values[0] ?? null;
          await interaction.update(buildPage(currentPage, selectedRoleId));
          return;
        }
        if (!interaction.isButton()) return;
        if (interaction.customId === "role-shop:previous" || interaction.customId === "role-shop:next") {
          currentPage += interaction.customId === "role-shop:next" ? 1 : -1;
          currentPage = Math.max(0, Math.min(pageCount - 1, currentPage));
          selectedRoleId = null;
          await interaction.update(buildPage(currentPage));
          return;
        }
        if (interaction.customId !== "role-shop:purchase") return;
        if (purchaseInProgress) {
          await interaction.reply({ content: "A purchase is already being processed.", ephemeral: true });
          return;
        }
        const selected = roles.find(({ listing }) => listing.roleId === selectedRoleId);
        if (!selected?.role) {
          await interaction.reply({ content: "Choose an available role from this shop page first.", ephemeral: true });
          return;
        }
        purchaseInProgress = true;
        let interactionDeferred = false;
        try {
          await interaction.deferReply({ ephemeral: true });
          interactionDeferred = true;
          const result = await purchaseShopRole(guild, member, selected.role);
          const response = purchaseResultMessage(result);
          await interaction.editReply(replyEmbed(response.title, response.description));
          if (result.status === "purchased") collector.stop("purchased");
        } catch (err) {
          logger.error({ err, guildId: guild.id, userId: member.id, roleId: selected.role.id }, "Role shop button purchase failed");
          const response = interactionDeferred
            ? interaction.editReply(replyEmbed("Purchase failed", "The purchase couldn't be completed. Please try again."))
            : interaction.reply({ ...replyEmbed("Purchase failed", "The purchase couldn't be completed. Please try again."), ephemeral: true });
          await response.catch((responseErr: unknown) => {
            logger.error({ err: responseErr, guildId: guild.id, userId: member.id }, "Could not report shop button purchase failure");
          });
        } finally {
          purchaseInProgress = false;
        }
      });
      collector.on("end", async () => {
        await shopMessage.edit({ components: [] }).catch(() => {});
      });
      return;
    }

    await message.reply({
      embeds: [new EmbedBuilder().setColor(EMBED_COLOR).setTitle("Role shop commands").setDescription([
        "`!shop` — choose a listed role and purchase it with the button",
        "`!shop add @role <price> [duration]` — add a listing; omit duration for permanent or use `12h` (Manage Server)",
        "`!shop edit @role <price> [duration|permanent]` — edit price/duration; omit duration to keep its current setting (Manage Server)",
        "`!shop remove @role` — remove a listing (Manage Server)",
      ].join("\n"))],
    });
  } catch (err) {
    logger.error({ err, guildId: guild.id, userId: message.author.id, subcommand }, "Role shop command failed");
    await message.reply(replyEmbed("Role shop error", "The shop couldn't complete that command. Please try again.")).catch(() => {});
  }
}

async function expireDueTemporaryRoles(client: Client): Promise<void> {
  const now = new Date();
  const duePurchases = await db.select()
    .from(botTemporaryRolePurchasesTable)
    .where(lte(botTemporaryRolePurchasesTable.expiresAt, now))
    .limit(100);

  for (const purchase of duePurchases) {
    const lockKey = temporaryRolePurchaseKey(purchase.guildId, purchase.userId, purchase.roleId);
    if (temporaryRoleLocks.has(lockKey)) continue;
    temporaryRoleLocks.add(lockKey);
    try {
      const [currentPurchase] = await db.select({ expiresAt: botTemporaryRolePurchasesTable.expiresAt })
        .from(botTemporaryRolePurchasesTable)
        .where(and(
          eq(botTemporaryRolePurchasesTable.guildId, purchase.guildId),
          eq(botTemporaryRolePurchasesTable.userId, purchase.userId),
          eq(botTemporaryRolePurchasesTable.roleId, purchase.roleId),
          lte(botTemporaryRolePurchasesTable.expiresAt, new Date()),
        ))
        .limit(1);
      if (!currentPurchase) continue;

      const guild = client.guilds.cache.get(purchase.guildId);
      if (!guild) continue;

      let member: GuildMember;
      try {
        member = await guild.members.fetch(purchase.userId);
      } catch (err) {
        if (typeof err === "object" && err !== null && "code" in err && err.code === 10007) {
          await db.delete(botTemporaryRolePurchasesTable)
            .where(and(
              eq(botTemporaryRolePurchasesTable.guildId, purchase.guildId),
              eq(botTemporaryRolePurchasesTable.userId, purchase.userId),
              eq(botTemporaryRolePurchasesTable.roleId, purchase.roleId),
              lte(botTemporaryRolePurchasesTable.expiresAt, new Date()),
            ));
          continue;
        }
        logger.error(
          { err, guildId: purchase.guildId, userId: purchase.userId, roleId: purchase.roleId },
          "Could not fetch member to expire temporary shop role",
        );
        continue;
      }

      if (member.roles.cache.has(purchase.roleId)) {
        await member.roles.remove(purchase.roleId, "Temporary role shop purchase expired");
      }
      await db.delete(botTemporaryRolePurchasesTable)
        .where(and(
          eq(botTemporaryRolePurchasesTable.guildId, purchase.guildId),
          eq(botTemporaryRolePurchasesTable.userId, purchase.userId),
          eq(botTemporaryRolePurchasesTable.roleId, purchase.roleId),
          lte(botTemporaryRolePurchasesTable.expiresAt, new Date()),
        ));
    } catch (err) {
      logger.error(
        { err, guildId: purchase.guildId, userId: purchase.userId, roleId: purchase.roleId },
        "Could not expire temporary shop role",
      );
    } finally {
      temporaryRoleLocks.delete(lockKey);
    }
  }
}

export function startTemporaryRoleExpiryScheduler(client: Client): void {
  if (temporaryRoleExpiryScheduler) return;
  temporaryRoleExpiryScheduler = setInterval(() => {
    void expireDueTemporaryRoles(client).catch((err) => {
      logger.error({ err }, "Temporary shop role expiry sweep failed");
    });
  }, TEMP_ROLE_EXPIRY_INTERVAL_MS);
  temporaryRoleExpiryScheduler.unref();
  void expireDueTemporaryRoles(client).catch((err) => {
    logger.error({ err }, "Initial temporary shop role expiry sweep failed");
  });
}
