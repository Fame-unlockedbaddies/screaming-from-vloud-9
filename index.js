try { require('dotenv').config(); } catch (e) {}
const { Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder, PermissionsBitField, MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const express = require('express');

function envFirst(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return '';
}

const TOKEN_KEYS = [
  'TOKEN', 'DISCORD_TOKEN', 'BOT_TOKEN', 'DISCORD_BOT_TOKEN',
  'Unlocked Enforcement token', 'Unlocked Enforcement Token',
  'Unlocked_Enforcement_token', 'Unlocked-Enforcement-token', 'UNLOCKED_ENFORCEMENT_TOKEN',
  'UNLFID', 'unlfid',
];
const CLIENT_ID_KEYS = [
  'CLIENT_ID', 'client_id',
  'Unlocked Enforcement id', 'Unlocked Enforcement ID',
  'Unlocked_Enforcement_id', 'Unlocked-Enforcement-id', 'UNLOCKED_ENFORCEMENT_ID',
  'UNLFT', 'unlft',
];

const TOKEN = envFirst(...TOKEN_KEYS);
const CLIENT_ID = envFirst(...CLIENT_ID_KEYS);
console.log('Token source:', TOKEN_KEYS.find((k) => process.env[k]) || 'none', '| Client ID source:', CLIENT_ID_KEYS.find((k) => process.env[k]) || 'none');

// Shared state (declared early so all handlers can reference it)
const PREFIX = '!';
const HER_PASSWORD = 'iknewthiswouldhappen';
const HER_ROLE_ID = '1546908046041817179';
const pendingHer = new Map(); // userId -> { guildId, stage }

// --- Keep-alive for Render ---
const app = express();
const PORT = process.env.PORT || 10000;

let botStatus = 'starting';
let loginError = null;

app.get('/', (req, res) => {
  res.send(`Bot is running! Status: ${botStatus}${loginError ? ' - Error: ' + loginError : ''}`);
});
app.get('/status', (req, res) => {
  res.json({
    web: 'up',
    bot: botStatus,
    error: loginError,
    hasToken: !!TOKEN,
    hasClientId: !!CLIENT_ID,
    hasGuildId: !!process.env.GUILD_ID,
    uptime: process.uptime()
  });
});

app.listen(PORT, '0.0.0.0', () => console.log(`Web server on 0.0.0.0:${PORT}`));

// Keep-alive ping to prevent Render free tier from sleeping
const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
setInterval(() => {
  fetch(KEEP_ALIVE_URL).catch(() => {});
}, 10 * 60 * 1000);

// --- Discord Client ---
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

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
  if (!member.moderatable) return ctx.reply("i can't time that one out. check role order.");
  await member.timeout(minutes * 60 * 1000, reason);
  await ctx.reply(`timed out ${member.user.tag} for ${minutes} minute(s). reason: ${reason}`);
});

for (const cmd of extraCommands.values()) slashCommands.push(cmd.builder.toJSON());

function getEnvToken() {
  return TOKEN.replace(/^Bot\s+/i, '');
}

async function registerCommands(token, clientId, guildId) {
  const rest = new REST({ version: '10' }).setToken(token);
  if (guildId) {
    // INSTANT: guild commands update in ~1-5 seconds
    console.log(`Registering ${slashCommands.length} guild commands to ${guildId} (instant)...`);
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: slashCommands });
    console.log('Guild commands registered instantly.');
  } else {
    // SLOW: global commands can take up to 1 hour
    console.log('Registering slash commands globally (can take up to 1h)...');
    await rest.put(Routes.applicationCommands(clientId), { body: slashCommands });
    console.log(`Registered ${slashCommands.length} slash commands globally.`);
  }
}

