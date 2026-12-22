try { require('dotenv').config(); } catch (e) {}
const { Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder, PermissionsBitField, MessageFlags, EmbedBuilder, AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, ActivityType } = require('discord.js');
const express = require('express');

function envFirst(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return '';
}

// One entry per bot. Add another object here to run a third bot.
const ACCOUNT_DEFS = [
  {
    name: 'main',
    tokenKeys: ['TOKEN', 'DISCORD_TOKEN', 'BOT_TOKEN', 'DISCORD_BOT_TOKEN'],
    idKeys: ['CLIENT_ID', 'client_id'],
  },
  {
    name: 'unlocked',
    tokenKeys: ['UNLFID', 'unlfid', 'Unlocked Enforcement token', 'Unlocked_Enforcement_token', 'UNLOCKED_ENFORCEMENT_TOKEN'],
    idKeys: ['UNLFT', 'unlft', 'Unlocked Enforcement id', 'Unlocked_Enforcement_id', 'UNLOCKED_ENFORCEMENT_ID'],
  },
];

const bots = ACCOUNT_DEFS
  .map((def) => ({
    name: def.name,
    token: envFirst(...def.tokenKeys),
    clientId: envFirst(...def.idKeys),
  }))
  .filter((bot) => bot.token);

console.log('Bots to start:', bots.map((bot) => `${bot.name}${bot.clientId ? '' : ' (no client id)'}`).join(', ') || 'none - check environment variables');
for (const bot of bots) console.log(`[${bot.name}] token: ${bot.token ? 'set' : 'missing'} | client id: ${bot.clientId ? 'set' : 'missing'}`);

// Shared state (declared early so all handlers can reference it)
const PREFIX = '!';
const HER_PASSWORD = 'iknewthiswouldhappen';
const HER_ROLE_ID = '1546908046041817179';
const pendingHer = new Map(); // `${botId}:${userId}` -> { guildId, stage }
const pendingDmAll = new Map(); // `${botId}:${userId}` -> { guildId, guildName, requesterId, stage, text, image }

function herKey(client, userId) {
  return `${client.user?.id ?? 'unknown'}:${userId}`;
}

async function fetchImage(url) {
  const res = await fetch(url).catch(() => null);
  if (!res || !res.ok) return null;
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > 25 * 1024 * 1024) return null;
  const name = (url.split('?')[0].split('/').pop() || 'image.png').slice(-60);
  return { buffer, name };
}

function recipientFields(ids, budget = 4800) {
  if (ids == null) return [{ name: 'Recipients', value: 'could not count members (enable the Server Members Intent)' }];
  if (!ids.length) return [{ name: 'Recipients', value: 'nobody' }];

  const MAX_FIELDS = 24;
  const chunks = [];
  let current = '';
  let used = 0;
  let listed = 0;
  for (const id of ids) {
    const tag = `<@${id}>`;
    if (current && current.length + tag.length + 1 > 950) {
      chunks.push(current);
      current = '';
      if (chunks.length >= MAX_FIELDS) break;
    }
    if (used + tag.length + 1 > budget) break;
    current += (current ? ' ' : '') + tag;
    used += tag.length + 1;
    listed++;
  }
  if (current && chunks.length < MAX_FIELDS) chunks.push(current);

  const fields = chunks.map((value, i) => ({
    name: i === 0 ? `Recipients (${ids.length})` : `Recipients (${i + 1})`,
    value,
  }));
  if (listed < ids.length && fields.length) fields[fields.length - 1].value += ` ...and ${ids.length - listed} more`;
  return fields;
}

async function getGuildMembers(guild) {
  if (guild.members.cache.size >= guild.memberCount) return guild.members.cache;
  try {
    return await guild.members.fetch();
  } catch (err) {
    console.error(`[members] fetch failed for ${guild.id} (${guild.name}):`, err?.message || err);
    return guild.members.cache.size ? guild.members.cache : null;
  }
}

async function broadcastDmAll(client, { guildId, requesterId, text, imageUrl, recipientIds }, onProgress) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return { sent: 0, failed: 0, error: 'guild not found anymore.' };

  const image = imageUrl ? await fetchImage(imageUrl) : null;

  let ids = recipientIds;
  if (!ids || !ids.length) {
    const members = await getGuildMembers(guild);
    if (!members) return { sent: 0, failed: 0, error: 'could not fetch members. enable the Server Members Intent in the developer portal.' };
    ids = [...members.values()].filter((m) => !m.user.bot && m.id !== requesterId).map((m) => m.id);
  }

  let sent = 0;
  let failed = 0;
  for (const id of ids) {
    const member = guild.members.cache.get(id) ?? await guild.members.fetch(id).catch(() => null);
    if (!member) { failed++; continue; }
    if (member.user.bot || member.id === requesterId) continue;
    const payload = {};
    const mention = `<@${id}>`;
    if (text) payload.content = `${mention} ${text}`.slice(0, 2000);
    else payload.content = mention;
    if (image) payload.files = [new AttachmentBuilder(image.buffer, { name: image.name })];
    if (!payload.content && !payload.files) continue;
    if (onProgress && (sent + failed) % 3 === 0) {
      await onProgress({ user: member.user, done: sent + failed, total: ids.length, sent, failed });
    }
    try {
      await member.send(payload);
      sent++;
    } catch {
      failed++;
    }
    await new Promise((r) => setTimeout(r, 1500)); // slow so Discord doesn't rate limit you
  }
  return { sent, failed, imageFailed: Boolean(imageUrl) && !image };
}

