import { randomInt, randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  MessageFlags,
  SeparatorSpacingSize,
  type ContainerComponentData,
  type ButtonInteraction,
  type Message,
} from "discord.js";
import { and, eq } from "drizzle-orm";
import { botMiningProfilesTable, db } from "@workspace/db";
import { logger } from "../lib/logger";
import { requireGamblingChannel } from "./gamblingChannel";

const BOARD_SIZE = 9;
const BOARD_ROWS = 3;
const BOARD_COLUMNS = 3;
const DEFAULT_MINES = 3;
const MIN_MINES = 1;
const MAX_MINES = BOARD_SIZE - 1;
const MIN_BET = 1;
const MAX_BET = 250_000;
const MAX_CREDIT_BALANCE = 2_147_483_647;
const MINES_GAME_TIMEOUT_MS = 2 * 60_000;
const MINES_RETURN_RATE = 0.97;
const CREDITS_EMOJI = "<:16:1553581538074038372>";

interface MinesGame {
  id: string;
  guildId: string;
  userId: string;
  bet: number;
  mineCount: number;
  mines: Set<number>;
  revealed: Set<number>;
  message?: Message;
  stopCollector?: () => void;
  finished: boolean;
  busy: boolean;
  expired: boolean;
}

const activeGames = new Map<string, MinesGame>();

function gameKey(guildId: string, userId: string): string {
  return `${guildId}:${userId}`;
}

function parsePositiveInteger(value: string | undefined): number | null {
  if (!/^\d+$/.test(value ?? "")) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function selectMines(count: number): Set<number> {
  const mines = new Set<number>();
  while (mines.size < count) mines.add(randomInt(BOARD_SIZE));
  return mines;
}

export function minesNoticeEmbed(description: string): EmbedBuilder {
  return new EmbedBuilder().setColor(0xed4245).setDescription(description);
}

function calculatePayout(game: MinesGame, opened = game.revealed.size): number {
  let multiplier = 1;
  for (let index = 0; index < opened; index++) {
    multiplier *= (BOARD_SIZE - index) / (BOARD_SIZE - game.mineCount - index);
  }
  return Math.floor(game.bet * multiplier * MINES_RETURN_RATE);
}

function boardComponents(game: MinesGame, disabled = false, revealAll = false): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let rowIndex = 0; rowIndex < BOARD_ROWS; rowIndex++) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (let columnIndex = 0; columnIndex < BOARD_COLUMNS; columnIndex++) {
      const tile = rowIndex * BOARD_COLUMNS + columnIndex;
      const revealed = game.revealed.has(tile) || revealAll;
      const mined = game.mines.has(tile);
      const button = new ButtonBuilder()
        .setCustomId(`mines:${game.id}:tile:${tile}`)
        .setDisabled(disabled || revealed);

      if (revealed && mined) {
        button.setEmoji("💣").setStyle(ButtonStyle.Danger);
      } else if (revealed) {
        button.setEmoji("💎").setStyle(ButtonStyle.Success);
      } else {
        button.setLabel("?").setStyle(ButtonStyle.Secondary);
      }

      row.addComponents(button);
    }

    rows.push(row);
  }
  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`mines:${game.id}:cashout`)
        .setLabel("Cash Out")
        .setStyle(ButtonStyle.Success)
        .setDisabled(disabled || game.revealed.size === 0),
    ),
  );
  return rows;
}

function gameContainer(game: MinesGame, status?: string, disabled = false, revealAll = false): ContainerComponentData {
  const cashOut = game.revealed.size > 0 ? calculatePayout(game) : game.bet;
  const next = !game.finished && game.revealed.size < BOARD_SIZE - game.mineCount
    ? `${CREDITS_EMOJI} ${calculatePayout(game, game.revealed.size + 1).toLocaleString()}`
    : "—";
  const rows = boardComponents(game, disabled, revealAll);
  const cashOutRow = rows.pop();
  if (!cashOutRow) throw new Error("Mines cash-out row is unavailable");

  const color = status?.startsWith("💥") ? 0xed4245 : status ? 0x57f287 : 0x5865f2;
  const stats = [
    `**Bet** ${CREDITS_EMOJI} ${game.bet.toLocaleString()}  •  **Mines** 💣 ${game.mineCount}`,
    `**Cash Out** ${CREDITS_EMOJI} ${cashOut.toLocaleString()}  •  **Next** ${next}`,
  ];
  if (status) stats.push(status);
  else if (!game.finished) stats.push("Pick a tile to increase your cash-out.");

  return {
    type: ComponentType.Container,
    accentColor: color,
    components: [
      { type: ComponentType.TextDisplay, content: `💣 <@${game.userId}> started a mines game.` },
      { type: ComponentType.TextDisplay, content: stats.join("\n") },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      ...rows.map((row) => row.toJSON()),
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      cashOutRow.toJSON(),
    ],
  };
}