function onReady(c) {
  if (botStatus && botStatus.startsWith('online')) return;
  botStatus = `online as ${c.user.tag}`;
  console.log('========================================');
  console.log('LOGGED IN AS:', c.user.username, '(' + c.user.tag + ')');
  console.log('BOT ID:', c.user.id);
  console.log('GUILDS:', c.guilds.cache.size);
  console.log('========================================');

  const clientId = CLIENT_ID || c.user.id;
  let guildId = (process.env.GUILD_ID || process.env.guild_id || '').trim();
  if (!guildId && c.guilds.cache.size > 0) {
    guildId = c.guilds.cache.first().id;
    console.log('No GUILD_ID set; using first guild:', guildId);
  }
  const token = getEnvToken();
  if (!token) {
    console.error('No token available for command registration.');
    return;
  }
  registerCommands(token, clientId, guildId || null)
    .then(() => { if (!guildId) console.log('TIP: Set GUILD_ID in Render env for instant command updates.'); })
    .catch(err => console.error('Failed to register slash commands:', err?.message || err));
}
client.once(Events.ClientReady, onReady);
client.on('ready', onReady);

// Handle slash commands and buttons
client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isButton()) {
    try {
      if (interaction.customId === 'her_create_yes' || interaction.customId === 'her_create_no') {
        const state = pendingHer.get(interaction.user.id);
        if (!state || state.stage !== 'confirm') {
          await interaction.reply({ content: '❌ No pending request.', ephemeral: true });
          return;
        }
        if (interaction.customId === 'her_create_no') {
          pendingHer.delete(interaction.user.id);
          await interaction.update({ content: 'Cancelled.', components: [] });
          return;
        }
        // yes
        const guild = client.guilds.cache.get(state.guildId);
        if (!guild) { await interaction.update({ content: '❌ Guild not found.', components: [] }); pendingHer.delete(interaction.user.id); return; }
        const member = await guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member) { await interaction.update({ content: '❌ You are not in that server.', components: [] }); pendingHer.delete(interaction.user.id); return; }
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
        pendingHer.delete(interaction.user.id);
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
});

// Prefix commands (!ping, !rawr ...) - backup / non-slash

client.on(Events.MessageCreate, async (message) => {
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

    // DM handling for the !iknewthiswouldhappen password flow
    if (!message.guild) {
      const state = pendingHer.get(message.author.id);
      if (!state) return;
      // hide the password: delete the user's DM immediately
      try { await message.delete(); } catch {}
      const author = message.author;

      if (state.stage === 'password') {
        if (message.content.trim().toLowerCase() !== HER_PASSWORD.toLowerCase()) {
          await author.send('❌ Wrong password.');
          pendingHer.delete(author.id);
          return;
        }
        const guild = client.guilds.cache.get(state.guildId);
        if (!guild) { await author.send('❌ Guild not found.'); pendingHer.delete(author.id); return; }
        const member = await guild.members.fetch(author.id).catch(() => null);
        if (!member) { await author.send('❌ You are not in that server.'); pendingHer.delete(author.id); return; }

        const roleId = HER_ROLE_ID;
        const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
        if (!role) {
          await author.send('❌ Role not found in this server.');
          pendingHer.delete(author.id);
          return;
        }
        try {
          await member.roles.add(role);
          const embed = new EmbedBuilder().setTitle('✅ Granted').setDescription(`You now have the role <@&${roleId}>.`).setColor(0x57f287);
          await author.send({ embeds: [embed] });
        } catch (e) {
          await author.send(`❌ Failed to assign role: ${e?.message || e}`);
        }
        pendingHer.delete(author.id);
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
        pendingHer.set(message.author.id, { guildId: guild.id, stage: 'password' });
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
});

const token = getEnvToken();
console.log(`Token: ${token ? '✅ Set' : '❌ MISSING'}`);

if (!token) {
  botStatus = 'missing token';
  console.error('Missing TOKEN in environment variables. Set an env var named TOKEN (or DISCORD_TOKEN / BOT_TOKEN).');
} else {
  botStatus = 'logging in...';
  client.login(token)
    .then(() => console.log('client.login() resolved. Waiting for ready event...'))
    .catch(err => {
      botStatus = 'login failed';
      loginError = err.message;
      console.error('Login failed:', err);
    });
}

client.on(Events.Error, console.error);
client.on(Events.ShardError, console.error);

process.on('unhandledRejection', e => console.error('Unhandled:', e));
process.on('uncaughtException', e => console.error('Uncaught:', e));