// --- Keep-alive for Render ---
const app = express();
const PORT = process.env.PORT || 10000;
const clientStatus = new Map();

function setStatus(name, status) {
  clientStatus.set(name, status);
}

app.get('/', (req, res) => {
  const lines = [...clientStatus.entries()].map(([name, status]) => `${name}: ${status}`).join(' | ');
  res.send(`Bot is running! Status: ${lines || 'starting'}`);
});
app.get('/status', (req, res) => {
  res.json({
    web: 'up',
    bots: Object.fromEntries(clientStatus),
    hasGuildId: !!process.env.GUILD_ID,
    uptime: process.uptime(),
  });
});

app.listen(PORT, '0.0.0.0', () => console.log(`Web server on 0.0.0.0:${PORT}`));

// Keep-alive ping to prevent Render free tier from sleeping
const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
setInterval(() => {
  fetch(KEEP_ALIVE_URL).catch(() => {});
}, 10 * 60 * 1000);

// Define application (slash) commands in one place
const slashCommands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Replies with Pong!')
    .toJSON(),
  new SlashCommandBuilder()
    .setName('rawr')
    .setDescription('Sends a message as the bot')
    .addStringOption(opt =>
      opt.setName('message')
        .setDescription('What the bot should say')
        .setRequired(true)
        .setMaxLength(2000)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show help info')
    .toJSON()
];

// ---------------------------------------------------------------------------
// Extended command set: every command here works as /command and !command.
// ---------------------------------------------------------------------------

const extraCommands = new Map();

function formatUptime(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (!days && !hours) parts.push(`${seconds}s`);
  return parts.join(' ') || '0s';
}

function pickOne(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function tokenize(input) {
  const tokens = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = pattern.exec(input))) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

function slashArgs(interaction) {
  const args = [];
  for (const opt of interaction.options.data) {
    if (opt.member) args.push(opt.member);
    else if (opt.user) args.push(opt.user);
    else if (opt.channel) args.push(opt.channel);
    else if (opt.role) args.push(opt.role);
    else args.push(opt.value);
  }
  return args;
}

function makeCtx({ interaction, message, args }) {
  const isSlash = Boolean(interaction);
  const user = isSlash ? interaction.user : message.author;
  const member = isSlash ? interaction.member : message.member;
  const guild = isSlash ? interaction.guild : message.guild;
  const channel = isSlash ? interaction.channel : message.channel;

  async function reply(payload) {
    if (isSlash) {
      if (interaction.deferred || interaction.replied) return interaction.followUp(payload);
      return interaction.reply(payload);
    }
    return message.reply(payload);
  }

  return { isSlash, interaction, message, args: args || [], user, member, guild, channel, reply };
}

async function resolveMember(ctx, input) {
  if (!ctx.guild || !input) return null;
  if (typeof input === 'object' && input.user) return input;

  const raw = String(input);
  const mention = raw.match(/^<@!?(\d{17,20})>$/);
  const id = mention ? mention[1] : /^\d{17,20}$/.test(raw) ? raw : null;
  if (id) {
    const byId = await ctx.guild.members.fetch(id).catch(() => null);
    if (byId) return byId;
  }

  const needle = raw.toLowerCase();
  const cached = ctx.guild.members.cache.find(
    (m) => m.user.username.toLowerCase() === needle || (m.displayName || '').toLowerCase() === needle,
  );
  if (cached) return cached;

  const fetched = await ctx.guild.members.fetch({ query: raw, limit: 5 }).catch(() => null);
  return fetched?.first() ?? null;
}

function requirePermission(ctx, permission, label) {
  if (!ctx.guild) {
    ctx.reply('that one only works inside a server.');
    return false;
  }
  if (!ctx.member?.permissions?.has(permission)) {
    ctx.reply(`you need the ${label} permission for that.`);
    return false;
  }
  return true;
}

function isHighRank({ guild, member, user }) {
  const OWNER_ID = (process.env.OWNER_ID || '').trim();
  if (OWNER_ID && user.id === OWNER_ID) return true;
  if (!guild) return false;
  if (guild.ownerId === user.id) return true;
  return Boolean(member?.permissions?.has(PermissionsBitField.Flags.Administrator));
}