async function settleWager(game: MinesGame, requestedPayout: number): Promise<number> {
  return db.transaction(async (tx) => {
    const [profile] = await tx.select({ coins: botMiningProfilesTable.gamblingCoins })
      .from(botMiningProfilesTable)
      .where(and(
        eq(botMiningProfilesTable.guildId, game.guildId),
        eq(botMiningProfilesTable.userId, game.userId),
      ))
      .for("update");
    if (!profile) throw new Error("Could not load Mines credit profile for settlement");

    const payout = Math.min(requestedPayout, MAX_CREDIT_BALANCE - profile.coins);
    await tx.update(botMiningProfilesTable)
      .set({ gamblingCoins: profile.coins + payout, updatedAt: new Date() })
      .where(and(
        eq(botMiningProfilesTable.guildId, game.guildId),
        eq(botMiningProfilesTable.userId, game.userId),
      ));
    return payout;
  });
}

async function finishGame(game: MinesGame, status: string, revealAll = true): Promise<void> {
  game.finished = true;
  activeGames.delete(gameKey(game.guildId, game.userId));
  try {
    await game.message?.edit({
      flags: MessageFlags.IsComponentsV2,
      components: [gameContainer(game, status, true, revealAll)],
    });
  } finally {
    game.stopCollector?.();
  }
}

async function cashOutGame(game: MinesGame): Promise<number> {
  if (game.finished) throw new Error("Cannot cash out a completed Mines game");
  if (game.busy) throw new Error("Mines game is currently processing another move");
  game.busy = true;
  try {
    const requestedPayout = game.revealed.size > 0 ? calculatePayout(game) : game.bet;
    const payout = await settleWager(game, requestedPayout);
    await finishGame(game, `✅ Cashed out **${CREDITS_EMOJI} ${payout.toLocaleString()} credits**.`);
    return payout;
  } finally {
    game.busy = false;
  }
}

async function expireGame(game: MinesGame): Promise<void> {
  if (game.finished || game.busy) return;
  game.busy = true;
  const payout = game.revealed.size > 0 ? calculatePayout(game) : game.bet;
  try {
    const settledPayout = await settleWager(game, payout);
    await finishGame(game, `⌛ Game expired. Auto-cashed out **${CREDITS_EMOJI} ${settledPayout.toLocaleString()} credits**.`);
  } finally {
    game.busy = false;
  }
}

async function handleMinesInteraction(game: MinesGame, interaction: ButtonInteraction): Promise<void> {
  if (interaction.user.id !== game.userId) {
    await interaction.reply({ embeds: [minesNoticeEmbed("This Mines board belongs to another player.")], ephemeral: true });
    return;
  }
  if (game.finished || game.busy) {
    await interaction.reply({ embeds: [minesNoticeEmbed("This Mines game is already being updated.")], ephemeral: true });
    return;
  }

  game.busy = true;
  try {
    await interaction.deferUpdate();
    const action = interaction.customId.slice(`mines:${game.id}:`.length);
    if (action === "cashout") {
      const requestedPayout = game.revealed.size > 0 ? calculatePayout(game) : game.bet;
      const payout = await settleWager(game, requestedPayout);
      await finishGame(game, `✅ Cashed out **${CREDITS_EMOJI} ${payout.toLocaleString()} credits**.`);
      return;
    }

    if (game.revealed.size === BOARD_SIZE - game.mineCount) {
      const payout = await settleWager(game, calculatePayout(game));
      await finishGame(game, `🎉 You cleared every safe tile and won **${CREDITS_EMOJI} ${payout.toLocaleString()} credits**.`);
      return;
    }
    const tile = Number(action.slice("tile:".length));
    if (!Number.isInteger(tile) || tile < 0 || tile >= BOARD_SIZE || game.revealed.has(tile)) return;

    if (game.mines.has(tile)) {
      await finishGame(game, "💥 You hit a mine and lost your wager.", true);
      return;
    }

    game.revealed.add(tile);
    if (game.revealed.size === BOARD_SIZE - game.mineCount) {
      const payout = await settleWager(game, calculatePayout(game));
      await finishGame(game, `🎉 You cleared every safe tile and won **${CREDITS_EMOJI} ${payout.toLocaleString()} credits**.`);
      return;
    }

    const gameMessage = game.message;
    if (!gameMessage) throw new Error("Mines game message is unavailable");
    await gameMessage.edit({
      flags: MessageFlags.IsComponentsV2,
      components: [gameContainer(game)],
    });
  } finally {
    game.busy = false;
    if (game.expired && !game.finished) await expireGame(game);
  }
}

