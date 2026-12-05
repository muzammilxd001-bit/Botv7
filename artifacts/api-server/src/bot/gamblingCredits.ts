import { and, eq } from "drizzle-orm";
import { type Message } from "discord.js";
import { botMiningProfilesTable, db } from "@workspace/db";
import { logger } from "../lib/logger";

const MAX_CREDIT_BALANCE = 2_147_483_647;

export async function handleGamblingCreditsCommand(message: Message): Promise<void> {
  const guild = message.guild;
  if (!guild) return;

  const [, actionArgument, amountArgument, extraArgument] = message.content.trim().split(/\s+/);
  const action = actionArgument?.toLowerCase();
  let parsedAmount: number | "all" | null = null;
  if (
    extraArgument ||
    (action && action !== "status" && action !== "deposit" && action !== "withdraw") ||
    (action !== "deposit" && action !== "withdraw" && amountArgument !== undefined)
  ) {
    await message.reply("Usage: `!gamblingcredits`, `!gamblingcredits deposit <amount|all>`, or `!gamblingcredits withdraw <amount|all>`.");
    return;
  }
  if (action === "deposit" || action === "withdraw") {
    parsedAmount = amountArgument?.toLowerCase() === "all"
      ? "all"
      : /^\d+$/.test(amountArgument ?? "") ? Number(amountArgument) : null;
    if (parsedAmount === null || (typeof parsedAmount === "number" &&
      (!Number.isSafeInteger(parsedAmount) || parsedAmount < 1 || parsedAmount > MAX_CREDIT_BALANCE))) {
      await message.reply("Enter a positive whole number of credits or `all`.");
      return;
    }
  }

  try {
    const result = await db.transaction(async (tx) => {
      await tx.insert(botMiningProfilesTable)
        .values({ guildId: guild.id, userId: message.author.id })
        .onConflictDoNothing();
      const [profile] = await tx.select({
        credits: botMiningProfilesTable.coins,
        gamblingCredits: botMiningProfilesTable.gamblingCoins,
      })
        .from(botMiningProfilesTable)
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          eq(botMiningProfilesTable.userId, message.author.id),
        ))
        .for("update");
      if (!profile) throw new Error("Could not load gambling credit profile");

      if (action !== "deposit" && action !== "withdraw") {
        return {
          status: "balance" as const,
          credits: profile.credits,
          gamblingCredits: profile.gamblingCredits,
        };
      }

      const depositing = action === "deposit";
      const sourceBalance = depositing ? profile.credits : profile.gamblingCredits;
      const destinationBalance = depositing ? profile.gamblingCredits : profile.credits;
      const requestedAmount = parsedAmount ?? 0;
      const transferAmount = requestedAmount === "all"
        ? Math.min(sourceBalance, MAX_CREDIT_BALANCE - destinationBalance)
        : requestedAmount;

      if (sourceBalance < 1) return { status: "empty" as const, depositing };
      if (transferAmount < 1 || transferAmount > MAX_CREDIT_BALANCE - destinationBalance) {
        return { status: "maximum" as const };
      }
      if (sourceBalance < transferAmount) return { status: "insufficient" as const, sourceBalance, depositing };

      const credits = depositing ? profile.credits - transferAmount : profile.credits + transferAmount;
      const gamblingCredits = depositing
        ? profile.gamblingCredits + transferAmount
        : profile.gamblingCredits - transferAmount;
      await tx.update(botMiningProfilesTable)
        .set({ coins: credits, gamblingCoins: gamblingCredits, updatedAt: new Date() })
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          eq(botMiningProfilesTable.userId, message.author.id),
        ));
      return { status: "transferred" as const, credits, gamblingCredits, transferAmount, depositing };
    });

    if (result.status === "balance") {
      await message.reply(
        `💳 Normal credits: **${result.credits.toLocaleString()}**\n🎰 Gambling credits: **${result.gamblingCredits.toLocaleString()}**\n` +
        "Betting games use gambling credits only. Use `!gamblingcredits deposit <amount|all>` to move normal credits into the gambling wallet.",
      );
    } else if (result.status === "insufficient") {
      await message.reply(`You only have **${result.sourceBalance.toLocaleString()} credits** in your ${result.depositing ? "normal wallet" : "gambling wallet"}.`);
    } else if (result.status === "empty") {
      await message.reply(`There are no credits available to ${result.depositing ? "deposit" : "withdraw"}${result.depositing ? " from your normal wallet" : " from your gambling wallet"}.`);
    } else if (result.status === "maximum") {
      await message.reply("The destination wallet is already at its maximum credit limit.");
    } else {
      await message.reply(
        `✅ ${result.depositing ? "Moved to gambling wallet" : "Moved to normal wallet"}: **${result.transferAmount.toLocaleString()} credits**.\n` +
        `💳 Normal: **${result.credits.toLocaleString()}** · 🎰 Gambling: **${result.gamblingCredits.toLocaleString()}**`,
      );
    }
  } catch (error) {
    logger.error({ err: error, guildId: guild.id, userId: message.author.id }, "Could not process gambling credit transfer");
    await message.reply("❌ Could not process your gambling credit command right now. Please try again.");
  }
}