function requireHighRank(ctx, label) {
  if (isHighRank(ctx)) return true;
  ctx.reply(`only higher roles can use ${label}.`);
  return false;
}

function isHigherThanTarget(ctx, member) {
  if (!ctx.guild || !member) return true;
  if (ctx.guild.ownerId === ctx.user.id) return true;
  const actor = ctx.member?.roles?.highest?.position ?? 0;
  const target = member.roles?.highest?.position ?? 0;
  return actor > target;
}

function defineCommand(name, description, options, run) {
  const builder = new SlashCommandBuilder().setName(name).setDescription(description);
  if (options) options(builder);
  extraCommands.set(name, { description, builder, run });
}

defineCommand('avatar', "Show someone's avatar.", (b) => b.addUserOption((o) => o.setName('target').setDescription('Who to look up.')), async (ctx) => {
  const target = ctx.args[0] || ctx.member || ctx.user;
  const user = target?.user ?? target;
  const embed = new EmbedBuilder()
    .setTitle(user.username)
    .setColor(0x5865f2)
    .setImage(user.displayAvatarURL({ size: 1024 }));
  await ctx.reply({ embeds: [embed] });
});

defineCommand('serverinfo', 'Show info about this server.', null, async (ctx) => {
  if (!ctx.guild) return ctx.reply('not a server here.');
  const guild = ctx.guild;
  const embed = new EmbedBuilder()
    .setTitle(guild.name)
    .setColor(0x5865f2)
    .addFields(
      { name: 'Owner', value: `<@${guild.ownerId}>`, inline: true },
      { name: 'Members', value: String(guild.memberCount), inline: true },
      { name: 'Channels', value: String(guild.channels.cache.size), inline: true },
      { name: 'Roles', value: String(guild.roles.cache.size), inline: true },
      { name: 'Boosts', value: String(guild.premiumSubscriptionCount ?? 0), inline: true },
      { name: 'Created', value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:F>`, inline: true },
      { name: 'ID', value: guild.id },
    );
  if (guild.iconURL()) embed.setThumbnail(guild.iconURL({ size: 256 }));
  await ctx.reply({ embeds: [embed] });
});

defineCommand('userinfo', 'Show info about someone.', (b) => b.addUserOption((o) => o.setName('target').setDescription('Who to look up.')), async (ctx) => {
  const target = ctx.args[0] || ctx.member || ctx.user;
  const member = target?.user ? target : await resolveMember(ctx, target);
  const user = member?.user ?? target;
  const embed = new EmbedBuilder()
    .setTitle(user.tag ?? user.username)
    .setColor(0x5865f2)
    .setThumbnail(user.displayAvatarURL({ size: 256 }))
    .addFields(
      { name: 'ID', value: user.id, inline: true },
      { name: 'Bot', value: user.bot ? 'yes' : 'no', inline: true },
      { name: 'Created', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:F>`, inline: true },
    );
  if (member?.joinedTimestamp) embed.addFields({ name: 'Joined', value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:F>`, inline: true });
  if (member?.roles?.cache?.size) {
    const roles = member.roles.cache.filter((r) => r.name !== '@everyone').map((r) => r.toString()).slice(0, 15).join(', ');
    embed.addFields({ name: 'Roles', value: roles || 'none' });
  }
  await ctx.reply({ embeds: [embed] });
});

defineCommand('8ball', 'Ask the magic 8 ball.', (b) => b.addStringOption((o) => o.setName('question').setDescription('Your question.').setRequired(true)), async (ctx) => {
  const question = ctx.args.join(' ').trim();
  if (!question) return ctx.reply('ask me something first.');
  const answers = [
    'it is certain.', 'without a doubt.', 'yes, definitely.', 'most likely.', 'signs point to yes.',
    'reply hazy, try again.', 'ask again later.', 'cannot predict now.',
    "don't count on it.", 'my reply is no.', 'very doubtful.', 'absolutely not.',
  ];
  const embed = new EmbedBuilder()
    .setTitle('Magic 8 Ball')
    .setColor(0x2b2d31)
    .addFields({ name: 'Question', value: question.slice(0, 1024) }, { name: 'Answer', value: pickOne(answers) });
  await ctx.reply({ embeds: [embed] });
});

defineCommand('roll', 'Roll dice, like 2d6 or d20.', (b) => b.addStringOption((o) => o.setName('dice').setDescription('Dice notation, default 1d20.')), async (ctx) => {
  const notation = String(ctx.args[0] || '1d20').toLowerCase();
  let count = 1;
  let sides = 20;
  const diceMatch = notation.match(/^(\d{0,2})d(\d{1,4})$/);
  if (diceMatch) {
    count = Number.parseInt(diceMatch[1] || '1', 10);
    sides = Number.parseInt(diceMatch[2], 10);
  } else if (/^\d{1,4}$/.test(notation)) {
    sides = Number.parseInt(notation, 10);
  } else {
    return ctx.reply('use something like `2d6`, `d20` or `100`.');
  }
  count = Math.min(Math.max(count || 1, 1), 20);
  sides = Math.min(Math.max(sides || 20, 2), 1000);
  const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
  const total = rolls.reduce((sum, value) => sum + value, 0);
  const detail = count > 1 ? `\n${rolls.join(' + ')} = **${total}**` : '';
  await ctx.reply(`rolled ${count}d${sides}: **${total}**${detail}`);
});

defineCommand('choose', 'Pick between options.', (b) => b.addStringOption((o) => o.setName('options').setDescription('Separate with commas or spaces.').setRequired(true)), async (ctx) => {
  const raw = ctx.args.join(' ').trim();
  const options = (raw.includes(',') ? raw.split(',') : raw.split(/\s+/)).map((o) => o.trim()).filter(Boolean);
  if (options.length < 2) return ctx.reply('give me at least two options.');
  await ctx.reply(`i pick: **${pickOne(options)}**`);
});

defineCommand('poll', 'Post a quick yes/no poll.', (b) => b.addStringOption((o) => o.setName('question').setDescription('What to ask.').setRequired(true)), async (ctx) => {
  const question = ctx.args.join(' ').trim();
  if (!question) return ctx.reply('give me a question.');
  const embed = new EmbedBuilder()
    .setTitle('Poll')
    .setDescription(question.slice(0, 4000))
    .setColor(0x5865f2)
    .setFooter({ text: `by ${ctx.user.tag}` });
  const sent = await ctx.reply({ embeds: [embed] });
  const msg = ctx.isSlash ? await ctx.interaction.fetchReply().catch(() => null) : sent;
  if (msg?.react) {
    await msg.react('👍').catch(() => {});
    await msg.react('👎').catch(() => {});
  }
});

defineCommand('say', 'Make the bot say something.', (b) => b.addStringOption((o) => o.setName('text').setDescription('What to say.').setRequired(true).setMaxLength(2000)), async (ctx) => {
  const text = ctx.args.join(' ').trim();
  if (!text) return ctx.reply('what should i say?');
  if (/@(everyone|here)/i.test(text)) return ctx.reply('@everyone / @here is blocked.');
  if (!ctx.isSlash && ctx.message.deletable) await ctx.message.delete().catch(() => {});
  await ctx.channel.send(text.slice(0, 2000));
});

defineCommand('coinflip', 'Heads or tails.', null, async (ctx) => {
  await ctx.reply(Math.random() < 0.5 ? 'heads.' : 'tails.');
});

defineCommand('purge', 'Delete recent messages (mods only).', (b) => b.addIntegerOption((o) => o.setName('amount').setDescription('1-100.').setRequired(true).setMinValue(1).setMaxValue(100)), async (ctx) => {
  if (!requireHighRank(ctx, 'purge')) return;
  if (!requirePermission(ctx, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;
  const amount = Math.min(Math.max(Number.parseInt(ctx.args[0], 10) || 0, 1), 100);
  if (!amount) return ctx.reply('give me a number between 1 and 100.');
  if (ctx.isSlash) {
    await ctx.interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
  } else {
    await ctx.message.delete().catch(() => {});
  }
  const deleted = await ctx.channel.bulkDelete(amount, true).catch(() => null);
  await ctx.reply(`deleted ${deleted?.size ?? 0} message(s).`);
});

defineCommand('kick', 'Kick a member.', (b) => b
  .addUserOption((o) => o.setName('target').setDescription('Who.').setRequired(true))
  .addStringOption((o) => o.setName('reason').setDescription('Why.')), async (ctx) => {
  if (!requirePermission(ctx, PermissionsBitField.Flags.KickMembers, 'Kick Members')) return;
  const member = await resolveMember(ctx, ctx.args[0]);
  const reason = ctx.args.slice(1).join(' ') || `kicked by ${ctx.user.tag}`;
  if (!member) return ctx.reply('who? mention them or give me an id.');
  if (!isHigherThanTarget(ctx, member)) return ctx.reply("you can't use that on someone with an equal or higher role.");
  if (!member.kickable) return ctx.reply("i can't kick that one. check role order.");
  await member.kick(reason);
  await ctx.reply(`kicked ${member.user.tag}. reason: ${reason}`);
});

defineCommand('ban', 'Ban a member.', (b) => b
  .addUserOption((o) => o.setName('target').setDescription('Who.').setRequired(true))
  .addStringOption((o) => o.setName('reason').setDescription('Why.')), async (ctx) => {
  if (!requirePermission(ctx, PermissionsBitField.Flags.BanMembers, 'Ban Members')) return;
  const member = await resolveMember(ctx, ctx.args[0]);
  const reason = ctx.args.slice(1).join(' ') || `banned by ${ctx.user.tag}`;
  if (!member) return ctx.reply('who? mention them or give me an id.');
  if (!isHigherThanTarget(ctx, member)) return ctx.reply("you can't use that on someone with an equal or higher role.");
  if (!member.bannable) return ctx.reply("i can't ban that one. check role order.");
  await member.ban({ reason });
  await ctx.reply(`banned ${member.user.tag}. reason: ${reason}`);
});

defineCommand('timeout', 'Time a member out.', (b) => b
  .addUserOption((o) => o.setName('target').setDescription('Who.').setRequired(true))
  .addIntegerOption((o) => o.setName('minutes').setDescription('1-10080.').setRequired(true).setMinValue(1).setMaxValue(10080))
  .addStringOption((o) => o.setName('reason').setDescription('Why.')), async (ctx) => {
  if (!requirePermission(ctx, PermissionsBitField.Flags.ModerateMembers, 'Moderate Members')) return;
  const member = await resolveMember(ctx, ctx.args[0]);
  const minutes = Math.min(Math.max(Number.parseInt(ctx.args[1], 10) || 10, 1), 10080);
  const reason = ctx.args.slice(2).join(' ') || `by ${ctx.user.tag}`;
  if (!member) return ctx.reply('who? mention them or give me an id.');
  if (!isHigherThanTarget(ctx, member)) return ctx.reply("you can't use that on someone with an equal or higher role.");
  if (!member.moderatable) return ctx.reply("i can't time that one out. check role order.");
  await member.timeout(minutes * 60 * 1000, reason);
  await ctx.reply(`timed out ${member.user.tag} for ${minutes} minute(s). reason: ${reason}`);
});

for (const cmd of extraCommands.values()) slashCommands.push(cmd.builder.toJSON());

async function registerCommands(client, token, clientId, guildId) {
  const rest = new REST({ version: '10' }).setToken(token);
  const name = client.account?.name ?? 'bot';
  if (guildId) {
    // INSTANT: guild commands update in ~1-5 seconds
    console.log(`[${name}] Registering ${slashCommands.length} guild commands to ${guildId} (instant)...`);
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: slashCommands });
    console.log(`[${name}] Guild commands registered instantly.`);
  } else {
    // SLOW: global commands can take up to 1 hour
    console.log(`[${name}] Registering slash commands globally (can take up to 1h)...`);
    await rest.put(Routes.applicationCommands(clientId), { body: slashCommands });
    console.log(`[${name}] Registered ${slashCommands.length} slash commands globally.`);
  }
}

function onReady(client) {
  const account = client.account;
  const name = account?.name ?? 'bot';
  setStatus(name, `online as ${client.user.tag}`);
  client.user.setPresence({ status: 'dnd', activities: [{ name: 'Monitoring & Maintaining Quality', type: ActivityType.Watching }] });
  console.log('========================================');
  console.log(`[${name}] LOGGED IN AS:`, client.user.username, '(' + client.user.tag + ')');
  console.log(`[${name}] BOT ID:`, client.user.id);
  console.log(`[${name}] GUILDS:`, client.guilds.cache.size);
  console.log('========================================');

  const clientId = account?.clientId || client.user.id;
  let guildId = (process.env.GUILD_ID || process.env.guild_id || '').trim();
  if (!guildId && client.guilds.cache.size > 0) {
    guildId = client.guilds.cache.first().id;
    console.log(`[${name}] No GUILD_ID set; using first guild:`, guildId);
  }
  const token = (account?.token || '').replace(/^Bot\s+/i, '');
  if (!token) {
    console.error(`[${name}] No token available for command registration.`);
    return;
  }
  registerCommands(client, token, clientId, guildId || null)
    .then(() => { if (!guildId) console.log(`[${name}] TIP: Set GUILD_ID in Render env for instant command updates.`); })
    .catch(err => console.error(`[${name}] Failed to register slash commands:`, err?.message || err));
}

// Handle slash commands and buttons
async function handleInteraction(client, interaction) {
  if (interaction.isModalSubmit()) {
    if (interaction.customId === 'dm_all_modal') {
      const key = herKey(interaction.client, interaction.user.id);
      const draft = pendingDmAll.get(key);
      if (!draft || draft.requesterId !== interaction.user.id) {
        await interaction.reply({ content: 'no draft open. run ,dm all again.', ephemeral: true });
        return;
      }
      draft.text = interaction.fields.getTextInputValue('dm_all_text').trim();
      draft.imageUrl = interaction.fields.getTextInputValue('dm_all_image').trim();

      const previewText = (draft.text || '(no text)').slice(0, 1500);
      const imageValue = (draft.imageUrl || 'none').slice(0, 1024);
      const budget = Math.max(0, 6000 - (7 + previewText.length + 5 + imageValue.length + 80 + 600));

      const preview = new EmbedBuilder()
        .setTitle('DM all')
        .setColor(0x5865f2)
        .setDescription(previewText)
        .addFields({ name: 'Image', value: imageValue }, ...recipientFields(draft.recipientIds, budget))
        .setFooter({ text: `to everyone in ${draft.guildName}` });

      await interaction.update({
        embeds: [preview],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('dm_all_send').setLabel('Send to everyone').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId('dm_all_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        )],
      });
    }
    return;
  }

  if (interaction.isButton()) {
    try {
      if (interaction.customId.startsWith('dm_all_')) {
        const key = herKey(interaction.client, interaction.user.id);
        const draft = pendingDmAll.get(key);
        if (!draft || draft.requesterId !== interaction.user.id) {
          await interaction.reply({ content: 'only the person who ran ,dm all can use these buttons.', ephemeral: true });
          return;
        }
        if (interaction.customId === 'dm_all_compose') {
          const modal = new ModalBuilder().setCustomId('dm_all_modal').setTitle('DM everyone');
          modal.addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('dm_all_text').setLabel('What should i say?').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(2000),
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('dm_all_image').setLabel('Image URL (optional)').setStyle(TextInputStyle.Short).setRequired(false),
            ),
          );
          await interaction.showModal(modal);
          return;
        }
        if (interaction.customId === 'dm_all_cancel') {
          pendingDmAll.delete(key);
          await interaction.update({
            embeds: [new EmbedBuilder().setTitle('DM all').setDescription('cancelled.').setColor(0x2b2d31)],
            components: [],
          });
          return;
        }
        if (interaction.customId === 'dm_all_send') {
          pendingDmAll.delete(key);
          await interaction.update({
            embeds: [new EmbedBuilder().setTitle('DM all').setDescription(`sending to ${draft.recipientCount ?? 'all'} people now, this can take a while...`).setColor(0x5865f2)],
            components: [],
          });
          const result = await broadcastDmAll(interaction.client, draft, async ({ user, done, total, sent, failed }) => {
            await interaction.message.edit({
              embeds: [new EmbedBuilder()
                .setTitle('DM all')
                .setDescription(`sending to <@${user.id}>... (${done}/${total})\nsent: ${sent} | failed: ${failed}`)
                .setColor(0x5865f2)],
            }).catch(() => {});
          });
          const summary = result.error
            ? `stopped: ${result.error}`
            : `done. sent: ${result.sent} | failed: ${result.failed}${result.imageFailed ? ' (image could not be downloaded)' : ''}`;
          await interaction.message.edit({
            embeds: [new EmbedBuilder().setTitle('DM all').setDescription(summary).setColor(0x2b2d31)],
          }).catch(() => {});
          return;
        }
      }

      if (interaction.customId === 'her_create_yes' || interaction.customId === 'her_create_no') {
        const key = herKey(interaction.client, interaction.user.id);
        const state = pendingHer.get(key);
        if (!state || state.stage !== 'confirm') {
          await interaction.reply({ content: '❌ No pending request.', ephemeral: true });
          return;
        }
        if (interaction.customId === 'her_create_no') {
          pendingHer.delete(key);
          await interaction.update({ content: 'Cancelled.', components: [] });
          return;
        }
        // yes
        const guild = client.guilds.cache.get(state.guildId);
        if (!guild) { await interaction.update({ content: '❌ Guild not found.', components: [] }); pendingHer.delete(key); return; }
        const member = await guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member) { await interaction.update({ content: '❌ You are not in that server.', components: [] }); pendingHer.delete(key); return; }
        await interaction.update({ content: '⏳ Creating role...', components: [] });

        const botMember = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        const highest = botMember ? botMember.roles.highest : null;
        const role = await guild.roles.create({ name: 'Her', reason: 'Created for her access' });
        if (highest && highest.position > 1) {
          try { await role.setPosition(highest.position - 1); } catch {}
        }
        try {
          await member.roles.add(role);
          const embed = new EmbedBuilder().setTitle('✅ Her').setDescription(`Created and assigned the **${role.name}** role (as high as possible).`).setColor(0x57f287);
          await interaction.followUp({ embeds: [embed], ephemeral: true });
        } catch (e) {
          await interaction.followUp({ content: `❌ Failed to assign role: ${e?.message || e}`, ephemeral: true });
        }
        pendingHer.delete(key);
      }
    } catch (err) {
      console.error('Button error:', err);
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  try {
    if (interaction.commandName === 'ping') {
      await interaction.reply(`Pong! ws ${Math.round(interaction.client.ws.ping)}ms | up ${formatUptime(interaction.client.uptime)}`);
      return;
    }

    if (interaction.commandName === 'help') {
      await interaction.reply(`<@${interaction.user.id}> the owner of this server has quit and uninstalled the app i can not dm this account is under account deletion...`);
      return;
    }

    if (interaction.commandName === 'rawr') {
      const messageContent = interaction.options.getString('message', true);

      // Block @everyone / @here to prevent spam abuse
      if (/@(everyone|here)/i.test(messageContent)) {
        await interaction.reply({ content: '❌ @everyone / @here is not allowed with this command.', flags: MessageFlags.Ephemeral });
        return;
      }

      // Respect channel permissions - don't try to bypass locks with webhooks
      try {
        if (interaction.guild && interaction.channel) {
          const me = interaction.guild.members.me ?? await interaction.guild.members.fetchMe().catch(() => null);
          if (me && 'permissionsFor' in interaction.channel) {
            const perms = interaction.channel.permissionsFor(me);
            if (perms && !perms.has(PermissionsBitField.Flags.SendMessages)) {
              await interaction.reply({ content: '❌ I do not have permission to send messages in this channel.', flags: MessageFlags.Ephemeral });
              return;
            }
          }
        }
      } catch (permErr) {
        console.error('Permission check failed, continuing:', permErr?.message);
      }

      await interaction.reply(messageContent);
      return;
    }

    const extra = extraCommands.get(interaction.commandName);
    if (extra) {
      await extra.run(makeCtx({ interaction, args: slashArgs(interaction) }));
      return;
    }

    // Unknown command
    await interaction.reply({ content: '❌ Unknown command.', flags: MessageFlags.Ephemeral });
  } catch (err) {
    console.error('Interaction error:', err);
    try {
      const payload = { content: '❌ Something went wrong.', flags: MessageFlags.Ephemeral };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload);
      } else {
        await interaction.reply(payload);
      }
    } catch {}
  }
}

// Prefix commands (!ping, !rawr ...) - backup / non-slash
async function handleMessage(client, message) {
  try {
    if (message.author.bot) return;

    // ,purge <amount> - YOU type this and send it, bot deletes slowly (1 per second)
    // Works in any server/group channel the bot is in, and in a DM to the bot.
    // e.g. you type: ,purge 10
    if (/^,purge(?:\s|$)/i.test(message.content.trim())) {
      const OWNER_ID = (process.env.OWNER_ID || '').trim();
      const isOwner = OWNER_ID && message.author.id === OWNER_ID;
      if (message.guild) {
        const canManage = message.member?.permissions?.has(PermissionsBitField.Flags.ManageMessages);
        if (OWNER_ID ? !isOwner : !canManage) {
          await message.reply('❌ You need Manage Messages permission to use ,purge.').then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});
          return;
        }
      } else if (OWNER_ID && !isOwner) {
        await message.reply('❌ Only the owner can use ,purge.').catch(() => {});
        return;
      }

      const amount = Number.parseInt(message.content.trim().split(/\s+/)[1], 10);
      if (!Number.isInteger(amount) || amount < 1) {
        await message.reply('Usage: `,purge <number>`  e.g. `,purge 10`').then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});
        return;
      }
      const wanted = Math.min(amount, 100); // max 100 per run

      // Collect newest -> oldest (your ,purge message is included in the count)
      const toDelete = [];
      let before;
      while (toDelete.length < wanted) {
        const limit = Math.min(100, wanted - toDelete.length);
        const batch = await message.channel.messages.fetch({ limit, before }).catch(() => null);
        if (!batch || !batch.size) break;
        toDelete.push(...batch.values());
        before = batch.last().id;
        if (batch.size < limit) break;
      }

      let deleted = 0;
      let skipped = 0;
      for (let i = 0; i < toDelete.length; i++) {
        try { await toDelete[i].delete(); deleted++; } catch { skipped++; }
        if (i < toDelete.length - 1) await new Promise(r => setTimeout(r, 1000)); // slow: 1 per second
      }
      await message.channel.send(`Deleted ${deleted} message(s) slowly.${skipped ? ` Skipped ${skipped} (no permission - in a DM a bot can only delete its own messages).` : ''}`)
        .then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});
      return;
    }

    // ,dm all - YOU type this, the bot replies with a form, then DMs everyone in the server
    if (/^,dm\s+all(?:\s|$)/i.test(message.content.trim())) {
      const isPrimary = message.client.account?.name === (bots[0]?.name ?? 'main');
      if (!isPrimary) return;

      const rankCtx = { guild: message.guild, member: message.member, user: message.author };
      if (!isHighRank(rankCtx)) {
        await message.reply('❌ only higher roles can use ,dm all.').then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});
        return;
      }

      const key = herKey(message.client, message.author.id);
      const members = await getGuildMembers(message.guild);
      const recipients = members ? [...members.values()].filter((m) => !m.user.bot && m.id !== message.author.id) : null;
      pendingDmAll.set(key, {
        guildId: message.guild.id,
        guildName: message.guild.name,
        requesterId: message.author.id,
        text: '',
        imageUrl: '',
        recipientCount: recipients ? recipients.length : null,
        recipientIds: recipients ? recipients.map((m) => m.id) : null,
      });
      setTimeout(() => pendingDmAll.delete(key), 15 * 60 * 1000).unref?.();

      const embed = new EmbedBuilder()
        .setTitle('DM all')
        .setDescription(`only you can use these buttons.\nwhat image should i send, and what text should i say to everyone in **${message.guild.name}**?`)
        .addFields(...recipientFields(recipients ? recipients.map((m) => m.id) : null))
        .setColor(0x5865f2)
        .setFooter({ text: `requested by ${message.author.tag}` });

      await message.reply({
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('dm_all_compose').setLabel('Fill in message').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('dm_all_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        )],
      });
      return;
    }

    // DM handling for the !iknewthiswouldhappen password flow
    if (!message.guild) {
      const key = herKey(message.client, message.author.id);
      const state = pendingHer.get(key);
      if (!state) return;
      // hide the password: delete the user's DM immediately
      try { await message.delete(); } catch {}
      const author = message.author;

      if (state.stage === 'password') {
        if (message.content.trim().toLowerCase() !== HER_PASSWORD.toLowerCase()) {
          await author.send('❌ Wrong password.');
          pendingHer.delete(key);
          return;
        }
        const guild = client.guilds.cache.get(state.guildId);
        if (!guild) { await author.send('❌ Guild not found.'); pendingHer.delete(key); return; }
        const member = await guild.members.fetch(author.id).catch(() => null);
        if (!member) { await author.send('❌ You are not in that server.'); pendingHer.delete(key); return; }

        const roleId = HER_ROLE_ID;
        const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
        if (!role) {
          await author.send('❌ Role not found in this server.');
          pendingHer.delete(key);
          return;
        }
        try {
          await member.roles.add(role);
          const embed = new EmbedBuilder().setTitle('✅ Granted').setDescription(`You now have the role <@&${roleId}>.`).setColor(0x57f287);
          await author.send({ embeds: [embed] });
        } catch (e) {
          await author.send(`❌ Failed to assign role: ${e?.message || e}`);
        }
        pendingHer.delete(key);
        return;
      }
      return;
    }

    if (!message.content.startsWith(PREFIX)) return;

    const args = message.content.slice(PREFIX.length).trim().split(/ +/);
    const cmd = args.shift()?.toLowerCase();

    if (cmd === 'ping') {
      await message.reply(`Pong! ws ${Math.round(client.ws.ping)}ms | up ${formatUptime(client.uptime)}`);
    }

    else if (cmd === 'help') {
      await message.reply(`<@${message.author.id}> the owner of this server has quit and uninstalled the app i can not dm this account is under account deletion...`);
    }

    else if (cmd === 'rawr') {
      const text = args.join(' ');
      if (!text) {
        await message.reply('Usage: `!rawr <message>`');
        return;
      }
      if (/@(everyone|here)/i.test(text)) {
        await message.reply('❌ @everyone / @here is not allowed.');
        return;
      }
      await message.channel.send(text);
    }

    else if (cmd === 'iknewthiswouldhappen') {
      try { await message.delete(); } catch {}
      const guild = message.guild;
      if (!guild) {
        await message.author.send('❌ Use this in a server.').catch(() => {});
        return;
      }
      try {
        const embed = new EmbedBuilder()
          .setTitle('Her Access')
          .setDescription('Reply with the password. Your message will be deleted automatically so nobody can see it.')
          .setColor(0x5865f2);
        await message.author.send({ embeds: [embed] });
        pendingHer.set(herKey(message.client, message.author.id), { guildId: guild.id, stage: 'password' });
      } catch (e) {
        await message.channel.send(`${message.author}, I couldn't DM you. Please enable DMs from server members.`).then(m => setTimeout(() => m.delete().catch(()=>{}), 6000));
      }
    }

    else if (extraCommands.has(cmd)) {
      await extraCommands.get(cmd).run(makeCtx({ message, args: tokenize(args.join(' ')) }));
    }
  } catch (err) {
    console.error('Prefix command error:', err);
  }
}

const clients = [];

function createBot(account) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ]
  });
  client.account = account;
  clients.push(client);

  client.once(Events.ClientReady, () => onReady(client));
  client.on(Events.InteractionCreate, (interaction) => handleInteraction(client, interaction));
  client.on(Events.MessageCreate, (message) => handleMessage(client, message));
  client.on(Events.Error, (err) => console.error(`[${account.name}] client error:`, err));
  client.on(Events.ShardError, (err) => console.error(`[${account.name}] shard error:`, err));

  const token = (account.token || '').replace(/^Bot\s+/i, '');
  setStatus(account.name, 'logging in...');
  client.login(token)
    .then(() => console.log(`[${account.name}] client.login() resolved. Waiting for ready event...`))
    .catch((err) => {
      setStatus(account.name, `login failed: ${err.message}`);
      console.error(`[${account.name}] Login failed:`, err);
    });

  return client;
}

for (const account of bots) createBot(account);

process.on('unhandledRejection', e => console.error('Unhandled:', e));
process.on('uncaughtException', e => console.error('Uncaught:', e));