export async function handleMinesCommand(message: Message, args: string[] = message.content.trim().split(/\s+/).slice(1)): Promise<void> {
  const guild = message.guild;
  if (!guild) return;

  if (args[0]?.toLowerCase() === "help") {
    await message.reply({
      embeds: [new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("💣 Mines Help")
        .setDescription("Play a 3×3 board with 1–8 mines (default 3). Open safe tiles to raise your cash-out; use the board's **Cash out** button or `!mines cashout` to collect. Hit a mine and lose your wager.")
        .addFields(
          { name: "Bet", value: "`!mines <amount> [mine-count]` or `!mine <amount> [mine-count]` (1–250,000 gambling credits)." },
          { name: "All in", value: "`!mines all` wagers your full gambling wallet balance. Add a mine count with `!mines all 5`." },
          { name: "Gambling wallet", value: "Check it with `!gamblingcredits`; move normal credits in with `!gamblingcredits deposit <amount|all>`." },
        )],
    });
    return;
  }

  if (!(await requireGamblingChannel(message))) return;
  const key = gameKey(guild.id, message.author.id);
  const activeGame = activeGames.get(key);
  if (args[0]?.toLowerCase() === "cashout") {
    if (!activeGame) {
      await message.reply({ embeds: [minesNoticeEmbed("You don't have an active Mines game to cash out.")] });
      return;
    }
    await cashOutGame(activeGame);
    return;
  }

  const allIn = args[0]?.toLowerCase() === "all";
  const bet = allIn ? null : parsePositiveInteger(args[0]);
  const mineCount = args[1] === undefined ? DEFAULT_MINES : parsePositiveInteger(args[1]);
  if ((!allIn && (bet === null || bet < MIN_BET || bet > MAX_BET)) || mineCount === null || mineCount < MIN_MINES || mineCount > MAX_MINES) {
    await message.reply({ embeds: [minesNoticeEmbed(`Usage: \`!mines <bet|all> [mine-count]\` (bet: ${MIN_BET.toLocaleString()}–${MAX_BET.toLocaleString()} or all, mines: ${MIN_MINES}–${MAX_MINES}; default ${DEFAULT_MINES}).`)] });
    return;
  }
  if (activeGame) {
    await message.reply({ embeds: [minesNoticeEmbed("You already have an active Mines game. Finish it before starting another.")] });
    return;
  }
  const game: MinesGame = {
    id: randomUUID(),
    guildId: guild.id,
    userId: message.author.id,
    bet: bet ?? 0,
    mineCount,
    mines: selectMines(mineCount),
    revealed: new Set(),
    finished: false,
    busy: false,
    expired: false,
  };
  activeGames.set(key, game);

  try {
    const result = await db.transaction(async (tx) => {
      await tx.insert(botMiningProfilesTable)
        .values({ guildId: guild.id, userId: message.author.id })
        .onConflictDoNothing();
      const [profile] = await tx.select({ coins: botMiningProfilesTable.gamblingCoins })
        .from(botMiningProfilesTable)
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          eq(botMiningProfilesTable.userId, message.author.id),
        ))
        .for("update");
      if (!profile) throw new Error("Could not load Mines credit profile");
      const wager = allIn ? profile.coins : bet!;
      if (wager < MIN_BET || profile.coins < wager) return { status: "insufficient" as const, balance: profile.coins };
      game.bet = wager;

      await tx.update(botMiningProfilesTable)
        .set({ gamblingCoins: profile.coins - wager, updatedAt: new Date() })
        .where(and(
          eq(botMiningProfilesTable.guildId, guild.id),
          eq(botMiningProfilesTable.userId, message.author.id),
        ));
      return { status: "started" as const };
    });

    if (result.status === "insufficient") {
      activeGames.delete(key);
      await message.reply({ embeds: [minesNoticeEmbed(`You only have **${result.balance.toLocaleString()} credits** to wager.`)] });
      return;
    }

    try {
      game.message = await message.reply({
        flags: MessageFlags.IsComponentsV2,
        components: [gameContainer(game)],
      });
    } catch (error) {
      await settleWager(game, game.bet);
      throw error;
    }

    if (!game.message) throw new Error("Mines game message was not created");
    const collector = game.message.createMessageComponentCollector({
      time: MINES_GAME_TIMEOUT_MS,
      filter: (interaction) => interaction.customId.startsWith(`mines:${game.id}:`),
    });
    game.stopCollector = () => collector.stop("finished");
    collector.on("collect", (interaction) => {
      if (!interaction.isButton()) {
        void interaction.reply({ embeds: [minesNoticeEmbed("Invalid Mines action.")], ephemeral: true }).catch(() => {});
        return;
      }
      void handleMinesInteraction(game, interaction).catch(async (error: unknown) => {
        logger.error({ err: error, guildId: game.guildId, userId: game.userId }, "Could not process Mines interaction");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ embeds: [minesNoticeEmbed("Could not process that Mines move. Please try again.")], ephemeral: true }).catch(() => {});
        }
      });
    });
    collector.on("end", (collected, reason) => {
      if (reason !== "time" || game.finished) return;
      game.expired = true;
      void expireGame(game).catch((error: unknown) => {
        logger.error({ err: error, guildId: game.guildId, userId: game.userId, collected: collected.size }, "Could not settle expired Mines game");
      });
    });
  } catch (error) {
    activeGames.delete(key);
    throw error;
  }
}
